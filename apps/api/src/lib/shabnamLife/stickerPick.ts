import { prisma } from "../../db.js";
import { BW, EW } from "../../ai/wordBoundary.js";
import { seriousTopicText } from "../../ai/seriousTopics.js";
import { automationSwitchOn } from "../automationSwitches.js";

/**
 * ВЫБОР СТИКЕРА ШАБНАМ ПО СМЫСЛУ (30.11.2026, свои наборы Royal Home: rh_static1, rh_static2, rh_anim).
 *
 * Модель «жизни» говорит, что хочет стикер (form=sticker) и по какому поводу; какой именно — решает код, по смыслу
 * из ShabnamStickerMeaning (теги RU/TJ, тон, редкость, аудитория):
 *  - теги: слова повода (настроение, тема, текст, эмодзи) против тегов стикера, по основе слова (первые 5 букв);
 *  - тон совпал — плюс; редкие стикеры выпадают реже (вес по rarity 1..5);
 *  - не повторять: ни тот же файл, ни ту же подпись из последних 20 в этом чате;
 *  - аудитория `team` — только в группе команды, клиентам никогда;
 *  - серьёзное (деньги, штрафы, увольнение, долги, спор) — стикера нет вообще.
 * Отправка — не здесь: стикер уходит только через дверь (shabnamRoles/groupDoor.ts → postToTeamGroup).
 */

export const STICKER_RECENT_WINDOW = 20;
/** Ниже этого счёта по смыслу ничего не подходит: лучше текст или старый выбор по эмодзи, чем «чтобы было». */
export const STICKER_MIN_SCORE = 2;

export type StickerAudience = "team" | "client";

export interface StickerCandidate {
  fileId: string;
  caption: string;
  emoji: string[];
  tagsRu: string[];
  tagsTj: string[];
  tone: string;
  rarity: number;
  audience: string;
}

export interface PickStickerInput {
  /** Слова повода, если есть готовые. */
  tags?: string[];
  /** Свободный текст повода (настроение, тема, её реплика). Тоже разбирается на слова. */
  text?: string;
  /** Эмодзи, которое назвала модель (sticker_emoji). */
  emoji?: string;
  /** work | warm | joke | celebrate | sarcasm | neutral; нет — угадывается из текста. */
  tone?: string;
  /** Куда уйдёт: группа команды или клиентский чат. Командные стикеры клиентам не идут. */
  audience: StickerAudience;
  /** Последние отправленные в этом чате (новые первыми не обязательно): файл и подпись. */
  recentUsed: Array<{ fileId: string; caption?: string }>;
  /** Что сейчас обсуждают (последние строки чата): серьёзная тема гасит стикер. */
  contextText?: string;
  rand?: () => number;
}

const RARITY_WEIGHT: Record<number, number> = { 1: 1, 2: 0.8, 3: 0.55, 4: 0.3, 5: 0.15 };

/**
 * Серьёзные темы: деньги, штрафы, увольнение, долги, жалобы (русский и таджикский). Стикер здесь выглядит
 * насмешкой, поэтому его нет совсем. Границы слов — BW/EW: `\b` по кириллице молчит.
 */
const SERIOUS_RE = new RegExp(
  `${BW}(?:штраф|пен[яие]|уволь|увольн|уволен|сокращ|зарплат|оклад|аванс|премии|премию|удержан|вычет|долг|задолженн|недостач|компенсац|выговор|жалоб|суд|полици|прокурор|похорон|умер|болезн|больниц|авари|развод|деньг|оплат|комисси|расчёт|расчет|взятк|мошенн|ҷарима|ҷарим|ихтисор|маош|қарз|шикоят|мурд|бемор|пул|пардохт)\\p{L}*${EW}`,
  "iu",
);

export function isSeriousForSticker(text: string): boolean {
  // Спор, ссора, премия, бонус, «денег нет», «уволили» — общий список ai/seriousTopics.ts (тот же у liveTopicBlocked).
  return SERIOUS_RE.test(text) || seriousTopicText(text);
}

const CELEBRATE_RE = new RegExp(`${BW}(?:поздрав|ура|молодц|сделк|закрыл|табрик|офарин|муборак)\\p{L}*${EW}`, "iu");
const JOKE_RE = new RegExp(`${BW}(?:шут|хах|ахах|смешн|ржач|прикол|мем|хандаовар|масхар)\\p{L}*${EW}|[😂🤣😆]`, "iu");
const WARM_RE = new RegExp(`${BW}(?:спасиб|класс|умниц|держимся|поддерж|молодц|ташаккур|раҳмат|хуб)\\p{L}*${EW}|[🙏❤💛]`, "iu");

export function guessStickerTone(text: string): string | null {
  if (JOKE_RE.test(text)) return "joke";
  if (CELEBRATE_RE.test(text)) return "celebrate";
  if (WARM_RE.test(text)) return "warm";
  return null;
}

function wordsOf(text: string): string[] {
  return (text.match(/\p{L}{3,}/gu) ?? []).map((w) => w.toLowerCase().replace(/ё/gu, "е"));
}

/**
 * Слова совпали по основе: общее начало не короче max(4, длина короткого - 1) (но не длиннее самого слова).
 * «шутки»/«шутка», «сделка»/«сделку» совпадают, «сделка»/«сделали» нет, «кот» только точно.
 */
export function sameStem(a: string, b: string): boolean {
  const min = Math.min(a.length, b.length);
  let common = 0;
  while (common < min && a[common] === b[common]) common++;
  return common >= Math.min(min, Math.max(4, min - 1));
}

function cleanTag(tag: string): string {
  // «нақша (?)»: пометка непроверенного таджикского — не часть слова.
  return tag.replace(/\(\?\)/gu, "").trim();
}

/** Сколько смысла в совпадении повода и стикера. 0 — ничего общего. */
export function stickerScore(c: StickerCandidate, input: PickStickerInput): number {
  const want = [...new Set([...(input.tags ?? []).flatMap(wordsOf), ...wordsOf(input.text ?? "")])];
  let score = 0;
  const seenTag = new Set<string>();
  for (const tag of [...c.tagsRu, ...c.tagsTj]) {
    for (const w of wordsOf(cleanTag(tag))) {
      if (!seenTag.has(w) && want.some((x) => sameStem(x, w))) {
        seenTag.add(w);
        score += 2;
      }
    }
  }
  if (input.emoji && c.emoji.some((e) => input.emoji!.includes(e))) score += 1.5;
  const tone = input.tone ?? guessStickerTone([...(input.tags ?? []), input.text ?? ""].join(" ")) ?? null;
  // Тон добавляет вес только к уже подходящему по смыслу: один тон без слов — не повод.
  if (tone && score > 0 && c.tone === tone) score += 2;
  return score;
}

/**
 * Выбрать стикер по смыслу или null (ничего не подошло, тема серьёзная, набор пуст). rand — для тестов.
 * Не лезет в базу: кандидатов и «последние использованные» отдаёт вызывающий.
 */
export function pickStickerForMood<C extends StickerCandidate>(candidates: C[], input: PickStickerInput): C | null {
  const rand = input.rand ?? Math.random;
  if (isSeriousForSticker([input.contextText ?? "", input.text ?? "", ...(input.tags ?? [])].join(" "))) return null;
  const recent = input.recentUsed.slice(0, STICKER_RECENT_WINDOW);
  const usedFiles = new Set(recent.map((r) => r.fileId));
  const usedCaptions = new Set(recent.map((r) => (r.caption ?? "").trim().toLowerCase()).filter(Boolean));
  const scored = candidates
    .filter((c) => c.fileId)
    // Командные шутки — только своим: клиентам и чужим чатам не уходят.
    .filter((c) => c.audience !== "team" || input.audience === "team")
    .filter((c) => !usedFiles.has(c.fileId) && !(c.caption && usedCaptions.has(c.caption.trim().toLowerCase())))
    .map((c) => ({ c, score: stickerScore(c, input) }))
    .filter((x) => x.score >= STICKER_MIN_SCORE);
  if (!scored.length) return null;
  const top = Math.max(...scored.map((x) => x.score));
  // Из достаточно подходящих — случайный, редкие реже: одно и то же «лучшее» надоедает.
  const pool = scored.filter((x) => x.score >= top * 0.6).map((x) => ({ ...x, weight: x.score * (RARITY_WEIGHT[x.c.rarity] ?? 0.55) }));
  const total = pool.reduce((s, x) => s + x.weight, 0);
  let r = rand() * total;
  for (const x of pool) {
    r -= x.weight;
    if (r <= 0) return x.c;
  }
  return pool[pool.length - 1]!.c;
}

/**
 * ПО ПРЯМОЙ ПРОСЬБЕ, КОГДА ПО СМЫСЛУ НИЧЕГО НЕ ПОДОШЛО (владелец 06.12.2026: «Стикер отправь», а она ответила, что
 * стикеров нет, хотя своих загружено сотни): любой подходящий свой. Аудитория соблюдается всегда. Сначала не из
 * недавних; все недавние — тот, что слали раньше всех. Саркастические наугад не берём. Серьёзную тему здесь не гасим:
 * человек сам просит.
 */
export function pickAnyStickerFrom<C extends StickerCandidate>(candidates: C[], input: Pick<PickStickerInput, "audience" | "recentUsed" | "rand">): C | null {
  const rand = input.rand ?? Math.random;
  const allowed = candidates.filter((c) => c.fileId && (c.audience !== "team" || input.audience === "team"));
  const plain = allowed.filter((c) => c.tone !== "sarcasm");
  const pool = plain.length ? plain : allowed;
  if (!pool.length) return null;
  // recentUsed — новые первыми: чем дальше в списке, тем давнее.
  const recent = input.recentUsed.slice(0, STICKER_RECENT_WINDOW);
  const age = (c: C) => {
    const at = recent.findIndex((r) => r.fileId === c.fileId || (Boolean(c.caption) && r.caption?.trim().toLowerCase() === c.caption.trim().toLowerCase()));
    return at < 0 ? Number.POSITIVE_INFINITY : at;
  };
  const oldest = pool.reduce((best, c) => Math.max(best, age(c)), 0);
  const from = pool.filter((c) => age(c) === oldest);
  return from[Math.floor(rand() * from.length)] ?? from[0]!;
}

/** Кандидаты из базы: только стикеры, которые сейчас есть в её выборе (набор не убран из Настроек). */
export async function loadStickerCandidates(): Promise<StickerCandidate[]> {
  const rows = await prisma.shabnamStickerMeaning.findMany({
    where: { fileId: { not: "" } },
    take: 600,
    select: { fileId: true, caption: true, emoji: true, tagsRu: true, tagsTj: true, tone: true, rarity: true, audience: true },
  });
  if (!rows.length) return [];
  const alive = new Set(
    (await prisma.shabnamSticker.findMany({ where: { fileId: { in: rows.map((r) => r.fileId) } }, select: { fileId: true } })).map((s) => s.fileId),
  );
  return rows.filter((r) => alive.has(r.fileId));
}

/** Есть ли свои (фирменные) стикеры со смыслом: тогда прежний выбор по эмодзи работает только при точном совпадении. */
export async function hasOwnStickers(): Promise<boolean> {
  return (await prisma.shabnamStickerMeaning.count({ where: { fileId: { not: "" } } })) > 0;
}

export async function recentStickerUse(chatId: string): Promise<Array<{ fileId: string; caption: string }>> {
  return prisma.shabnamStickerUse.findMany({ where: { chatId }, orderBy: { createdAt: "desc" }, take: STICKER_RECENT_WINDOW, select: { fileId: true, caption: true } });
}

export async function recordStickerUse(chatId: string, fileId: string): Promise<void> {
  const meaning = await prisma.shabnamStickerMeaning.findFirst({ where: { fileId }, select: { caption: true } });
  await prisma.shabnamStickerUse.create({ data: { chatId, fileId, caption: meaning?.caption ?? "" } });
  await prisma.shabnamSticker.update({ where: { fileId }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
}

export interface OwnStickerPick {
  fileId: string;
  caption: string;
}

/**
 * Со стороны «жизни»: свой стикер по смыслу или null (рубильник выключен, наборов нет, ничего не подошло, тема
 * серьёзная). null — вызывающий берёт прежний выбор по эмодзи.
 */
export async function pickOwnSticker(chatId: string, input: Omit<PickStickerInput, "recentUsed" | "audience"> & { audience?: StickerAudience }): Promise<OwnStickerPick | null> {
  if (!(await automationSwitchOn("shabnamOwnStickersEnabled"))) return null;
  const candidates = await loadStickerCandidates();
  if (!candidates.length) return null;
  const pick = pickStickerForMood(candidates, { ...input, audience: input.audience ?? "team", recentUsed: await recentStickerUse(chatId) });
  return pick ? { fileId: pick.fileId, caption: pick.caption } : null;
}

/** Любой свой стикер для прямой просьбы; null — рубильник своих выключен, наборов нет или для этой аудитории ни одного. */
export async function pickAnyOwnSticker(chatId: string, audience: StickerAudience, rand?: () => number): Promise<OwnStickerPick | null> {
  if (!(await automationSwitchOn("shabnamOwnStickersEnabled"))) return null;
  const candidates = await loadStickerCandidates();
  if (!candidates.length) return null;
  const pick = pickAnyStickerFrom(candidates, { audience, recentUsed: await recentStickerUse(chatId), rand });
  return pick ? { fileId: pick.fileId, caption: pick.caption } : null;
}
