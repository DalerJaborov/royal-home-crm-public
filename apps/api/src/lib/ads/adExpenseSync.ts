import type { AdPlatform, ClientSource } from "../../generated/prisma/client.js";
import { prisma } from "../../db.js";
import { describeError } from "../describeError.js";
import { centsToTjs, fromCents, loadMoneyContext, toCents } from "../money.js";
import { dushanbeMonthRange, dushanbeWallClock } from "../dushanbeTime.js";
import { logSystemError } from "../systemError.js";
import { warnManualOverlapsForAuto } from "../expenseAutoOverlap.js";
import { fetchGoogleMonthCosts, readGoogleBillingConfig, type GoogleMonthCost } from "../googleBilling.js";
import { AI_ESTIMATE_VENDORS, aiEstimateNote, splitAiEstimate, type ExpenseVendor } from "@royal-home/shared";

/**
 * РЕКЛАМА И ИИ САМИ ПОПАДАЮТ В «ФИНАНСЫ → РАСХОДЫ».
 *
 * До этого расходы на рекламу вводились руками раз в месяц (Expense, категория
 * ADVERTISING) — и с появлением синхронизации кабинета возникла развилка: либо
 * бухгалтер продолжает вводить сумму вручную (и она расходится с кабинетом), либо
 * не вводит вовсе (и «Финансы» врут, а стоимость лида считается без рекламы).
 * Решение владельца 20.08.2026 — «всё должно стекаться в Расходы» — закрывает
 * развилку: строку ведёт сама CRM.
 *
 * КАК НЕ ПОДРАТЬСЯ С ЧЕЛОВЕКОМ. Автоматическая строка помечена ключом
 * (Expense.autoKey) и идемпотентна: сверка обновляет ЕЁ, а не заводит новую.
 * Строки без ключа — человеческие, автоматика их не видит в принципе. Удалённую
 * автоматическую строку (deletedAt) пересчёт не воскрешает: «этой строки быть не
 * должно» — решение человека, и оно сильнее.
 *
 * ВАЛЮТА. Сумма хранится как отдаёт источник (кабинет Meta — доллары, журнал ИИ —
 * доллары): пересчёт в сомони делают сами «Финансы» через lib/money.ts по единому
 * курсу CRM, как и для всех остальных денег.
 */

/** Расход какой рекламной системы к какому источнику лидов относится: по source
 *  Финансы считают стоимость лида. Реклама Meta крутится в Instagram — туда же. */
const PLATFORM_SOURCE: Record<AdPlatform, ClientSource | null> = {
  META: "INSTAGRAM",
  GOOGLE: "GOOGLE_ADS",
  YANDEX: "YANDEX_DIRECT",
  TIKTOK: "TIKTOK",
  MANUAL: null,
};

const PLATFORM_LABEL: Record<AdPlatform, string> = {
  META: "Meta (Instagram/Facebook)",
  GOOGLE: "Google Ads",
  YANDEX: "Яндекс Директ",
  TIKTOK: "TikTok",
  MANUAL: "прочие площадки",
};

/**
 * Системы, из которых расход РЕАЛЬНО приходит синхронизацией. Сейчас одна — Meta.
 *
 * Google Ads и Яндекс Директ уже есть в справочнике платформ (владелец 20.08.2026:
 * «скоро добавим»), но перечислять их здесь заранее нельзя: каждая сверка делала бы
 * лишние запросы к базе за расходом, которого нет. Появится синхронизатор — сюда
 * добавляется одна строка, всё остальное (своя строка в Финансах, свой источник
 * лидов, своя стоимость лида) заработает само.
 */
const SYNCED_PLATFORMS: AdPlatform[] = ["META"];
/** Тот же список для «Пульса» (дневной расход по площадкам). */
export const SYNCED_AD_PLATFORMS: readonly AdPlatform[] = SYNCED_PLATFORMS;

/** «2026-08» → первый день месяца (UTC) — так месяц хранит Expense (см. routes/expenses.ts). */
function monthToDate(month: string): Date {
  return new Date(`${month}-01T00:00:00.000Z`);
}

/** Месяцы, которых касаются последние N дней по Душанбе, — обычно один, на стыке два. */
export function recentMonths(days: number): string[] {
  const out = new Set<string>();
  for (let i = 0; i < days; i++) {
    const wall = dushanbeWallClock();
    wall.setUTCDate(wall.getUTCDate() - i);
    out.add(`${wall.getUTCFullYear()}-${String(wall.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return Array.from(out);
}

/**
 * Строки «реклама за месяц» по каждой системе. Вызывается в конце каждой сверки
 * кабинета — сумма в Финансах не отстаёт от отчёта по объектам больше чем на час.
 */
export async function upsertAdExpenses(months: string[]): Promise<number> {
  let touched = 0;
  for (const month of months) {
    const from = monthToDate(month);
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 0));

    // По каждой системе — своя строка: смешивать Meta и Google в одной «рекламе»
    // значит потерять ответ на вопрос «какая площадка сколько съела».
    for (const platform of SYNCED_PLATFORMS) {
      const byCurrency = await prisma.adSpendDaily.groupBy({
        by: ["currency"],
        where: { date: { gte: from, lte: to }, ad: { excluded: false, platform } },
        _sum: { spend: true },
      });

      /**
       * ВАЛЮТЫ НЕ СКЛАДЫВАЮТСЯ. Раньше здесь суммы всех валют складывались одна
       * к одной, а получившемуся числу приписывалась валюта ПЕРВОЙ строки: у
       * агентства с долларовым и сомонёвым кабинетами расход в Финансах
       * оказывался завышен в разы, и стоимость лида — вместе с ним.
       *
       * Пока валюта одна (сегодня это доллар) — пишем как есть, до цента.
       * Разошлись — приводим всё к сомони по курсу CRM: отчётная валюта одна на
       * всю компанию, и лучше честный пересчёт, чем сложение разного.
       */
      const currencies = byCurrency.filter((r) => toCents(r._sum.spend ?? 0) !== 0);
      const single = currencies.length <= 1 ? currencies[0]?.currency ?? "USD" : null;
      let spend: number;
      let currency: string;
      if (single) {
        spend = fromCents(toCents(currencies[0]?._sum.spend ?? 0));
        currency = single;
      } else {
        const money = await loadMoneyContext();
        spend = fromCents(currencies.reduce((acc, r) => acc + centsToTjs(toCents(r._sum.spend ?? 0), r.currency, money), 0));
        currency = "TJS";
      }

      const changed = await upsertAutoExpense({
        autoKey: `ads:${platform}:${month}`,
        month: from,
        amount: spend,
        currency,
        category: "ADVERTISING",
        source: PLATFORM_SOURCE[platform],
        note: `Реклама ${PLATFORM_LABEL[platform]} — автоматически из рекламного кабинета. Сумма обновляется при каждой сверке; править её вручную не нужно.`,
      });
      if (changed) touched++;
    }
  }
  return touched;
}

/**
 * Строка «расходы на ИИ за месяц» — ОЦЕНКА из журнала обращений (AiLog.costUsd ведётся по
 * каждому вызову по прайсу). Вызывается суточным кроном и сразу после записи счёта поставщика ИИ.
 *
 * Счёт поставщика сильнее оценки (17.11.2026, splitAiEstimate в packages/shared): если за месяц
 * есть настоящий счёт или подписка Gemini (Expense.vendor), обращения к Gemini в оценку не идут —
 * иначе Gemini учтён дважды (октябрь 2026: оценка ≈ 33 $ и «ОПЛАТА ИИ» 2 000 с.).
 */
export async function upsertAiExpenses(months: string[]): Promise<number> {
  let touched = 0;
  for (const month of months) {
    const from = monthToDate(month);
    // Обращения месяца — по Душанбе (аудит денег 17.11): по UTC последние 5 часов месяца уходили в
    // следующий, а после 1-го числа прошлый месяц не пересчитывается — хвост терялся навсегда.
    const range = dushanbeMonthRange(month);

    const [groups, bills] = await Promise.all([
      prisma.aiLog.groupBy({
        by: ["provider", "model"],
        where: { createdAt: { gte: range.from, lt: range.to }, costUsd: { not: null } },
        _sum: { costUsd: true },
      }),
      // Настоящие счета и подписки поставщиков ИИ за месяц: ручные и из шаблонов, не в корзине.
      // У самой строки оценки ai:<месяц> поставщика нет — она сюда не попадает. Фильтр по autoKey
      // здесь нельзя: NOT по пустому autoKey в SQL даёт «неизвестно» и прячет ручные счета.
      prisma.expense.findMany({
        // Только оплаченный счёт за ИИ самой CRM (ревью 17.11): план и подписка на чат оценку не снимают.
        where: { month: from, deletedAt: null, status: "PAID", coversAiUsage: true, vendor: { in: [...AI_ESTIMATE_VENDORS] } },
        select: { vendor: true },
        distinct: ["vendor"],
      }),
    ]);
    const split = splitAiEstimate(
      groups.map((g) => ({ provider: g.provider, model: g.model, costUsd: g._sum.costUsd })),
      bills.flatMap((b) => (b.vendor ? [b.vendor] : [])),
    );
    // Расход на ИИ приходит долями цента (costUsd за один вызов), поэтому
    // округляем один раз на месяц, а не на каждом слагаемом.
    const spend = fromCents(split.countedCents);
    // ЖУРНАЛ КОРОЧЕ ИСТОРИИ (23.12.2026): AiLog старше 90 дней стирается. Счёт Google, внесённый за
    // сентябрь в декабре, пересчитал бы строку по пустому журналу и обнулил вместе с Gemini всё
    // остальное (168,90 $). В журнале на 10 % меньше уже записанного — прежнюю сумму не трогаем.
    const logged = split.countedCents + split.coveredCents;
    const known = await prisma.expense.findUnique({ where: { autoKey: `ai:${month}` }, select: { amount: true, currency: true, deletedAt: true, manualEditedAt: true } });
    if (range.to <= new Date() && known && !known.deletedAt && !known.manualEditedAt && known.currency === "USD" && logged < toCents(known.amount) * 0.9) {
      void logSystemError("api", `Оценка ИИ за ${month} не пересчитана: журнал обращений за этот месяц уже стёрт (в журнале ${fromCents(logged)} $, в строке ${Number(known.amount)} $). Если счёт поставщика внесён, поправьте строку ИИ вручную.`, {
        dedupKey: `ai-estimate-log-gone:${month}`, dedupWindowMs: 7 * 86_400_000,
      });
      continue;
    }
    const changed = await upsertAutoExpense({
      autoKey: `ai:${month}`,
      month: from,
      amount: spend,
      currency: "USD",
      category: "OTHER",
      source: null,
      note: aiEstimateNote(split),
    });
    if (changed) touched++;
  }
  return touched;
}

/** Выгрузка Google отстаёт на часы; трое суток тишины в текущем месяце — уже поломка. */
const GOOGLE_EXPORT_STALE_MS = 3 * 86_400_000;
/** ИИ работает каждый день: первый расход позже 3-го числа — месяц в выгрузке неполный. */
const GOOGLE_MONTH_START_SLACK_MS = 3 * 86_400_000;

/**
 * Строка «Google за месяц» — сумма из биллинга Google по всему платёжному счёту (владелец 23.12.2026:
 * «весь мой аккаунт, все его расходы», кроме Google Ads). У строки поставщик GEMINI и отметка «счёт за
 * ИИ самой CRM», поэтому оценка Gemini за этот месяц снимается сама (splitAiEstimate).
 *
 * Не заводится, если за месяц уже есть другой оплаченный счёт Gemini (октябрь 2026 внесён руками).
 * Нет данных за месяц — строку не трогаем: пустой ответ не повод обнулить расход.
 * Возвращает месяцы, за которые строка изменилась, — по ним пересчитывается оценка ИИ.
 */
export async function syncGoogleBillingExpenses(
  months: string[] = lastMonths(2),
  fetchCosts: ((months: string[]) => Promise<GoogleMonthCost[]>) | null = configuredGoogleFetch(),
): Promise<string[]> {
  if (!fetchCosts) return [];
  const costs = await fetchCosts(months);
  const touched: string[] = [];
  for (const month of months) {
    const rows = costs.filter((c) => c.month === month);
    if (!rows.length) continue;
    if (rows.length > 1 || (rows[0]!.currency !== "USD" && rows[0]!.currency !== "TJS")) {
      void logSystemError("api", `Биллинг Google за ${month}: неожиданная валюта (${rows.map((r) => r.currency).join(", ")}), расход не записан`, { dedupKey: `google-billing-currency:${month}` });
      continue;
    }
    const cost = rows[0]!;
    const from = monthToDate(month);
    const autoKey = `google:${month}`;
    const [own, otherBill] = await Promise.all([
      prisma.expense.findUnique({ where: { autoKey }, select: { id: true } }),
      prisma.expense.findFirst({
        where: { month: from, deletedAt: null, status: "PAID", coversAiUsage: true, vendor: "GEMINI", OR: [{ autoKey: null }, { autoKey: { not: autoKey } }] },
        select: { id: true },
      }),
    ]);
    // Счёт Gemini есть и в другой строке (вручную или из шаблона) — говорим вслух, что считаем, а что нет.
    if (otherBill) {
      void logSystemError("api", own
        ? `Google за ${month}, возможно, учтён дважды: строка из биллинга и другой оплаченный счёт Gemini (id ${otherBill.id}). Лишнюю удалите в Финансы → Расходы.`
        : `Сумма Google из биллинга за ${month} (${cost.amount} ${cost.currency}) не записана: за месяц уже внесён другой счёт Gemini (id ${otherBill.id}).`,
      { dedupKey: `google-billing-other-bill:${month}`, dedupWindowMs: 7 * 86_400_000 });
      if (!own) continue;
    }
    // Первые дни Google догружает историю: неполный месяц не должен снять оценку за весь месяц.
    if (!own && cost.startedAt && cost.startedAt.getTime() > from.getTime() + GOOGLE_MONTH_START_SLACK_MS) continue;
    const changed = await upsertAutoExpense({
      autoKey, month: from, amount: cost.amount, currency: cost.currency, category: "OTHER", source: null,
      vendor: "GEMINI", coversAiUsage: true,
      note: "Google: сумма из биллинга Google по всему аккаунту, без Google Ads. Обновляется раз в сутки, данные Google отстают на несколько часов.",
    });
    if (changed) touched.push(month);
  }
  const current = lastMonths(1)[0]!;
  const latest = Math.max(0, ...costs.map((c) => c.exportedAt?.getTime() ?? 0));
  if (months.includes(current) && Date.now() - latest > GOOGLE_EXPORT_STALE_MS) {
    void logSystemError("api", `Биллинг Google не присылал данные больше трёх суток (последние: ${latest ? new Date(latest).toISOString() : "нет"}). Проверьте оплату счёта Google и выгрузку в BigQuery.`, {
      dedupKey: "google-billing-stale", dedupWindowMs: 86_400_000,
    });
  }
  return touched;
}

function configuredGoogleFetch(): ((months: string[]) => Promise<GoogleMonthCost[]>) | null {
  const config = readGoogleBillingConfig();
  return config && ((months) => fetchGoogleMonthCosts(config, months));
}

/** Текущий месяц по Душанбе и предыдущие, всего `count`. */
function lastMonths(count: number): string[] {
  const wall = dushanbeWallClock();
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
}

/** Сумма для записи в базу — ровно два знака строкой (аудит денег 17.11: в базе 76.65000000000001). */
const moneyString = (amount: number) => (toCents(amount) / 100).toFixed(2);

async function upsertAutoExpense(row: {
  autoKey: string;
  month: Date;
  amount: number;
  currency: string;
  category: "ADVERTISING" | "OTHER";
  source: ClientSource | null;
  note: string;
  /** Настоящий счёт поставщика (Google), а не оценка. */
  vendor?: ExpenseVendor;
  coversAiUsage?: boolean;
}): Promise<boolean> {
  try {
    const existing = await prisma.expense.findUnique({
      where: { autoKey: row.autoKey },
      select: { id: true, deletedAt: true, amount: true, currency: true, note: true, manualEditedAt: true },
    });

    // Человек удалил строку — не воскрешаем и не трогаем. Человек поправил сумму — тоже (аудит №4:
    // ночной пересчёт откатывал правку директора; найдено ревью 17.11 рядом). Расхождение ручной
    // суммы с источником — в журнал ошибок раз в неделю: директор видит, что кабинет насчитал другое.
    if (existing?.deletedAt) return false;
    if (existing?.manualEditedAt) {
      if (toCents(existing.amount) !== toCents(row.amount)) {
        void logSystemError("ads", `Строка ${row.autoKey} правлена вручную: по источнику ${fromCents(toCents(row.amount))} ${row.currency}, в строке оставлена ручная сумма ${Number(existing.amount)} ${existing.currency}`, {
          dedupKey: `auto-vs-manual:${row.autoKey}`, dedupWindowMs: 7 * 86_400_000,
        });
      }
      return false;
    }

    // Нулевой расход не заводим: пустая строка «0 с.» в Финансах — шум. Но если
    // строка уже есть (расход был, потом Meta пересчитала в ноль) — обновляем.
    if (!existing && row.amount <= 0) return false;

    if (existing) {
      // Сравнение целыми сотыми: 341.6 и 341.60 — одна и та же сумма, и
      // переписывать строку (а с ней и «изменено») из-за двоичного хвоста нельзя.
      // Сумма и валюта идут парой (04.10.2026): месяц, заведённый как 10 USD, после
      // появления сомонёвого кабинета пересчитывается в 120 TJS, и сумма без новой
      // валюты превращала сомони в доллары (в Финансах в десять раз больше).
      const currency = row.currency === "TJS" ? "TJS" : "USD";
      // Текст строки ИИ говорит, какой поставщик не посчитан (счёт есть) — обновляется вместе с суммой.
      const noteChanged = row.autoKey.startsWith("ai:") && existing.note !== row.note;
      if (toCents(existing.amount) === toCents(row.amount) && existing.currency === currency && !noteChanged) return false;
      await prisma.expense.update({ where: { id: existing.id }, data: { amount: moneyString(row.amount), currency, ...(noteChanged ? { note: row.note } : {}) } });
      return true;
    }
    await prisma.expense.create({
      data: {
        autoKey: row.autoKey,
        month: row.month,
        amount: moneyString(row.amount),
        currency: row.currency === "TJS" ? "TJS" : "USD",
        category: row.category,
        source: row.source,
        note: row.note,
        ...(row.vendor ? { vendor: row.vendor, coversAiUsage: row.coversAiUsage ?? false } : {}),
      },
    });
    // Обратная сторона правила «расход дважды» (14.11.2026): ручная строка того же вида за этот
    // месяц уже была — тревога директору, какую из двух убрать, решает человек.
    await warnManualOverlapsForAuto(row.autoKey, row.month.toISOString().slice(0, 7));
    return true;
  } catch (err) {
    void logSystemError("ads", `Автоматическая строка расхода ${row.autoKey} не записана: ${describeError(err)}`);
    return false;
  }
}
