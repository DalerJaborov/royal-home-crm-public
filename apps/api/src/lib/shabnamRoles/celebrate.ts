import { formatPropertyCode } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { dushanbeDateString, dushanbeWallClock } from "../dushanbeTime.js";
import { askBirthdayCheck, dateChangedToday } from "./birthdayCheck.js";
import { pickVariant, renderCard } from "./card.js";
import { groupPostExists, postToTeamGroup, recentGroupTexts, remindTeamGroupMissing, resolveTeamGroupChatId, VOICE_MAX_CHARS } from "./groupDoor.js";
import { plainHumanText } from "./plainText.js";
import { randomCelebrationSticker } from "./stickers.js";

/**
 * ПОЗДРАВЛЕНИЯ КОМАНДЫ (28.11.2026, бриф A2 п.7). Закрытая сделка, первая сделка новичка, день рождения — в группу
 * команды, с отметкой человека, каждый раз новыми словами, с картинкой и стикером (если директор их научил).
 * Без сумм: деньги сделки в группу не идут. Один повод — одно сообщение (журнал ShabnamGroupPost).
 *
 * Слова: зачин × суть × концовка, около двухсот сочетаний; берём то, которого нет среди последних 30 текстов
 * этого вида. Тексты — живые, без тире и шаблонного «Поздравляем с успехом!!!».
 */

const DEAL_OPEN = ["Команда, хорошая новость.", "Ура, у нас сделка.", "Есть продажа.", "Вот это я люблю слышать.", "Новость дня."];
const DEAL_BODY = [
  "{who} закрыл(а) сделку по {obj}.",
  "{obj} продан, и это заслуга {who}.",
  "{who} довёл(а) {obj} до сделки.",
  "{who} только что оформил(а) {obj}.",
  "По {obj} сделка закрыта, спасибо {who}.",
  "{obj} нашёл нового хозяина благодаря {who}.",
];
const DEAL_CLOSE = ["Так держать.", "Молодец, очень круто.", "Гордимся.", "Следующая уже на подходе, я чувствую.", "Сегодня можно немного выдохнуть."];
const FIRST_OPEN = ["Особенный день.", "Запомните эту дату.", "Первая, но точно не последняя."];
const FIRST_BODY = [
  "У {who} первая сделка в Royal Home: {obj}.",
  "{who} закрыл(а) свою первую сделку, {obj}.",
  "Первая продажа {who}: {obj}.",
];
const BDAY_OPEN = ["Сегодня день рождения у {who}.", "{who}, с днём рождения.", "Команда, у {who} сегодня праздник."];
const BDAY_BODY = [
  "Пусть клиенты будут добрыми, а сделки быстрыми.",
  "Желаю здоровья, сил и много радостных показов.",
  "Пусть этот год будет лучшим и в работе, и дома.",
  "Счастья, тепла и чтобы каждый звонок заканчивался показом.",
];
const BDAY_CLOSE = ["Я бы спела, но лучше напишу: поздравляю.", "Обнимаю.", "Ждём торт, конечно.", "С праздником."];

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
  const seen = new Set(recent);
  for (const c of combos) {
    const text = plainHumanText(fill(c));
    if (!seen.has(text)) return text;
  }
  return plainHumanText(fill(combos[0]!));
}

const LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** Как часто поздравление ещё и голосом: иногда, не каждый раз (бриф E п.8). */
export const VOICE_SHARE = 0.35;

/** Текст для голоса: без разметки, короткий; длинный — без голоса. */
export function voiceLine(html: string): string | null {
  const plain = html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  return plain.length > 0 && plain.length <= VOICE_MAX_CHARS ? plain : null;
}

export async function runCelebrations(now = new Date(), rand: () => number = Math.random): Promise<number> {
  if (!(await automationSwitchOn("shabnamCelebrateEnabled"))) return 0;
  const voiceOn = await automationSwitchOn("shabnamGroupVoiceEnabled");
  const voice = (html: string) => (voiceOn && rand() < VOICE_SHARE ? voiceLine(html) : null);
  let sent = 0;
  const sticker = () => randomCelebrationSticker(rand);
  // Группа команды не задана — никуда не шлём, директору одно напоминание, как её задать.
  const groupKnown = Boolean(await resolveTeamGroupChatId());
  let wanted = false;

  const deals = await prisma.deal.findMany({
    where: { stage: "COMPLETED", closedAt: { gte: new Date(now.getTime() - LOOKBACK_MS) } },
    select: { id: true, agentId: true, property: { select: { shortId: true } }, agent: { select: { fullName: true, telegramUserId: true } } },
    orderBy: { closedAt: "asc" },
    take: 20,
  });
  for (const d of deals) {
    wanted = true;
    if (!groupKnown || (await groupPostExists(`deal:${d.id}`))) continue;
    const total = await prisma.deal.count({ where: { agentId: d.agentId, stage: "COMPLETED" } });
    const first = total === 1;
    const kind = first ? "first_deal" : "deal";
    const vars = { who: mention(d.agent.fullName, d.agent.telegramUserId), obj: formatPropertyCode(d.property.shortId) };
    const html = freshText(first ? [FIRST_OPEN, FIRST_BODY, DEAL_CLOSE] : [DEAL_OPEN, DEAL_BODY, DEAL_CLOSE], vars, await recentGroupTexts(kind), rand);
    const image = await renderCard({
      kicker: first ? "Первая сделка" : "Сделка",
      title: `${d.agent.fullName}: ${formatPropertyCode(d.property.shortId)}`,
      lines: [first ? "Первая сделка в Royal Home." : "Поздравляем всей командой."],
      source: `CRM Royal Home, сделка от ${dushanbeDateString(now)}`,
      variant: pickVariant(`deal:${d.id}`),
      at: now,
    }).catch(() => null);
    if ((await postToTeamGroup({ kind, dedupKey: `deal:${d.id}`, html, image, stickerFileId: await sticker(), voiceText: voice(html), voiceTone: "celebrate" }, now)) === "sent") sent++;
  }

  // Дни рождения — с 9 утра по Душанбе, один раз в год на человека.
  const wall = dushanbeWallClock(now);
  if (wall.getUTCHours() >= 9) {
    const month = wall.getUTCMonth() + 1;
    const day = wall.getUTCDate();
    const people = await prisma.$queryRaw<Array<{ id: string; fullName: string; telegramUserId: string | null; birthDateChangedAt: Date | null }>>`
      SELECT "id", "fullName", "telegramUserId", "birthDateChangedAt" FROM "Agent"
      WHERE "isActive" = true AND "birthDate" IS NOT NULL
        AND EXTRACT(MONTH FROM "birthDate") = ${month} AND EXTRACT(DAY FROM "birthDate") = ${day}
      LIMIT 50`;
    for (const p of people) {
      wanted = true;
      if (!groupKnown || (await groupPostExists(`bday:${p.id}:${wall.getUTCFullYear()}`))) continue;
      // Дату вписали сегодня — сначала спросить самого человека, а не поздравлять при всех.
      if (dateChangedToday(p.birthDateChangedAt, now)) { await askBirthdayCheck(p.id, wall.getUTCFullYear()); continue; }
      const html = freshText([BDAY_OPEN, BDAY_BODY, BDAY_CLOSE], { who: mention(p.fullName, p.telegramUserId) }, await recentGroupTexts("birthday"), rand);
      const image = await renderCard({
        kicker: "День рождения",
        title: `${p.fullName}, с днём рождения`,
        lines: ["Вся команда Royal Home поздравляет."],
        source: "CRM Royal Home",
        variant: pickVariant(`bday:${p.id}:${wall.getUTCFullYear()}`),
        at: now,
      }).catch(() => null);
      if ((await postToTeamGroup({ kind: "birthday", dedupKey: `bday:${p.id}:${wall.getUTCFullYear()}`, html, image, stickerFileId: await sticker(), voiceText: voice(html), voiceTone: "celebrate" }, now)) === "sent") sent++;
    }
  }
  if (wanted && !groupKnown) await remindTeamGroupMissing();
  return sent;
}
