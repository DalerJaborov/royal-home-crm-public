/**
 * ТРЕНИРОВКА: Шабнам играет учебного клиента (режим «Стажёр», 29.11.2026).
 *
 * Всё живёт в своей таблице TraineeSession: ни карточек клиентов, ни лидов, ни каналов. Учебный
 * клиент существует только в личке сотрудника с ботом, поэтому он физически не может написать
 * или позвонить реальному человеку. Канал (Telegram) здесь не виден: функции возвращают тексты,
 * а отправляет их telegram/traineeTraining.ts.
 *
 * Конец тренировки: «стоп» (код, до модели), исход от модели (показ назначен / клиент ушёл),
 * 40 ходов агента или 2 часа тишины. После конца — балл и разбор (lib/trainee/scoring.ts).
 */
import { prisma } from "../../db.js";
import { dushanbeDateString, dushanbeMonthRange } from "../dushanbeTime.js";
import { callAiText } from "../../ai/client.js";
import { claimAgentAiAction } from "../agentAiActionCap.js";
import { loadPersonas, loadTraineeSettings } from "./config.js";
import { anchorBudget } from "./marketAnchor.js";
import type { TraineePersona } from "./personas.js";
import { buildClientSystemPrompt, buildClientUserPrompt, clientTurnSchema, sanitizeClientReply, type ClientTurn } from "./clientRolePrompt.js";
import { formatReview, scoreTraining, type TranscriptLine } from "./scoring.js";

export const MAX_AGENT_TURNS = 40;
export const IDLE_EXPIRE_MS = 2 * 60 * 60 * 1000;
export const DAILY_TURN_LIMIT = 300;

// Без \b: в JS он не видит границ русских слов (ai/wordBoundary.ts).
const START_RE = /^(?:тренировка|тренировку|тренинг|трениро\p{L}*|машқ|машк|омӯзиш)(?![\p{L}])/iu;
const STOP_RE = /^(?:стоп|stop|хватит|бас|закончить|закончим|завершить|тамом)(?![\p{L}])/iu;

export function isTrainingStart(text: string): boolean {
  return START_RE.test(text.trim());
}

export function isTrainingStop(text: string): boolean {
  return STOP_RE.test(text.trim());
}

export interface StartOptions {
  lang?: TraineePersona["lang"];
  kind?: TraineePersona["kind"];
  difficulty?: TraineePersona["difficulty"];
  voice: boolean;
}

/** «тренировка таджик сложный голос» → фильтры. Нераспознанное игнорируется. */
export function parseStartOptions(text: string): StartOptions {
  const t = text.toLowerCase();
  const has = (re: RegExp) => re.test(t);
  return {
    lang: has(/таджик|тоҷик|точик|тоджик/u) ? "tj" : has(/русск|рус(?![\p{L}])/u) ? "ru" : has(/смеш|аралаш/u) ? "mixed" : undefined,
    kind: has(/продав|фурӯш|фуруш/u) ? "SELLER" : has(/покупат|харид/u) ? "BUYER" : undefined,
    difficulty: has(/сложн|трудн|душвор/u) ? "hard" : has(/лёгк|легк|просто|осон/u) ? "easy" : undefined,
    voice: has(/голос|овоз|войс/u),
  };
}

/** Личность: под фильтры, не из последних трёх у этого сотрудника. Фильтр пуст — без него. */
export function pickPersona(all: readonly TraineePersona[], opts: StartOptions, recent: readonly string[], rnd = Math.random): TraineePersona {
  const fit = all.filter((p) => (!opts.lang || p.lang === opts.lang) && (!opts.kind || p.kind === opts.kind) && (!opts.difficulty || p.difficulty === opts.difficulty));
  const pool = fit.length ? fit : all;
  const fresh = pool.filter((p) => !recent.includes(p.id));
  const from = fresh.length ? fresh : pool;
  return from[Math.floor(rnd() * from.length)];
}

export interface PersonaSnapshot extends TraineePersona {
  budgetTjs: number | null;
}

function typeWord(p: TraineePersona): string {
  return p.propertyType === "APARTMENT" ? "квартира" : p.propertyType === "HOUSE" ? "дом" : p.propertyType === "LAND" ? "участок" : "коммерческое помещение";
}

/** Карточка учебной заявки: как настоящая, без бюджета (его агент выясняет сам). */
export function leadCard(p: PersonaSnapshot, voice: boolean): string {
  const what = `${p.kind === "SELLER" ? "Продаёт" : "Ищет"}: ${typeWord(p)}${p.rooms ? `, ${p.rooms} комн.` : ""}${p.districtHint ? `, ${p.districtHint}` : ""}`;
  return [
    "Учебная заявка. Это тренировка, клиент ненастоящий, в CRM ничего не попадёт.",
    `Клиент: ${p.name}`,
    what,
    `Язык: ${p.lang === "tj" ? "таджикский" : p.lang === "mixed" ? "смешанный" : "русский"}`,
    voice ? "Клиент отвечает голосовыми, вы можете писать или говорить голосом." : "Канал: переписка.",
    "Ответьте клиенту, как ответили бы живому. «стоп» закончит тренировку и даст разбор.",
  ].join("\n");
}

type SessionRow = {
  id: string;
  agentId: string;
  chatId: string;
  persona: unknown;
  channel: string;
  status: string;
  transcript: unknown;
  turns: number;
  lastTurnAt: Date;
};

function linesOf(row: { transcript: unknown }): TranscriptLine[] {
  return Array.isArray(row.transcript) ? (row.transcript as TranscriptLine[]) : [];
}

export async function activeSession(chatId: string): Promise<SessionRow | null> {
  return prisma.traineeSession.findFirst({ where: { chatId, status: "active" }, orderBy: { startedAt: "desc" } });
}

export function isStale(row: Pick<SessionRow, "lastTurnAt">, now = new Date()): boolean {
  return now.getTime() - row.lastTurnAt.getTime() > IDLE_EXPIRE_MS;
}

export type StartResult =
  | { ok: true; sessionId: string; card: string; opener: string; persona: PersonaSnapshot; voice: boolean }
  | { ok: false; text: string };

export async function startTraining(agentId: string, chatId: string, text: string): Promise<StartResult> {
  const settings = await loadTraineeSettings();
  if (!settings.enabled) return { ok: false, text: "Тренировки сейчас выключены директором." };
  const busy = await activeSession(chatId);
  if (busy && !isStale(busy)) return { ok: false, text: "Тренировка уже идёт. Продолжайте переписку или напишите «стоп»." };
  if (busy) await prisma.traineeSession.update({ where: { id: busy.id }, data: { status: "expired", outcome: "timeout", endedAt: new Date() } });
  const opts = parseStartOptions(text);
  const recent = (await prisma.traineeSession.findMany({ where: { agentId }, orderBy: { startedAt: "desc" }, take: 3, select: { personaId: true } })).map((r) => r.personaId);
  const persona = pickPersona(await loadPersonas(), opts, recent);
  const anchor = await anchorBudget(persona).catch(() => ({ budgetTjs: null }));
  const snapshot: PersonaSnapshot = { ...persona, budgetTjs: anchor.budgetTjs };
  const opener: TranscriptLine = { role: "client", text: persona.opener, at: new Date().toISOString() };
  // Уникальный частичный индекс «одна активная на чат»: второе «тренировка» в ту же секунду получает P2002.
  const row = await prisma.traineeSession
    .create({
      data: { agentId, chatId, personaId: persona.id, persona: snapshot as object, channel: opts.voice ? "voice" : "text", transcript: [opener] as object[] },
    })
    .catch((err: unknown) => {
      if ((err as { code?: string })?.code === "P2002") return null;
      throw err;
    });
  if (!row) return { ok: false, text: "Тренировка уже идёт. Продолжайте переписку или напишите «стоп»." };
  return { ok: true, sessionId: row.id, card: leadCard(snapshot, opts.voice), opener: persona.opener, persona: snapshot, voice: opts.voice };
}

export type TurnResult =
  | { kind: "reply"; text: string; persona: PersonaSnapshot; voice: boolean; sessionId: string }
  | { kind: "finished"; clientText: string | null; review: string; persona: PersonaSnapshot; voice: boolean; sessionId: string }
  | { kind: "error"; text: string };

/** Ход стажёра. Модель отвечает за клиента; исход «показ / ушёл» или 40-й ход закрывают тренировку. */
export async function trainingTurn(row: SessionRow, agentText: string, fromVoice: boolean, now = new Date()): Promise<TurnResult> {
  const settings = await loadTraineeSettings();
  if (!settings.enabled) {
    const fin = await finishTraining(row, "stopped", "stopped");
    return { ...fin, clientText: null, review: `Директор выключил тренировки, эта закончена.\n${fin.review}` };
  }
  const cap = await claimAgentAiAction(row.agentId, "trainee-turn", DAILY_TURN_LIMIT);
  if (!cap.allowed) return { kind: "error", text: "На сегодня тренировок достаточно, продолжим завтра. «стоп» даст разбор этой." };
  const persona = row.persona as PersonaSnapshot;
  const voice = row.channel === "voice";
  const lines = [...linesOf(row), { role: "agent" as const, text: agentText.slice(0, 2000), at: now.toISOString(), ...(fromVoice ? { voice: true } : {}) }];
  const turns = row.turns + 1;
  const answer = await callAiText<ClientTurn>({
    endpoint: "trainee-client",
    system: buildClientSystemPrompt(persona, persona.budgetTjs ?? null, voice),
    user: buildClientUserPrompt(lines),
    maxTokens: 300,
    schema: clientTurnSchema as unknown as Record<string, unknown>,
  });
  const reply = answer ? sanitizeClientReply(answer.reply, voice ? 220 : 400) : null;
  if (!reply) {
    await saveTurn(row, lines, turns, now);
    return { kind: "error", text: "Клиент задумался, связь подвела. Напишите ещё раз или «стоп»." };
  }
  const withClient = [...lines, { role: "client" as const, text: reply, at: new Date().toISOString(), ...(voice ? { voice: true } : {}) }];
  const outcome = answer?.outcome === "showing" || answer?.outcome === "client_left" ? answer.outcome : null;
  if (outcome || turns >= MAX_AGENT_TURNS) {
    const fin = await finishTraining({ ...row, transcript: withClient, turns }, "finished", outcome ?? "timeout");
    return { ...fin, clientText: reply };
  }
  if (!(await saveTurn(row, withClient, turns, now))) {
    return { kind: "error", text: "Два сообщения пришли одновременно, клиент ответил на первое. Напишите ещё раз." };
  }
  return { kind: "reply", text: reply, persona, voice, sessionId: row.id };
}

/**
 * Сохранить ход условно, по числу ходов, прочитанному в начале: если за время ответа модели пришёл и
 * сохранился другой ход, этот не затирает переписку. В личке ходы и так идут по очереди одного чата
 * (runInAssistantLane), это страховка на случай второго процесса.
 */
async function saveTurn(row: SessionRow, lines: TranscriptLine[], turns: number, now: Date): Promise<boolean> {
  const res = await prisma.traineeSession.updateMany({
    where: { id: row.id, status: "active", turns: row.turns },
    data: { transcript: lines as object[], turns, lastTurnAt: now },
  });
  return res.count > 0;
}

/** Закрыть, оценить, сохранить. Оценка не вышла — тренировка всё равно закрыта, без балла. */
export async function finishTraining(
  row: SessionRow,
  status: "finished" | "stopped" | "expired",
  outcome: "showing" | "client_left" | "stopped" | "timeout",
): Promise<{ kind: "finished"; review: string; persona: PersonaSnapshot; voice: boolean; sessionId: string }> {
  const persona = row.persona as PersonaSnapshot;
  const lines = linesOf(row);
  // Закрываем условно: два «стоп» подряд не оценят и не запишут тренировку дважды.
  const closed = await prisma.traineeSession.updateMany({
    where: { id: row.id, status: "active" },
    data: { status, outcome, transcript: lines as object[], turns: row.turns, endedAt: new Date() },
  });
  const base = { kind: "finished" as const, persona, voice: row.channel === "voice", sessionId: row.id };
  if (closed.count === 0) return { ...base, review: "Эта тренировка уже закончена. Новая: «тренировка»." };
  // Брошенная (2 часа тишины) в прогресс не идёт и модель на неё не тратим.
  if (status === "expired") return { ...base, review: "Тренировка закрыта после двух часов тишины." };
  const s = await scoreTraining(persona, lines).catch(() => null);
  if (!s) return { ...base, review: "Тренировка окончена. Разбор сейчас не получился, балл не поставлен. Ещё раз: «тренировка»." };
  await prisma.traineeSession.update({ where: { id: row.id }, data: { score: s.score, scoreDetails: s as unknown as object } });
  return { ...base, review: formatReview(s, outcome === "showing" || outcome === "client_left" ? outcome : null) };
}

/** Записать потраченные на голос клиента знаки (месячный пакет ElevenLabs). */
export async function addTtsChars(sessionId: string, chars: number): Promise<void> {
  if (chars > 0) await prisma.traineeSession.update({ where: { id: sessionId }, data: { ttsChars: { increment: chars } } }).catch(() => {});
}

/** Сколько знаков озвучки тренировки потратили в этом месяце (по Душанбе). */
export async function trainingTtsCharsThisMonth(now = new Date()): Promise<number> {
  const { from, to } = dushanbeMonthRange(dushanbeDateString(now).slice(0, 7));
  const agg = await prisma.traineeSession.aggregate({ where: { startedAt: { gte: from, lt: to } }, _sum: { ttsChars: true } });
  return agg._sum.ttsChars ?? 0;
}

/** Хватит ли месячного потолка на реплику длиной `chars`. */
export async function trainingVoiceAllowed(chars: number, limit: number, now = new Date()): Promise<boolean> {
  if (limit <= 0) return false;
  return (await trainingTtsCharsThisMonth(now)) + chars <= limit;
}
