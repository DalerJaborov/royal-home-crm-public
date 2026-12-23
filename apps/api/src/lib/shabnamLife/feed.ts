import { prisma } from "../../db.js";
import { assistantBotTelegramId } from "../../telegram/assistantGroupContext.js";
import { dushanbeDateTimeString } from "../dushanbeTime.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { collectDailyRecap, type DailyRecapNumbers } from "../shabnamRoles/dailyRecap.js";
import { findMatchingClients } from "../../routes/matching.js";
import { describeError } from "../describeError.js";
import { hidePhonesCompletely } from "../phoneTextMask.js";

/**
 * «СЫРЬЁ» ДЛЯ ПОРЫВА ШАБНАМ (29.11.2026). Код собирает, что происходит, — модель сама выбирает, что заметить.
 * Каждая строка с числом — то, что потом сверяет проверка цифр (checks.unknownNumbers): «цифры только из базы».
 * Телефонов здесь нет: текст каждого сообщения, свои посты, имена клиентов и названия объектов — маской группы
 * (hidePhonesCompletely) по месту; собранная лента целиком маской не идёт (номера сообщений и даты склеились бы в «номер»).
 * Плохого про конкретного сотрудника («у Тимура меньше всех») сюда не кладём: в группу это не должно попасть.
 */

const GROUP_WINDOW_MS = 48 * 3_600_000;
const GROUP_LINES = 80;
export const OWN_RECENT = 30;
/**
 * Сообщение старше этого — «[давно]»: фон, не повод для слов (баг 30.11.2026: просьба 38-часовой давности).
 * 45 минут, а не 3 часа (охота 22.12.2026): шутка на разговор двухчасовой давности приходила невпопад.
 */
export const LIFE_STALE_MS = 45 * 60_000;
/** Кто писал «только что»: обратиться по имени можно только к ним. */
export const LIFE_FRESH_MS = 30 * 60_000;

export interface OwnPost { text: string; kind: string; at: Date; messageId: number | null; reactions: string[] }

export interface LifeFeed {
  /** Всё, что модель увидит (и что разрешено цифрами). */
  text: string;
  own: OwnPost[];
  /** Для поиска воспоминаний по смыслу — последние сообщения группы. */
  recentTalk: string;
  /** Последнее сообщение людей: для «не посреди беседы». */
  humanBurst: number;
  lastLines: string[];
  /** lastLines — последние 5 сообщений ЛЮДЕЙ (её строки спором не считаются, ревью 29.11.2026). */
  /** Сообщения людей в ленте — только на них можно ставить реакцию. */
  messageIds: number[];
  /** Тексты сообщений ЛЮДЕЙ группы (не её): их нельзя пересказывать (publishGuards.copiesOthers). */
  othersTexts: string[];
  /** Имена сотрудников, писавших в последние LIFE_FRESH_MS. */
  freshAuthorNames: string[];
}

async function namesOf(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const agents = await prisma.agent.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
  return new Map(agents.map((a) => [a.id, a.fullName.split(/\s+/u)[0] ?? a.fullName]));
}

async function groupLines(chatId: string, now: Date): Promise<{ lines: string[]; burst: number; messageIds: number[]; humanLines: string[]; othersTexts: string[]; freshAuthorNames: string[] }> {
  const rows = await prisma.assistantTelegramContext.findMany({
    where: { groupChatId: chatId, expiresAt: { gt: now }, occurredAt: { gte: new Date(now.getTime() - GROUP_WINDOW_MS) } },
    orderBy: [{ occurredAt: "desc" }, { messageId: "desc" }],
    take: GROUP_LINES,
    select: { messageId: true, text: true, transcript: true, attachmentKind: true, authorAgentId: true, authorTelegramId: true, occurredAt: true },
  });
  const names = await namesOf([...new Set(rows.flatMap((r) => (r.authorAgentId ? [r.authorAgentId] : [])))]);
  // Её собственные строки (ревью 29.11.2026): подписаны «Шабнам (ты)», не цели реакции и не «люди заняты разговором».
  const botId = assistantBotTelegramId();
  const isHers = (r: { authorTelegramId: string | null }) => Boolean(botId && r.authorTelegramId === botId);
  const burst = rows.filter((r) => !isHers(r) && now.getTime() - r.occurredAt.getTime() < 10 * 60_000).length;
  const lines = rows.reverse().map((r) => {
    const who = isHers(r) ? "Шабнам (ты)" : (r.authorAgentId && names.get(r.authorAgentId)) || `Участник ${String(r.authorTelegramId ?? "?").slice(-3)}`;
    const kind = r.attachmentKind ? `[${r.attachmentKind}] ` : "";
    // Маска — на текст КАЖДОГО сообщения отдельно: на собранной ленте «#5201 2026-11-28 20:47 …» номера
    // сообщений, даты и цифры соседних строк детектор склеил бы в «телефон» (и пропала бы давность просьбы).
    // Маска ДО обрезки: иначе номер на краю обрезался бы раньше, чем его узнали.
    const body = hidePhonesCompletely((r.transcript || r.text || "").replace(/\s+/gu, " ")).slice(0, 300);
    // #номер — чтобы она могла поставить реакцию именно на это сообщение (в проверку цифр номера не входят).
    const stale = now.getTime() - r.occurredAt.getTime() > LIFE_STALE_MS ? "[давно] " : "";
    return `#${r.messageId} ${dushanbeDateTimeString(r.occurredAt)} ${stale}${who}: ${kind}${body}`;
  });
  const humanLines = rows.flatMap((r, i) => (isHers(r) ? [] : [lines[i]!]));
  const human = rows.filter((r) => !isHers(r));
  const othersTexts = human.map((r) => (r.transcript || r.text || "").replace(/\s+/gu, " ").slice(0, 600)).filter(Boolean);
  const freshAuthorNames = [...new Set(human
    .filter((r) => now.getTime() - r.occurredAt.getTime() <= LIFE_FRESH_MS && r.authorAgentId)
    .map((r) => names.get(r.authorAgentId!)).filter((n): n is string => Boolean(n)))];
  return { lines, burst, messageIds: human.map((r) => r.messageId), humanLines, othersTexts, freshAuthorNames };
}

async function ownPosts(chatId: string): Promise<OwnPost[]> {
  const posts = await prisma.shabnamGroupPost.findMany({
    where: { chatId }, orderBy: { createdAt: "desc" }, take: OWN_RECENT,
    select: { text: true, kind: true, createdAt: true, messageId: true },
  });
  const ids = posts.flatMap((p) => (p.messageId ? [p.messageId] : []));
  const reactions = ids.length
    ? await prisma.assistantGroupReaction.findMany({ where: { chatId, messageId: { in: ids } }, select: { messageId: true, emojis: true } })
    : [];
  return posts.map((p) => ({
    text: p.text.replace(/<[^>]+>/gu, ""), kind: p.kind, at: p.createdAt, messageId: p.messageId,
    reactions: reactions.filter((r) => r.messageId === p.messageId).flatMap((r) => r.emojis),
  }));
}

function recapLines(label: string, n: DailyRecapNumbers): string[] {
  const out = [`${label} (${n.day}): новых клиентов ${n.newClients}, показов ${n.showingsDone}, звонков ${n.calls}`];
  if (n.dealsClosed.length) out.push(`${label}: сделки — ${n.dealsClosed.map((d) => `${d.property} (${d.agent})`).join("; ")}`);
  if (n.staleProperties) out.push(`${label}: объектов без показов 14+ дней — ${n.staleProperties}`);
  return out;
}

async function videoLines(): Promise<string[]> {
  const last = await prisma.videoStatsDaily.findFirst({ orderBy: { day: "desc" }, select: { day: true } });
  if (!last) return [];
  const top = await prisma.videoStatsDaily.findMany({
    where: { day: last.day, views: { not: null } }, orderBy: { views: "desc" }, take: 3,
    select: { title: true, channel: true, views: true, shortId: true },
  });
  return top.map((v) => `Ролик${v.shortId ? ` ОБ-${v.shortId}` : ""} «${hidePhonesCompletely(v.title).slice(0, 60)}» (${v.channel}): всего просмотров ${v.views} на ${last.day}`);
}

/**
 * СВОДКА СВЯЗЕЙ (владелец 29.11): у агента A свежий объект, у агента B клиент под него. Подбор — существующая
 * дверь findMatchingClients (routes/matching.ts), второго подбора нет. Только предложение поговорить.
 */
async function matchmakerLines(now: Date): Promise<string[]> {
  if (!(await automationSwitchOn("shabnamLifeMatchmakerEnabled"))) return [];
  const fresh = await prisma.property.findMany({
    where: { deletedAt: null, status: "AVAILABLE", assignedAgentId: { not: null }, createdAt: { gte: new Date(now.getTime() - 72 * 3_600_000) } },
    orderBy: { createdAt: "desc" }, take: 5,
    select: { id: true, shortId: true, title: true, assignedAgentId: true, assignedAgent: { select: { fullName: true } } },
  });
  const out: string[] = [];
  for (const p of fresh) {
    const matches = await findMatchingClients(p.id, 5).catch(() => null);
    const other = matches?.items.find((c) => c.assignedAgentId && c.assignedAgentId !== p.assignedAgentId);
    if (!other) continue;
    const owner = p.assignedAgent?.fullName.split(/\s+/u)[0] ?? "агент";
    const name = hidePhonesCompletely(other.fullName);
    out.push(`Связь: клиент ${other.assignedAgentName?.split(/\s+/u)[0] ?? "коллеги"} ${name} (ПК-${other.shortId}) подходит под новый ОБ-${p.shortId} «${hidePhonesCompletely(p.title).slice(0, 50)}» агента ${owner}`);
  }
  return out;
}

export async function buildLifeFeed(chatId: string, now = new Date()): Promise<LifeFeed> {
  const [group, own] = await Promise.all([groupLines(chatId, now), ownPosts(chatId)]);
  const section = async (name: string, fn: () => Promise<string[]>): Promise<string[]> => {
    try {
      const lines = await fn();
      return lines.length ? [`## ${name}`, ...lines] : [];
    } catch (err) {
      return [`## ${name}`, `(не удалось собрать: ${describeError(err).slice(0, 80)})`];
    }
  };
  const crm = await section("CRM сегодня и вчера", async () => [
    ...recapLines("Сегодня", await collectDailyRecap(now)),
    ...recapLines("Вчера", await collectDailyRecap(new Date(now.getTime() - 86_400_000))),
  ]);
  const videos = await section("Ролики", videoLines);
  const links = await section("Кому стоит поговорить", () => matchmakerLines(now));
  const ownLines = own.map((p) => `${dushanbeDateTimeString(p.at)} [${p.kind}] ${hidePhonesCompletely(p.text.replace(/\s+/gu, " ")).slice(0, 200)}${p.reactions.length ? ` (реакции: ${p.reactions.join(" ")})` : ""}`);
  // Свободный текст (сообщения, свои посты, имена, названия) закрыт по месту выше; цифры, собранные
  // кодом (номера сообщений, даты, счётчики), номером не являются и общей маской не проходят.
  const text = [
    `Сейчас: ${dushanbeDateTimeString(now)} (Душанбе)`,
    "## Группа за двое суток (старые сверху; «[давно]» — не свежее, это фон, не повод; просьбы в ленте уже обработаны живой беседой)", ...(group.lines.length ? group.lines : ["(тихо, никто не писал)"]),
    ...crm, ...videos, ...links,
    "## Твои последние сообщения сама (новые сверху)", ...(ownLines.length ? ownLines : ["(ты ещё ничего не писала сама)"]),
  ].join("\n");
  return { text, own, recentTalk: group.lines.slice(-8).join("\n"), humanBurst: group.burst, lastLines: group.humanLines.slice(-5), messageIds: group.messageIds, othersTexts: group.othersTexts, freshAuthorNames: group.freshAuthorNames };
}
