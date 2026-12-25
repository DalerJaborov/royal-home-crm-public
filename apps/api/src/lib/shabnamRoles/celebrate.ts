import { formatPropertyCode } from "@royal-home/shared";
import { cronSkipped } from "../cronTickContext.js";
import { prisma } from "../../db.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { dushanbeWallClock } from "../dushanbeTime.js";
import { askBirthdayCheck, dateChangedToday } from "./birthdayCheck.js";
import { renderCelebrationCard } from "./celebrateCard.js";
import { groupPostExists, postToTeamGroup, recentGroupTexts, remindTeamGroupMissing, resolveTeamGroupChatId, teamGroupQuietNow, VOICE_MAX_CHARS } from "./groupDoor.js";
import { plainHumanText } from "./plainText.js";
import { randomCelebrationSticker } from "./stickers.js";

/**
 * ПОЗДРАВЛЕНИЯ КОМАНДЫ (28.11.2026, бриф A2 п.7). Закрытая сделка, первая сделка новичка, день рождения — в группу
 * команды, с отметкой человека, на таджикском и русском, с открыткой (фото объекта и сотрудника) и стикером.
 * Без сумм: деньги сделки в группу не идут. Один повод — одно сообщение (журнал ShabnamGroupPost).
 *
 * Слова: зачин × суть × концовка; берём то, которого нет среди последних 30 текстов этого вида. Тексты — живые, без тире и шаблонного «Поздравляем с успехом!!!».
 */

// Каждый пост на двух языках: сначала таджикский, ниже русский. Имя стоит в начале фразы или после двоеточия,
// чтобы не склонять его и не писать «закрыл(а)».
const DEAL_TJ = [
  ["Ҳамкорон, хабари хуш.", "Боз як фурӯш.", "Имрӯз рӯзи хуб аст."],
  ["{who} объекти {obj}-ро фурӯхт.", "Объекти {obj} соҳиби нав ёфт, ин кори {who} аст."],
  ["Офарин!", "Муборак бошад!", "Барори кор!"],
];
const DEAL_RU = [
  ["Команда, у нас сделка.", "Есть продажа.", "Вот это я люблю слышать.", "Новость дня."],
  ["{obj} нашёл нового хозяина. Заслуга: {who}.", "{who}: ещё одна сделка, {obj} продан.", "По {obj} сделка закрыта, спасибо, {who}."],
  ["Так держать.", "Гордимся.", "Сегодня можно немного выдохнуть.", "Следующая уже на подходе, я чувствую."],
];
const FIRST_TJ = [
  ["Ҳамкорон, имрӯз рӯзи махсус аст.", "Ин санаро дар ёд доред."],
  ["{who} дар Royal Home аввалин фурӯшашро кард: {obj}.", "Аввалин фурӯши {who} дар Royal Home: {obj}."],
  ["Муборак бошад, ин танҳо оғоз аст!", "Офарин, барори кор!"],
];
const FIRST_RU = [
  ["Особенный день.", "Запомните эту дату.", "Первая, но точно не последняя."],
  ["{who}: первая сделка в Royal Home, {obj}.", "Открываем счёт. {who}: первая продажа, {obj}."],
  ["Так держать.", "С первой победой.", "Следующая уже на подходе, я чувствую."],
];
const BDAY_TJ = [
  ["{who}, зодрӯзатон муборак!", "Ҳамкорон, имрӯз зодрӯзи {who} аст."],
  ["Саломатӣ, хушбахтӣ ва барори кор мехоҳем.", "Муштариён меҳрубон ва фурӯшҳо бисёр бошанд."],
];
const BDAY_RU = [
  // Имя без склонения: «у Маъруф» режет слух (охота 22.12.2026) — только формы, где имя в именительном.
  ["Сегодня день рождения празднует {who}.", "{who}, с днём рождения.", "Команда, сегодня у нас праздник, поздравляем: {who}."],
  ["Пусть клиенты будут добрыми, а сделки быстрыми.", "Желаю здоровья, сил и много радостных показов.", "Счастья, тепла и чтобы каждый звонок заканчивался показом."],
  ["Я бы спела, но лучше напишу: поздравляю.", "Обнимаю.", "Ждём торт, конечно.", "С праздником."],
];

const TYPE_TJ: Record<string, string> = { APARTMENT: "хона", HOUSE: "ҳавлӣ", COMMERCIAL: "бинои тиҷоратӣ", LAND: "замин" };
const TYPE_RU: Record<string, string> = { APARTMENT: "квартира", HOUSE: "дом", COMMERCIAL: "коммерческое помещение", LAND: "участок" };
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SoldFacts {
  type: string;
  rooms: number | null;
  areaSqm: number;
  landAreaSotka: number | null;
  district: string | null;
  /** Дней от появления объекта в базе до сделки; меньше двух — не пишем (сделку занесли задним числом). */
  days: number | null;
}

export function soldFacts(
  p: { type: string; rooms: number | null; areaSqm: unknown; landAreaSotka: unknown; createdAt: Date; district: { name: string } | null },
  closedAt: Date | null,
): SoldFacts {
  const days = closedAt ? Math.floor((closedAt.getTime() - p.createdAt.getTime()) / DAY_MS) : 0;
  return {
    type: p.type,
    rooms: p.rooms,
    areaSqm: Number(p.areaSqm ?? 0),
    landAreaSotka: p.landAreaSotka == null ? null : Number(p.landAreaSotka),
    district: p.district?.name ?? null,
    days: days >= 2 ? days : null,
  };
}

/** Строка фактов объекта на двух языках: тип, комнаты или сотки, площадь, район. */
export function factsLine(f: SoldFacts): string {
  const tj = TYPE_TJ[f.type];
  const ru = TYPE_RU[f.type];
  // Квартира с комнатами читается на обоих языках сразу: «3-хонагӣ / 3-комн.».
  const flat = f.type === "APARTMENT" && f.rooms;
  const kind = flat ? `${f.rooms}-хонагӣ / ${f.rooms}-комн.` : tj && ru ? `${tj} / ${ru}` : null;
  const size = f.type === "LAND"
    ? (f.landAreaSotka ? `${f.landAreaSotka} сот.` : null)
    : f.areaSqm > 0 ? `${Math.round(f.areaSqm)} м²` : null;
  return [kind, size, f.district].filter(Boolean).join(" · ");
}

/** Абзац на таджикском и абзац на русском; оба не повторяют недавние. */
export function bilingualText(tj: string[][], ru: string[][], vars: Record<string, string>, recent: readonly string[], rand: () => number = Math.random): { tj: string; ru: string } {
  return { tj: freshText(tj, vars, recent, rand), ru: freshText(ru, vars, recent, rand) };
}

/** Отметка человека: ссылка на его Telegram, если он привязан, иначе имя. */
export function mention(name: string, telegramUserId: string | null): string {
  const safe = escapeHtml(name);
  return telegramUserId ? `<a href="tg://user?id=${encodeURIComponent(telegramUserId)}">${safe}</a>` : `<b>${safe}</b>`;
}

/** Все сочетания частей в случайном порядке; первое, которого нет в недавних. */
export function freshText(parts: string[][], vars: Record<string, string>, recent: readonly string[], rand: () => number = Math.random): string {
  const combos: string[] = [];
  const walk = (i: number, acc: string[]) => {
    if (i === parts.length) return void combos.push(acc.join(" "));
    for (const p of parts[i]!) walk(i + 1, [...acc, p]);
  };
  walk(0, []);
  for (let i = combos.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [combos[i], combos[j]] = [combos[j]!, combos[i]!];
  }
  const fill = (t: string) => t.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "");
  for (const c of combos) {
    const text = plainHumanText(fill(c));
    // Пост двуязычный: недавний текст содержит обе половины, ищем вхождение.
    if (!recent.some((r) => r.includes(text))) return text;
  }
  return plainHumanText(fill(combos[0]!));
}

const LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** «16.12.2026» по Душанбе для подписи открытки. */
function dushanbeDisplayDate(now: Date): string {
  const w = dushanbeWallClock(now);
  return `${String(w.getUTCDate()).padStart(2, "0")}.${String(w.getUTCMonth() + 1).padStart(2, "0")}.${w.getUTCFullYear()}`;
}

/** Как часто поздравление ещё и голосом: иногда, не каждый раз (бриф E п.8). */
export const VOICE_SHARE = 0.35;

/** Текст для голоса: без разметки, короткий; длинный — без голоса. */
export function voiceLine(html: string): string | null {
  const plain = html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  return plain.length > 0 && plain.length <= VOICE_MAX_CHARS ? plain : null;
}

export async function runCelebrations(now = new Date(), rand: () => number = Math.random): Promise<number> {
  if (!(await automationSwitchOn("shabnamCelebrateEnabled"))) return cronSkipped("off", "выключатель", 0);
  // Тихие часы группы (08:00–21:30): дверь ночью всё равно не пустит, так что открытку не рисуем и сделки не читаем
  // впустую. Повод не сгорает: журнал поста не заведён, утренний тик смотрит сделки за сутки и отправит его один раз.
  if (teamGroupQuietNow(now)) return cronSkipped("hours", "тихие часы группы", 0);
  const voiceOn = await automationSwitchOn("shabnamGroupVoiceEnabled");
  const voice = (html: string) => (voiceOn && rand() < VOICE_SHARE ? voiceLine(html) : null);
  let sent = 0;
  const sticker = () => randomCelebrationSticker(rand);
  // Группа команды не задана — никуда не шлём, директору одно напоминание, как её задать.
  const groupKnown = Boolean(await resolveTeamGroupChatId());
  let wanted = false;

  const deals = await prisma.deal.findMany({
    where: { stage: "COMPLETED", closedAt: { gte: new Date(now.getTime() - LOOKBACK_MS) } },
    select: {
      id: true,
      agentId: true,
      closedAt: true,
      property: {
        select: {
          shortId: true, type: true, rooms: true, areaSqm: true, landAreaSotka: true, createdAt: true,
          district: { select: { name: true } },
          photos: { select: { url: true, enhancedUrl: true }, orderBy: { order: "asc" }, take: 1 },
        },
      },
      agent: { select: { fullName: true, telegramUserId: true, avatarUrl: true } },
    },
    orderBy: { closedAt: "asc" },
    take: 20,
  });
  for (const d of deals) {
    wanted = true;
    if (!groupKnown || (await groupPostExists(`deal:${d.id}`))) continue;
    const total = await prisma.deal.count({ where: { agentId: d.agentId, stage: "COMPLETED" } });
    const first = total === 1;
    const kind = first ? "first_deal" : "deal";
    const code = formatPropertyCode(d.property.shortId);
    const vars = { who: mention(d.agent.fullName, d.agent.telegramUserId), obj: code };
    const words = bilingualText(first ? FIRST_TJ : DEAL_TJ, first ? FIRST_RU : DEAL_RU, vars, await recentGroupTexts(kind), rand);
    const facts = soldFacts(d.property, d.closedAt);
    const line = factsLine(facts);
    const daysLine = facts.days ? `⏱ То фурӯш ${facts.days} рӯз гузашт · дней до сделки: ${facts.days}` : null;
    const html = [`🎉 ${words.tj}`, words.ru, [`🏠 ${line}`, daysLine].filter(Boolean).join("\n")].join("\n\n");
    const photo = d.property.photos[0];
    const image = await renderCelebrationCard({
      ribbonTj: first ? "АВВАЛИН ФУРӮШ!" : "ФУРӮХТА ШУД!",
      ribbonRu: first ? "Первая сделка в Royal Home" : "Ещё одна сделка команды",
      gold: first,
      name: d.agent.fullName,
      lines: [`${code} · ${line}`, "Табрик мекунем! Поздравляем!"],
      date: dushanbeDisplayDate(now),
      photoUrl: photo?.enhancedUrl ?? photo?.url,
      avatarUrl: d.agent.avatarUrl,
      seed: `deal:${d.id}`,
    }).catch(() => null);
    if ((await postToTeamGroup({ kind, dedupKey: `deal:${d.id}`, html, image, stickerFileId: await sticker(), voiceText: voice(words.ru) }, now)) === "sent") sent++;
  }

  // Дни рождения — с 9 утра по Душанбе, один раз в год на человека.
  const wall = dushanbeWallClock(now);
  if (wall.getUTCHours() >= 9) {
    const month = wall.getUTCMonth() + 1;
    const day = wall.getUTCDate();
    const people = await prisma.$queryRaw<Array<{ id: string; fullName: string; telegramUserId: string | null; avatarUrl: string | null; birthDateChangedAt: Date | null }>>`
      SELECT "id", "fullName", "telegramUserId", "avatarUrl", "birthDateChangedAt" FROM "Agent"
      WHERE "isActive" = true AND "birthDate" IS NOT NULL
        AND EXTRACT(MONTH FROM "birthDate") = ${month} AND EXTRACT(DAY FROM "birthDate") = ${day}
      LIMIT 50`;
    for (const p of people) {
      wanted = true;
      if (!groupKnown || (await groupPostExists(`bday:${p.id}:${wall.getUTCFullYear()}`))) continue;
      // Дату вписали сегодня — сначала спросить самого человека, а не поздравлять при всех.
      if (dateChangedToday(p.birthDateChangedAt, now)) { await askBirthdayCheck(p.id, wall.getUTCFullYear()); continue; }
      const words = bilingualText(BDAY_TJ, BDAY_RU, { who: mention(p.fullName, p.telegramUserId) }, await recentGroupTexts("birthday"), rand);
      const html = `🎂 ${words.tj}\n\n${words.ru}`;
      const image = await renderCelebrationCard({
        ribbonTj: "ЗОДРӮЗАТОН МУБОРАК!",
        ribbonRu: "С днём рождения!",
        gold: true,
        name: p.fullName,
        lines: ["Тамоми дастаи Royal Home табрик мекунад", "Вся команда Royal Home поздравляет"],
        date: dushanbeDisplayDate(now),
        avatarUrl: p.avatarUrl,
        seed: `bday:${p.id}:${wall.getUTCFullYear()}`,
      }).catch(() => null);
      if ((await postToTeamGroup({ kind: "birthday", dedupKey: `bday:${p.id}:${wall.getUTCFullYear()}`, html, image, stickerFileId: await sticker(), voiceText: voice(words.ru) }, now)) === "sent") sent++;
    }
  }
  if (wanted && !groupKnown) await remindTeamGroupMissing();
  return sent;
}
