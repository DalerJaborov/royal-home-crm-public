import { createHash } from "node:crypto";
import { prisma } from "../db.js";
import { extractAllPhones, looksDialable } from "./shared/phoneText.js";
import { fullPhoneIdentity } from "./clientPhoneFacts.js";
import { scrubMentionedClientPhonesInText } from "./clientPhoneMasking.js";
import { clientOwnPhoneFact, phoneTakenElsewhere } from "./clientPhoneCapture.js";
import { isOwnAgencyNumber } from "./publicAgencyContact.js";
import { followSellerPhoneChange } from "./propertyOwnerRelink.js";
import { createNotification } from "./notifications.js";
import { logTimeline } from "./timeline.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";
import { parseMessageEditEvents } from "../messengers/messageEditEvents.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { reconcileEditedReferralPhone } from "./referralLead.js";
import { txScope } from "./transactionScope.js";

/**
 * КЛИЕНТ ИСПРАВИЛ СООБЩЕНИЕ (24.12.2026). Живой случай: клиент написал номер без одной цифры, через минуту исправил
 * то же сообщение в Instagram — CRM этого не видела (правки не разбирались вовсе), карточка осталась с неверным номером,
 * агенты 11 дней не могли дозвониться.
 *
 * Одна дверь для всех каналов: вебхуки Meta (messengers/messageEditEvents.ts), Telegram `edited_message` и сверка с Graph
 * (metaInboxReconcile.ts). Что делает:
 *  1) находит реплику клиента по mid, новый текст кладёт на её место (с той же маскировкой запасных номеров), прежний —
 *     в `edits` рядом, ставит `editedAt` — в переписке «изменено»;
 *  2) номер: если исправленное сообщение и дало номер карточки, а номер с тех пор никто не менял, — карточка получает
 *     новый номер; иначе новый номер ложится запасным. В обоих случаях — уведомление агенту и запись в истории;
 *  3) бот клиенту ничего не пишет.
 * Повтор доставки и поздняя старая правка ничего не портят: строка MessageEditEvent на правку и номер версии.
 * Правка, пришедшая раньше самого сообщения, ждёт и применяется проходом `sweepPendingMessageEdits`.
 */
export type EditChannel = "INSTAGRAM" | "FACEBOOK" | "WHATSAPP" | "TELEGRAM";
export interface ClientMessageEdit {
  channel: EditChannel;
  accountExternalId?: string | null;
  senderId: string;
  mid: string;
  text: string;
  /** num_edit / время события; null — сверка с Graph (номера правки нет). */
  version: number | null;
  at: Date;
  source?: "webhook" | "reconcile";
}
export type EditOutcome = "applied" | "same" | "stale" | "phone_only" | "pending" | "duplicate" | "not_found";

/** Сколько ждать сообщение, если правка пришла раньше него (окно склейки сообщений — секунды). */
export const EDIT_WAIT_FOR_MESSAGE_MS = 2 * 60_000;
/** Сколько правка ждёт применения, прежде чем закрыться «expired». */
export const EDIT_PENDING_TTL_MS = 24 * 60 * 60_000;
const MAX_KEPT_EDITS = 5;
const EDIT_MARK = "✎ ";

type StoredMessage = Record<string, unknown> & { role?: unknown; content?: unknown; mid?: unknown; at?: unknown;
  editVersion?: unknown; edits?: unknown; editedAt?: unknown };

const editKeyOf = (e: ClientMessageEdit) => `${e.version ?? "g"}:${createHash("sha1").update(e.text).digest("hex").slice(0, 16)}`;

export async function applyClientMessageEdit(edit: ClientMessageEdit, now: Date = new Date()): Promise<EditOutcome> {
  const source = edit.source ?? "webhook";
  const editKey = editKeyOf(edit);
  const created = await prisma.messageEditEvent.createMany({
    data: [{ channel: edit.channel, mid: edit.mid, editKey, version: edit.version, senderId: edit.senderId,
      accountExternalId: edit.accountExternalId ?? null, source, text: edit.text, editedAt: edit.at }],
    skipDuplicates: true,
  });
  if (!created.count) {
    const row = await prisma.messageEditEvent.findUnique({ where: { channel_mid_editKey: { channel: edit.channel, mid: edit.mid, editKey } }, select: { appliedAt: true } });
    if (row?.appliedAt) return "duplicate";
  }
  return processEdit(edit, editKey, now);
}

async function processEdit(edit: ClientMessageEdit, editKey: string, now: Date): Promise<EditOutcome> {
  const found = await findConversation(edit);
  let outcome: EditOutcome;
  let conversationId: string | null = found?.id ?? null;
  let clientId: string | null = found?.clientId ?? null;
  if (found) {
    outcome = await oneEditAtATime(found.id, edit.mid, async () => {
      const done = await rewriteMessage(found.id, found.telegram, found.clientId, edit);
      // И для «stale»/«same»: прошлая попытка могла записать текст и оборваться до этой строки — тогда лид терялся.
      // Повтор безвреден: сторож лидов лишь ещё раз перечитает переписку.
      if (done !== "not_found" && !found.clientId && !found.telegram) await reopenLeadIntake(found.id, edit.mid);
      return done;
    });
  } else if (edit.source === "reconcile") {
    outcome = "not_found"; // сверка видит только то, что уже лежит в переписке
  } else {
    // Сообщение ещё не легло (окно склейки) — ждём прохода. Дольше — оно склеено под чужим mid или ушло из ленты: только номер.
    if (now.getTime() - edit.at.getTime() < EDIT_WAIT_FOR_MESSAGE_MS) return "pending";
    const latest = await latestConversation(edit);
    if (latest?.clientId) await reconcileEditedPhone({ clientId: latest.clientId, conversationId: latest.id, telegram: edit.channel === "TELEGRAM",
      at: edit.at, oldText: null, newText: edit.text, mid: edit.mid });
    outcome = latest ? "phone_only" : "not_found";
    conversationId = latest?.id ?? null;
    clientId = latest?.clientId ?? null;
  }
  await prisma.messageEditEvent.updateMany({
    where: { channel: edit.channel, mid: edit.mid, editKey, appliedAt: null },
    data: { appliedAt: now, outcome, text: "", conversationId, clientId },
  });
  return outcome;
}

async function findConversation(edit: ClientMessageEdit): Promise<{ id: string; clientId: string | null; telegram: boolean } | null> {
  const probe = JSON.stringify([{ mid: edit.mid }]);
  if (edit.channel === "TELEGRAM") {
    const rows = await prisma.$queryRaw<Array<{ id: string; clientId: string | null }>>`
      SELECT "id", "clientId" FROM "TelegramConversation" WHERE "chatId" = ${edit.senderId} AND "messages" @> ${probe}::jsonb LIMIT 1`;
    return rows[0] ? { ...rows[0], telegram: true } : null;
  }
  const rows = await prisma.$queryRaw<Array<{ id: string; clientId: string | null }>>`
    SELECT "id", "clientId" FROM "BotConversation"
    WHERE "channel" = ${edit.channel} AND "subscriberId" = ${edit.senderId} AND "messages" @> ${probe}::jsonb
    ORDER BY "lastMessageAt" DESC NULLS LAST LIMIT 1`;
  return rows[0] ? { ...rows[0], telegram: false } : null;
}

/**
 * Аккаунты компании, на которые пришла правка (ревью #651, п.4): один и тот же человек может писать двум нашим номерам
 * или страницам — переписка берётся только того аккаунта, куда пришла правка. null — фильтра нет (Telegram, старые
 * переписки без аккаунта); [] — аккаунт незнаком: «последнюю переписку» не угадываем.
 */
async function companyAccountIds(edit: ClientMessageEdit): Promise<string[] | null> {
  if (edit.channel === "TELEGRAM" || !edit.accountExternalId) return null;
  const x = edit.accountExternalId;
  const rows = await prisma.messengerAccount.findMany({
    where: { channel: edit.channel, OR: [{ externalId: x }, { messagingId: x }, { pageId: x }, { extraExternalIds: { has: x } }] },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

async function latestConversation(edit: ClientMessageEdit): Promise<{ id: string; clientId: string | null } | null> {
  if (edit.channel === "TELEGRAM") {
    return prisma.telegramConversation.findFirst({ where: { chatId: edit.senderId }, select: { id: true, clientId: true } });
  }
  const accounts = await companyAccountIds(edit);
  if (accounts && !accounts.length) {
    // Аккаунт незнаком — только если у компании вообще нет заведённых аккаунтов этого канала (прежняя схема настроек).
    const any = await prisma.messengerAccount.count({ where: { channel: edit.channel } });
    if (any > 0) return null;
  }
  const pick = (accountFilter: object) => prisma.botConversation.findFirst({
    where: { channel: edit.channel, subscriberId: edit.senderId, ...accountFilter },
    orderBy: { lastMessageAt: "desc" }, select: { id: true, clientId: true },
  });
  if (!accounts?.length) return pick({});
  // Переписка того аккаунта; нет — старая переписка без аккаунта (до заведения аккаунтов), но не чужого аккаунта.
  return (await pick({ accountId: { in: accounts } })) ?? pick({ accountId: null });
}

/**
 * НОВЫЙ ЛИД: карточки ещё нет (номер был неверный — бот переспросил, карточка не завелась), клиент исправил сообщение.
 * Исправленный номер идёт обычным приёмом заявок — сторожем лидов (lib/phoneLeadWatchdog.ts), а не своей дверью: его
 * отметка попытки сдвигается на момент исправленного сообщения, и следующий проход перечитывает его (ревью #651, п.2).
 */
async function reopenLeadIntake(conversationId: string, mid: string): Promise<void> {
  const rows = await prisma.$queryRaw<Array<{ at: string | null }>>`
    SELECT m.elem ->> 'at' AS "at" FROM "BotConversation" c
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."messages") = 'array' THEN c."messages" ELSE '[]'::jsonb END) AS m(elem)
    WHERE c."id" = ${conversationId} AND m.elem ->> 'role' = 'user' AND m.elem ->> 'mid' = ${mid} LIMIT 1`;
  const at = rows[0]?.at ? new Date(rows[0].at) : null;
  if (!at || Number.isNaN(at.getTime())) return;
  const before = new Date(at.getTime() - 1);
  await prisma.botConversation.updateMany({
    where: { id: conversationId, clientId: null, watchdogAttemptedAt: { gte: before } },
    data: { watchdogAttemptedAt: before },
  });
}

/**
 * Правки ОДНОГО сообщения — строго по очереди (26.12.2026). Клиент исправил номер A → B → C, два вебхука разом прочитали
 * «A»: первый поставил в карточку B, второй искал в карточке A, не нашёл и положил C запасным — агент звонил на B.
 * Под замком вторая правка читает уже исправленный текст и карточку, а опоздавшая старая версия видит новую и отходит.
 * Замок в базе — от второго процесса. Он держит своё соединение, пока работа идёт в других, поэтому внутри процесса правки
 * стоят в очереди: больше одного лишнего соединения не занимаем. Замок живёт до полуминуты; более долгая работа доходит
 * до конца уже без него (текст бережёт номер версии), и её результат — настоящий, хотя сам замок закрылся с ошибкой.
 */
let editQueue: Promise<unknown> = Promise.resolve();
function oneEditAtATime<T>(conversationId: string, mid: string, work: () => Promise<T>): Promise<T> {
  let finished: { value: T } | null = null;
  const mine = editQueue.then(() => prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`message-edit:${conversationId}:${mid}`}))`;
    // Транзакция замка — не транзакция правки: журнал переходов и дела «после фиксации» работают как без неё.
    finished = { value: await txScope.exit(work) };
  }, { maxWait: 10_000, timeout: 30_000 })).catch((err: unknown) => {
    if (!finished) throw err;
  }).then(() => finished!.value);
  editQueue = mine.catch(() => undefined);
  return mine;
}

/**
 * Новый текст на место реплики. Склеенная реплика (несколько сообщений одной строкой) — правка дописывается строкой «✎».
 * Переписка целиком в память не читается (контейнер API живёт в 768 МБ): база отдаёт одну реплику и её номер,
 * запись — jsonb_set по этому номеру под замком строки.
 */
async function rewriteMessage(conversationId: string, telegram: boolean, clientId: string | null, edit: ClientMessageEdit): Promise<EditOutcome> {
  // Сначала номер (по прежнему тексту), потом маскировка нового текста — уже с новым номером карточки.
  const before = await readMessage(prisma, conversationId, telegram, edit.mid);
  if (!before) return "not_found";
  const oldContent = typeof before.message.content === "string" ? before.message.content : "";
  const storedVersion = typeof before.message.editVersion === "number" ? before.message.editVersion : null;
  if (edit.version !== null && storedVersion !== null && edit.version <= storedVersion) return "stale";
  const mask = async () => {
    if (!clientId) return edit.text;
    try {
      return (await scrubMentionedClientPhonesInText(edit.text, clientId)).text;
    } catch (err) {
      console.error("[phone-mask] правка сообщения:", err instanceof Error ? err.message : err);
      return edit.text;
    }
  };
  let masked = await mask();
  // Исправили номер ЗНАКОМОГО (прежний текст нёс номер из referralPhones): новый — тоже его, клиенту не пишем; без карточки
  // сторож его тоже не возьмёт — номер дописан в referralPhones до того, как новый текст ляжет (ревью #653, второй круг, п.1).
  // Роли номеров прежнего и нового текста — одной функцией (lib/referralLead.ts): изменился номер знакомого — его путь,
  // свой — путь номера клиента ниже (с уже известным своим номером), оба — каждый своим (ревью #653, третий круг, п.1).
  const referral = !telegram && !sameClientText(oldContent, masked)
    ? await reconcileEditedReferralPhone({ conversationId, oldText: oldContent, newText: edit.text }) : { handled: false, ownPhone: null };
  if ((!referral.handled || referral.ownPhone) && !sameClientText(oldContent, masked) && clientId) {
    const at = typeof before.message.at === "string" && !Number.isNaN(Date.parse(before.message.at)) ? new Date(before.message.at) : edit.at;
    await reconcileEditedPhone({ clientId, conversationId, telegram, at, oldText: oldContent.includes("\n") ? null : oldContent, newText: edit.text,
      mid: edit.mid, ...(referral.ownPhone ? { ownPhone: referral.ownPhone } : {}) });
    masked = await mask();
  }
  const table = telegram ? "TelegramConversation" : "BotConversation";
  return prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT 1 FROM "${table}" WHERE "id" = $1 FOR UPDATE`, conversationId);
    const found = await readMessage(tx, conversationId, telegram, edit.mid);
    if (!found) return "not_found" as const;
    const current = found.message;
    const currentVersion = typeof current.editVersion === "number" ? current.editVersion : null;
    if (edit.version !== null && currentVersion !== null && edit.version <= currentVersion) return "stale" as const;
    const content = typeof current.content === "string" ? current.content : "";
    const isSame = sameClientText(content, masked);
    const history = Array.isArray(current.edits) ? (current.edits as unknown[]) : [];
    const next: StoredMessage = isSame
      ? { ...current, ...(edit.version !== null ? { editVersion: edit.version } : {}) }
      : {
          ...current,
          content: content.includes("\n") ? `${content}\n${EDIT_MARK}${masked}` : masked,
          editedAt: edit.at.toISOString(),
          ...(edit.version !== null ? { editVersion: edit.version } : {}),
          edits: [...history, { content, at: typeof current.editedAt === "string" ? current.editedAt : current.at ?? null }].slice(-MAX_KEPT_EDITS),
        };
    await tx.$executeRawUnsafe(`UPDATE "${table}" SET "messages" = jsonb_set("messages", ARRAY[$1::text], $2::jsonb) WHERE "id" = $3`,
      String(found.index), JSON.stringify(next), conversationId);
    return isSame ? ("same" as const) : ("applied" as const);
  });
}

type Db = Pick<typeof prisma, "$queryRawUnsafe">;
/** Одна реплика клиента по mid и её номер в массиве — без чтения всей переписки. */
async function readMessage(db: Db, conversationId: string, telegram: boolean, mid: string): Promise<{ index: number; message: StoredMessage } | null> {
  const table = telegram ? "TelegramConversation" : "BotConversation";
  const rows = await db.$queryRawUnsafe<Array<{ idx: number; elem: StoredMessage }>>(
    `SELECT (m.ord - 1)::int AS "idx", m.elem AS "elem" FROM "${table}" c
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."messages") = 'array' THEN c."messages" ELSE '[]'::jsonb END) WITH ORDINALITY AS m(elem, ord)
     WHERE c."id" = $1 AND m.elem ->> 'role' = 'user' AND m.elem ->> 'mid' = $2 ORDER BY m.ord DESC LIMIT 1`, conversationId, mid);
  return rows[0] ? { index: rows[0].idx, message: rows[0].elem } : null;
}

const digitsOf = (s: string) => s.replace(/\D/g, "");

/**
 * Номер из исправленного сообщения — ТЕМИ ЖЕ ПРАВИЛАМИ, ЧТО ДВЕРЬ НОМЕРА (clientPhoneCapture.clientOwnPhoneFact, ревью #651,
 * п.3): только свой номер клиента; номер третьего лица («номер хозяина», «жены»), агентства, сотрудника, другой карточки —
 * не пишем. Карточку меняем только при ЯВНОМ исправлении: прежний текст ЭТОГО сообщения содержал номер карточки, а новый
 * текст его больше не содержит и даёт другой свой номер; и по номеру ещё ни разу не поговорили. Номер, просто убранный
 * из текста, ничего не меняет. Иначе — запасной. Под теми же замками, что дверь номера. Агенту — уведомление и история.
 */
export async function reconcileEditedPhone(input: { clientId: string; conversationId: string; telegram: boolean; at: Date; oldText: string | null;
  newText: string; mid?: string;
  /** Свой номер клиента уже определён функцией ролей (сообщение с номерами знакомых, lib/referralLead.ts). */
  ownPhone?: string }): Promise<"replaced" | "added" | "conflict" | "none"> {
  const found = input.ownPhone ? { fact: { phone: input.ownPhone, correction: false } }
    : await clientOwnPhoneFact({ kind: "CONVERSATION", id: input.conversationId, at: input.at, text: input.newText,
      clientId: input.clientId, telegram: input.telegram, ...(input.mid ? { mid: input.mid } : {}) });
  if (!found || !looksDialable(found.fact.phone) || isOwnAgencyNumber(found.fact.phone)) return "none";
  const newPhone = found.fact.phone;
  const identity = fullPhoneIdentity(newPhone);
  const result = await prisma.$transaction(async (db) => {
    await db.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`client-phone:${identity}`}))`;
    await db.$queryRaw`SELECT id FROM "Client" WHERE id = ${input.clientId} FOR UPDATE`;
    const client = await db.client.findUnique({ where: { id: input.clientId },
      select: { id: true, phone: true, whatsappPhone: true, extraPhones: true, assignedAgentId: true, deletedAt: true } });
    if (!client || client.deletedAt) return null;
    const known = [client.phone, client.whatsappPhone, ...client.extraPhones].filter((p): p is string => !!p);
    if (known.some((p) => fullPhoneIdentity(p) === identity)) return null;
    if (await phoneTakenElsewhere(db, client.id, identity)) return { client, kind: "conflict" as const };
    const cardDigits = digitsOf(client.phone ?? "");
    const national = cardDigits.startsWith("992") ? cardDigits.slice(3) : cardDigits.slice(-9);
    // Прежний номер остался в новом тексте отдельным номером («мой … и жены …») — это второй номер, не исправление.
    const stillThere = !!client.phone && extractAllPhones(input.newText).some((p) => fullPhoneIdentity(p) === fullPhoneIdentity(client.phone!));
    const supplied = !!input.oldText && national.length >= 7 && digitsOf(input.oldText).includes(national) && !stillThere;
    const talked = supplied ? await db.interaction.count({ where: { clientId: client.id, type: "CALL", archiveReview: false, callAttempt: "TALKED" } }) : 0;
    if (supplied && talked === 0) {
      const keepOld = client.phone && looksDialable(client.phone) ? [client.phone] : [];
      // Объекты продавца с прежним номером собственника следуют за карточкой — как при правке руками (card.ts PATCH).
      if (client.phone) await followSellerPhoneChange(db, client.id, client.phone, newPhone);
      await db.client.update({ where: { id: client.id }, data: { phone: newPhone, extraPhones: [...new Set([...client.extraPhones, ...keepOld])] } });
      return { client, kind: "replaced" as const };
    }
    await db.client.update({ where: { id: client.id }, data: { extraPhones: [...new Set([...client.extraPhones, newPhone])] } });
    return { client, kind: "added" as const };
  });
  if (!result) return "none";
  const text = result.kind === "replaced" ? "Клиент исправил номер в сообщении — номер в карточке обновлён."
    : result.kind === "added" ? "Клиент исправил сообщение и написал другой номер — он добавлен запасным. Уточните, какой верный."
    : "Клиент исправил номер в сообщении, но такой номер уже есть в другой карточке или у сотрудника. Проверьте.";
  await tellAgent(result.client.id, result.client.assignedAgentId, text, input.conversationId);
  return result.kind;
}

async function tellAgent(clientId: string, agentId: string | null, text: string, conversationId: string): Promise<void> {
  await logTimeline({ clientId, actor: { kind: "system", source: "message-edit", subjectAgentId: agentId }, type: "SYSTEM", notes: text })
    .catch((err) => void logSystemError("api", `Правка сообщения: запись в историю не легла: ${describeError(err)}`, { dedupKey: "message-edit-timeline" }));
  if (agentId) {
    await createNotification({ agentId, kind: "client_phone_corrected", title: "Клиент исправил номер", body: text,
      url: `/clients/${clientId}`, tag: `phone-edit:${clientId}:${conversationId}` });
  }
}

/** Правки, пришедшие раньше своих сообщений: применить, когда сообщение легло (зовёт сверка переписки раз в 10 минут). */
export async function sweepPendingMessageEdits(now: Date = new Date()): Promise<number> {
  // Правка, которую сутки не удаётся применить (ошибка, нет переписки), закрывается «expired»: иначе вечные
  // повторы держали бы первые сто мест очереди, а текст клиента лежал бы в таблице без срока.
  const expiredBefore = new Date(now.getTime() - EDIT_PENDING_TTL_MS);
  await prisma.messageEditEvent.updateMany({
    where: { appliedAt: null, receivedAt: { lt: expiredBefore } },
    data: { appliedAt: now, outcome: "expired", text: "" },
  });
  const rows = await prisma.messageEditEvent.findMany({
    where: { appliedAt: null, receivedAt: { gte: expiredBefore, lt: new Date(now.getTime() - EDIT_WAIT_FOR_MESSAGE_MS) } },
    orderBy: { receivedAt: "asc" }, take: 100,
  });
  let done = 0;
  for (const row of rows) {
    const edit: ClientMessageEdit = { channel: row.channel as EditChannel, accountExternalId: row.accountExternalId, senderId: row.senderId,
      mid: row.mid, text: row.text, version: row.version, at: row.editedAt, source: row.source === "reconcile" ? "reconcile" : "webhook" };
    const outcome = await processEdit(edit, row.editKey, now).catch((err) => {
      void logSystemError("api", `Правка сообщения клиента не применена: ${describeError(err)}`, { dedupKey: "message-edit-sweep" });
      return "pending" as const;
    });
    if (outcome !== "pending") done++;
  }
  return done;
}


/**
 * Тот же ли это текст, что лежит в CRM: «*» в сохранённом — цифра, спрятанная маской запасного номера
 * (phoneCrypto.maskPhoneRaw меняет цифру на «*» один к одному); склеенная реплика кончается этим текстом.
 */
export function sameClientText(stored: string, typed: string): boolean {
  const eq = (a: string, b: string) => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !(a[i] === "*" && /\d/.test(b[i]!))) return false;
    return true;
  };
  if (eq(stored, typed)) return true;
  if (stored.length > typed.length && stored[stored.length - typed.length - 1] === "\n" && eq(stored.slice(-typed.length), typed)) return true;
  if (stored.endsWith(`${EDIT_MARK}${typed}`)) return true;
  // Ревью #651, п.5: пробелы, переносы, невидимые символы и разные формы одной буквы (Unicode) — не правка.
  // Склеенная реплика: совпадение с любой её частью — тоже не правка (ложная правка хуже пропущенной).
  const t = looseText(typed);
  if (!t) return looseText(stored) === "";
  const parts = stored.split("\n").map((p) => p.startsWith(EDIT_MARK) ? p.slice(EDIT_MARK.length) : p);
  return [stored, ...parts].some((p) => eq(looseText(p), t));
}

/** Текст без различий, которых клиент не видит: форма Unicode, невидимые символы, пробелы и переносы. */
function looseText(text: string): string {
  return text.normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * СВЕРКА БЕЗ ВЕБХУКА (24.12.2026): сверка переписок (metaInboxReconcile.ts, раз в 10 минут) уже читает из Graph последние
 * сообщения с тем же mid. Текст клиента в Graph отличается от сохранённого — значит, клиент его исправил (отдаёт ли Graph
 * исправленный текст — проверяется только вживую). Ложная «правка» хуже пропущенной, поэтому мимо:
 *  - реплики с вложениями и служебной пометкой в начале («[📷]», «(комментарий …)»): их текст в CRM собран не только из слов клиента;
 *  - текст, совпадающий с одной из прежних версий (Graph отдаёт старый текст — нельзя откатить правку из вебхука);
 *  - тот же текст с нашей припиской (одно содержит другое, а цифры те же).
 */
export async function reconcileEditedTexts(channel: "INSTAGRAM" | "FACEBOOK", messages: ReadonlyArray<{ mid: string; fromId: string; text: string }>,
  now: Date = new Date()): Promise<number> {
  const withText = messages.filter((m) => m.mid && m.fromId && m.text.trim());
  if (!withText.length) return 0;
  const stored = await prisma.$queryRaw<Array<{ mid: string; content: string | null; hasAttachments: boolean; edits: unknown }>>`
    SELECT m.elem ->> 'mid' AS "mid", m.elem ->> 'content' AS "content", (m.elem ? 'attachments') AS "hasAttachments", m.elem -> 'edits' AS "edits"
    FROM "BotConversation" c CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."messages") = 'array' THEN c."messages" ELSE '[]'::jsonb END) AS m(elem)
    WHERE c."channel" = ${channel} AND c."subscriberId" = ANY(${[...new Set(withText.map((m) => m.fromId))]}::text[])
      AND m.elem ->> 'role' = 'user' AND m.elem ->> 'mid' = ANY(${withText.map((m) => m.mid)}::text[])`;
  const byMid = new Map(stored.map((s) => [s.mid, s]));
  const digits = (t: string) => t.replace(/\D/g, "");
  let changed = 0;
  for (const m of withText) {
    const s = byMid.get(m.mid);
    if (!s || s.hasAttachments || typeof s.content !== "string" || !s.content.trim() || /^[[(]/.test(s.content)) continue;
    const text = m.text.trim();
    if (sameClientText(s.content, text)) continue;
    const older = Array.isArray(s.edits) ? s.edits.map((e) => (e && typeof e === "object" ? (e as { content?: unknown }).content : null)) : [];
    if (older.some((o) => typeof o === "string" && sameClientText(o, text))) continue;
    if ((s.content.includes(text) || text.includes(s.content)) && digits(s.content) === digits(text)) continue;
    const outcome = await applyClientMessageEdit({ channel, senderId: m.fromId, mid: m.mid, text, version: null, at: now, source: "reconcile" }, now);
    if (outcome === "applied") changed++;
  }
  return changed;
}

/** Вебхук Meta: все правки из тела (обычно одна). Тело уже проверено подписью. Сбой одной правки не мешает остальным. */
export async function handleMessageEditWebhook(body: unknown): Promise<void> {
  const events = parseMessageEditEvents(body);
  // Выключатель «Клиент исправил сообщение» (clientMessageEditsEnabled, по умолчанию ВЫКЛ): выключен — ни записи, ни правки.
  if (!events.length || !(await automationSwitchOn("clientMessageEditsEnabled"))) return;
  for (const event of events) {
    await applyClientMessageEdit({ ...event, source: "webhook" }).catch((err) =>
      void logSystemError("meta", `Правка сообщения клиента не применена: ${describeError(err)}`, { dedupKey: "message-edit-webhook" }));
  }
}
