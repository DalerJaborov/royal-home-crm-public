// КОММЕНТАРИЙ, НА КОТОРЫЙ БОТ НЕ ОТВЕТИЛ, ДОХОДИТ ДО ЧЕЛОВЕКА (15.11.2026).
//
// ЗАЧЕМ. Старый путь комментариев (messengers/comments.ts::escalate) зовёт
// человека пушем, когда бот «не знает» или сдался после попыток. Новое ядро
// (lib/customerPublicAgentTurn.ts, customerPublicAgentFailure.ts) ставит
// комментарию ESCALATED или FAILED и больше НИЧЕГО: «never a send, retry, staff
// handover». ФАКТ (прод, 7 дней до 15.11): 1 FAILED (`unsupported_decision_evidence`,
// 14.11) и 2 ESCALATED (модерация) — ни одного уведомления по комментариям.
// Значок в меню их считает, но пуша нет, и человек под постом ждёт впустую.
//
// ОДНА ДВЕРЬ на «комментарий ждёт человека»: сторож раз в 10 минут находит
// свежие ESCALATED/FAILED без уведомления и шлёт его тем же тегом, что и старый
// путь (`ig-comment-<commentId>`): если старый путь уже позвал человека, второго
// пуша нет. Будущий путь, который тоже забудет позвать, ловится здесь же.
//
// ВТОРАЯ ВОЛНА (15.11.2026, В2 владельца). Технические финалы (ИИ недоступен после
// повторов, технические отказы ядра) и комментарии, застрявшие в очереди дольше
// 30 минут, тоже уходят человеку — той же сводкой за тик. Удалённые и спам — нет.
// Рубильник Settings.commentFailureWatchEnabled (по умолчанию включён).
import { randomUUID } from "node:crypto";
import { prisma } from "../db.js";
import { sendPushToAgents } from "../push.js";
import { findAgentsWithPermission } from "./recipients.js";
import { logSystemError } from "./systemError.js";
import { loadBotCapabilities } from "../messengers/botCapabilities.js";
import { PUBLIC_AGENT_TECHNICAL_FAILURES } from "./customerPublicAgentFailure.js";
import { loadBotAnswersItself, staffSignalAllowed } from "./botAnswersItself.js";
import { REPLY_NOT_SENT_NOTE, STUCK_RETRIES_NOTE, UNCONFIRMED_REPLY_NOTE } from "./publicCommentStuck.js";

/** Старый путь шлёт пуш сам сразу — даём ему время, чтобы не продублировать. */
const MIN_AGE_MS = 3 * 60_000;
const LOOKBACK_MS = 24 * 60 * 60_000;
/** Застрявшие старше двух суток — дело ленты комментариев, а не пуша (отметка живёт 3 дня). */
const STUCK_LOOKBACK_MS = 48 * 60 * 60_000;
const SWEEP_LIMIT = 50;
const CLAIM_CHANNEL = "comment-needs-human";
const PLACE: Record<string, string> = { INSTAGRAM: "Instagram", FACEBOOK: "Facebook", YOUTUBE: "YouTube", TELEGRAM: "Telegram" };

export function commentTag(commentId: string): string {
  return `ig-comment-${commentId}`;
}

/**
 * Нужен ли человек (15.11.2026, ответ владельца В2: «комментарии, на которые ИИ
 * технически не смог ответить, теперь тоже уходят человеку» — это ОТМЕНЯЕТ решение
 * 30.08.2026 «отключи, что у ИИ типа нет ответа»). Три исхода:
 *  - "no": комментарий удалён (`gone` — отвечать физически некуда), спам, или ответ
 *    уже дал сотрудник (`manual_reply*`);
 *  - "technical": бот не ответил по технической причине — ИИ недоступен после
 *    повторов (`ai_down`), технический отказ ядра (`expired`, `turn_unavailable`,
 *    `turn_deadline`, `public_core_unavailable`…), застрял в очереди. Зовём, если
 *    включён рубильник Settings.commentFailureWatchEnabled;
 *  - "human": бот сам передал вопрос человеку (ESCALATED), сдался после попыток
 *    (`no_answer`), отказ ядра по смыслу ответа и любой НЕЗНАКОМЫЙ код FAILED —
 *    новый способ не ответить по умолчанию зовёт человека, а не молчит.
 */
export type CommentNeed = "no" | "technical" | "human";
/**
 * Технические отказы ядра — ОДИН список с самим ядром (customerPublicAgentFailure.ts, ревью 197-2), с осознанными
 * исключениями — это вопрос содержания, а не сбой, и человека зовём всегда:
 *  - `unsupported_decision_evidence` — бот не смог подтвердить ответ данными (живой случай 14.11, ради которого сделан #195);
 *  - `round_limit`, `tool_limit`, `output_limit` — бот запутался в вопросе и не уложился в шаги (разбор суток 23.11.2026,
 *    K17–K18: «обьект 117» дважды упал по пределу шагов, человек не узнал — рубильник технических отказов их глушил).
 */
const CONTENT_CORE_FAILURES: ReadonlySet<string> = new Set(["unsupported_decision_evidence", "round_limit", "tool_limit", "output_limit",
  // 09.12.2026: spam/smear stayed VISIBLE under our post (Meta refused the hide for 15 minutes) — a person hides it.
  "moderation_expired"]);
const TECHNICAL_CORE_FAILURES: ReadonlySet<string> = new Set([...PUBLIC_AGENT_TECHNICAL_FAILURES].filter((r) => !CONTENT_CORE_FAILURES.has(r)));
/** Застрял в очереди: ни ответа, ни финала дольше этого — бот уже не справился сам. */
export const COMMENT_STUCK_MS = 30 * 60_000;
/**
 * КЛЕВЕТА СКРЫТА — СКАЗАТЬ ЧЕЛОВЕКУ (решение владельца 09.12.2026). «Они врут, не рискуйте» прячется кодом до ответа
 * бота (lib/publicCommentAbuse.ts), и КАЖДЫЙ такой случай уходит сотруднику: если это была настоящая жалоба
 * покупателя, её возвращают в разделе «Комментарии». Ядро пишет `managed_core:smear;…`, прежний путь — `…smear: …`.
 * Так же — скрытое по совету модели (`managed_core:spam;model;…`, ревью 09.12): решение менее уверенное, человек смотрит.
 */
export function isSmearModerationNote(note: string | null): boolean {
  return /^managed_core:(smear|spam;model);|(^|; )smear: /.test(note ?? "");
}
/** Отметка «отправляем» стоит, а подтверждения нет: ответ мог уйти, повторять нельзя, под пост смотрит человек.
 *  Два вида: ответ ядра и гайд по кодовому слову под Facebook. */
export function isUnconfirmedReplyNote(note: string | null): boolean {
  return note === UNCONFIRMED_REPLY_NOTE || (note ?? "").startsWith("lm_fb_write_dm_unconfirmed");
}
/** Комментарий исчез у площадки (автор удалил): ядро пишет `hide:gone`, прежний путь — `gone`. Звать некуда. */
const GONE_NOTE = /(^|[;\s:])gone(?![a-z_])/;
export function commentNeed(status: string, note: string | null): CommentNeed {
  const n = note ?? "";
  // Клевету, которую автор успел удалить, человеку не показываем: отвечать и прятать нечего (ревью 09.12).
  if (GONE_NOTE.test(n)) return "no";
  if (isSmearModerationNote(n) && status !== "PENDING" && status !== "WORKING" && status !== "ERROR") return "human";
  if (status === "PENDING" || status === "WORKING" || status === "ERROR") return "technical";
  if (status === "ESCALATED") return "human";
  if (status !== "FAILED") return "no";
  if (/^spam\b/.test(n) || n.startsWith("manual_reply")) return "no";
  if (n === "ai_down" || n === "youtube_down") return "technical";
  const core = /^managed_core:failed:([a-z_]+)/.exec(n);
  if (core) return TECHNICAL_CORE_FAILURES.has(core[1]!) ? "technical" : "human";
  return "human";
}
/**
 * Вид сигнала для двери «Бот отвечает сам» (lib/botAnswersItself.ts). Бот не ответил комментатору НИЧЕГО, потому что сломался
 * или запутался (FAILED), или не стал повторять тот же ответ (`duplicate_public_reply`), — это `unanswered`: человек узнаёт при
 * любом положении настройки (разбор суток 23.11.2026: K17–K18 «умерли молча»). Бот сам решил позвать человека (ESCALATED по
 * решению модели) или спорная модерация — `bot_choice`, как раньше (решение владельца 18.11 «Бот отвечает сам»).
 */
export function commentSignalKind(status: string, note: string | null, replyText: string | null): "unanswered" | "bot_choice" {
  if (status === "FAILED" || isSmearModerationNote(note) || isUnconfirmedReplyNote(note) || note === REPLY_NOT_SENT_NOTE) return "unanswered";
  if (status === "ESCALATED" && !replyText?.trim() && (note ?? "").includes("duplicate_public_reply")) return "unanswered";
  return "bot_choice";
}

/** «Звать ли» при включённом рубильнике технических отказов. */
export function commentNeedsHuman(status: string, note: string | null): boolean {
  return commentNeed(status, note) !== "no";
}

/** Рубильник «Комментарий со сбоем бота — человеку» (Settings.commentFailureWatchEnabled). */
export async function isCommentFailureWatchEnabled(): Promise<boolean> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { commentFailureWatchEnabled: true } });
  return s?.commentFailureWatchEnabled ?? true;
}

/** Причина простыми словами — без служебных кодов. */
export function plainCommentReason(status: string, note: string | null): string {
  if (isSmearModerationNote(note)) {
    // Удалённое не вернуть, поэтому текст для удаления свой (ревью 09.12). Клевету бот больше не удаляет —
    // DELETED здесь только у старых записей.
    if (status === "DELETED") return "бот удалил комментарий как клевету или чужую рекламу. Вернуть его нельзя: если это был покупатель, свяжитесь с ним сами";
    if (status === "HIDDEN") {
      return /^managed_core:spam;model;/.test(note ?? "")
        ? "бот скрыл комментарий как чужую рекламу по совету ИИ. Если это покупатель, верните комментарий в разделе «Комментарии» и ответьте"
        : "бот скрыл комментарий как клевету. Если это настоящая жалоба покупателя, верните его в разделе «Комментарии» и ответьте";
    }
    return "бот не смог скрыть комментарий с клеветой или чужой рекламой. Скройте его вручную";
  }
  if (isUnconfirmedReplyNote(note)) return "ответ бота мог уйти под пост, а мог и нет — проверьте под постом и ответьте, если ответа нет";
  if (note === REPLY_NOT_SENT_NOTE) return "Meta не приняла ответ бота, под постом ответа нет — ответьте вручную";
  if (note === STUCK_RETRIES_NOTE) return "бот много раз не смог разобрать комментарий — ответьте вручную";
  if (note?.startsWith("managed_core:failed:moderation_expired")) return "бот не смог скрыть спам или клевету: Meta не дала доступ — скройте комментарий вручную";
  if (note?.includes("moderation")) return "бот не уверен, скрывать ли комментарий — решите сами";
  if (note?.includes("duplicate_public_reply")) return "бот ответил бы этому человеку то же, что уже писал под этим постом — ответьте по существу";
  if (/^managed_core:failed:(?:round_limit|tool_limit|output_limit)/.test(note ?? "")) return "бот запутался в вопросе и ответа не подготовил";
  if (status === "PENDING" || status === "WORKING" || status === "ERROR") return "бот не ответил за полчаса (сбой ИИ или очереди)";
  if (note === "ai_down") return "ИИ был недоступен, бот так и не ответил";
  if (note === "youtube_down") return "YouTube больше суток не принимал ответ бота";
  if (status === "FAILED" && commentNeed(status, note) === "technical") return "у бота сорвался ответ по технической причине";
  if (status === "FAILED") return "бот не смог подготовить ответ";
  return "бот передал вопрос человеку";
}

export interface CommentSweepResult {
  checked: number;
  alerted: number;
}

/**
 * Тик крона. ОДНА сводка за тик, а не пуш на каждый комментарий (ревью 192-6:
 * волна спама на модерацию дала бы сотни пушей; правило владельца «редко
 * беспокоить»). Отметка ставится на каждый комментарий атомарно ДО отправки;
 * сводка не ушла — отметки снимаются, следующий тик попробует снова.
 */
export async function runCommentNeedsHumanSweep(now: Date = new Date()): Promise<CommentSweepResult> {
  const technicalOn = await isCommentFailureWatchEnabled();
  // Общий ползунок «Отвечать на комментарии» выключен — очередь стоит намеренно, это не сбой бота.
  const queueRuns = technicalOn && (await loadBotCapabilities()).comments;
  // Финалы (ESCALATED/FAILED) — по времени финала; застрявшие в очереди (PENDING/WORKING/ERROR) —
  // по времени появления комментария: дольше COMMENT_STUCK_MS без ответа — бот уже не справился.
  const rows = await prisma.$queryRaw<Array<{ commentId: string; channel: string; status: string; note: string | null; authorName: string | null; text: string; replyText: string | null }>>`
    SELECT c."commentId", c."channel", c."status", c."note", c."authorName", c."text", c."replyText"
    FROM "InstagramComment" c
    WHERE (
        (c."status" IN ('ESCALATED','FAILED')
          AND c."updatedAt" >= ${new Date(now.getTime() - LOOKBACK_MS)}
          AND c."updatedAt" <= ${new Date(now.getTime() - MIN_AGE_MS)})
        -- Клевета, скрытая кодом (09.12.2026): каждую показываем человеку, вдруг это жалоба по делу.
        OR (c."status" IN ('HIDDEN','DELETED','SKIPPED')
          AND (c."note" LIKE 'managed_core:smear;%' OR c."note" LIKE 'managed_core:spam;model;%'
            OR c."note" LIKE 'smear: %' OR c."note" LIKE '%; smear: %')
          AND c."updatedAt" >= ${new Date(now.getTime() - LOOKBACK_MS)}
          AND c."updatedAt" <= ${new Date(now.getTime() - MIN_AGE_MS)})
        -- Очередь Meta (Instagram, Facebook) разбирает processDueComments; у YouTube и групп Telegram свои очереди и
        -- свои рубильники — их застрявшие здесь не судим, их финалы (FAILED/ESCALATED) — да.
        OR (${queueRuns}::boolean AND c."status" IN ('PENDING','WORKING','ERROR') AND c."channel" IN ('INSTAGRAM','FACEBOOK')
          AND c."createdAt" >= ${new Date(now.getTime() - STUCK_LOOKBACK_MS)}
          AND c."createdAt" <= ${new Date(now.getTime() - COMMENT_STUCK_MS)})
      )
      -- Рубильник выключен: технические финалы не берём вовсе, иначе пачка таких (не отмечаемых) строк каждый тик
      -- занимает предел выборки и вытесняет комментарии, где бот сам позвал человека (ревью 197-1).
      AND (${technicalOn}::boolean OR NOT (coalesce(c."note",'') IN ('ai_down','youtube_down')
        OR coalesce(substring(coalesce(c."note",'') from '^managed_core:failed:([a-z_]+)') = ANY(${[...TECHNICAL_CORE_FAILURES]}::text[]), false)))
      AND NOT EXISTS (SELECT 1 FROM "Notification" n WHERE n."tag" = 'ig-comment-' || c."commentId")
      AND NOT EXISTS (SELECT 1 FROM "ProcessedMessage" p WHERE p."channel" = ${CLAIM_CHANNEL} AND p."messageId" = c."commentId")
    ORDER BY c."updatedAt" ASC
    LIMIT ${SWEEP_LIMIT}`;
  if (!rows.length) return { checked: 0, alerted: 0 };
  const claim = (commentId: string) => prisma.$executeRaw`INSERT INTO "ProcessedMessage" ("id","channel","messageId","createdAt","completedAt")
    VALUES (${randomUUID()},${CLAIM_CHANNEL},${commentId},now(),now()) ON CONFLICT ("channel","messageId") DO NOTHING`;
  const due: typeof rows = [];
  // «Бот отвечает сам» (18.11.2026, lib/botAnswersItself.ts): «бот передал вопрос человеку» руководству не идёт; технические
  // отказы (ИИ недоступен, застрял в очереди) — как раньше.
  const selfAnswer = await loadBotAnswersItself();
  for (const row of rows) {
    const need = commentNeed(row.status, row.note);
    // Рубильник выключен: технический отказ не отмечаем — включат, и сводка уйдёт (в пределах суток).
    if (need === "technical" && !technicalOn) continue;
    if (need === "no" || (need === "human" && !staffSignalAllowed({ on: selfAnswer, kind: commentSignalKind(row.status, row.note, row.replyText) }))) {
      // Решено «человека не звать» — отмечаем, чтобы такие строки не занимали предел выборки каждый тик.
      await claim(row.commentId);
      continue;
    }
    due.push(row);
  }
  if (!due.length) return { checked: rows.length, alerted: 0 };
  const recipients = await findAgentsWithPermission("messages.view");
  if (!recipients.length) {
    // Отметки не ставим: появится получатель — сводка уйдёт.
    void logSystemError("meta", `Комментарии ждут человека (${due.length}), но в CRM нет никого с правом «Сообщения».`,
      { dedupKey: "comment-needs-human-no-recipients" });
    return { checked: rows.length, alerted: 0 };
  }
  const claimed: typeof due = [];
  for (const row of due) if ((await claim(row.commentId)) === 1) claimed.push(row);
  if (!claimed.length) return { checked: rows.length, alerted: 0 };
  try {
    const first = claimed[0]!;
    const author = first.authorName ? `@${first.authorName}` : "Подписчик";
    const places = [...new Set(claimed.map((r) => PLACE[r.channel] ?? r.channel))].join(", ");
    await sendPushToAgents(recipients, {
      kind: "message",
      title: claimed.length === 1
        ? `💬 ${places}: ответьте на комментарий вручную`
        : `💬 ${places}: ${claimed.length} комментариев ждут ответа`,
      body: `${author}: «${first.text.slice(0, 120)}» — ${plainCommentReason(first.status, first.note)}.` +
        (claimed.length > 1 ? ` И ещё ${claimed.length - 1} — в разделе комментариев.` : ""),
      // Одна скрытая клевета — сразу в раздел «Комментарии», где её можно вернуть.
      url: claimed.length === 1 && isSmearModerationNote(first.note) ? "/comments" : "/messages",
      // Один тег на сводку: новая заменяет прежнюю в колокольчике, а не копится.
      tag: claimed.length === 1 ? commentTag(first.commentId) : "comments-need-human",
    });
    return { checked: rows.length, alerted: claimed.length };
  } catch (err) {
    await prisma.processedMessage.deleteMany({ where: { channel: CLAIM_CHANNEL, messageId: { in: claimed.map((r) => r.commentId) } } }).catch(() => {});
    void logSystemError("meta", `Сводка «комментарии ждут человека» не отправлена: ${err instanceof Error ? err.message : String(err)}`,
      { dedupKey: "comment-needs-human-push-failed" });
    return { checked: rows.length, alerted: 0 };
  }
}
