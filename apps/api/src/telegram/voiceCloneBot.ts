/**
 * КЛОН ГОЛОСА В ШАБНАМ — разговор с человеком (28.11.2026). Внешние вызовы и база — lib/narrationVoiceClone.ts.
 *
 * Путь: предложение (не чаще раза в сутки, рядом с выбором голоса) или просьба «озвучь моим голосом» →
 * человек присылает 30–60 секунд (голосовое, аудио или видео) → мы готовим звук и просим подтвердить «это мой голос»
 * (ElevenLabs: только свой голос или с разрешения владельца) → создаём голос, он становится первым в списке ЕГО голосов и
 * голосом по умолчанию → «удали мой голос» стирает его у ElevenLabs и у нас. Работает только в личном чате, только за
 * рубильником `voiceCloneEnabled` (по умолчанию ВЫКЛ). Язык текстов — язык человека сейчас (telegram/chatLanguage.ts).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VOICE_CLONE_MAX_SEC, VOICE_CLONE_MIN_SEC, voiceCloneEnabled } from "@royal-home/shared";
import { prisma } from "../db.js";
import { canUseFreeNarration } from "../lib/freeNarration.js";
import { rememberNarrationChoice } from "../lib/narrationLastChoice.js";
import { loadNarrationConfiguration } from "../lib/narrationGeneration.js";
import { cloneSampleLengthOk, finishClone, getAgentClone, prepareCloneAudio, removeAgentClone, removeFile } from "../lib/narrationVoiceClone.js";
import { trackBackgroundTask } from "../lib/shutdownState.js";
import { logSystemError } from "../lib/systemError.js";
import { findAgentByTelegramChatId } from "../lib/telegramAgentLink.js";
import {
  answerCallbackQuery, downloadFile, sendMessage, sendMessageWithButtons,
  type TelegramCallbackQuery, type TelegramIncomingMessage,
} from "./api.js";
import { chatLang, type ChatLang } from "./chatLanguage.js";

/** Сколько человек может собираться с записью после «хочу своим голосом». */
const AWAITING_MS = 30 * 60_000;
const OFFER_EVERY_MS = 24 * 3_600_000;
/** Больше Bot API всё равно не отдаст (20 МБ); запас на заголовки. */
const MAX_DOWNLOAD_BYTES = 21 * 1024 * 1024;

/** Текст для прочтения: ровный, без цен и контактов (их читать вслух не нужно, а клону они ни к чему). Таджикский — проверить носителем. */
const READ_TEXT: Record<ChatLang, string> = {
  ru: "Здравствуйте! Я записываю свой голос для озвучки объявлений. Сегодня хорошая погода, и в нашем городе много красивых домов и квартир. Хороший дом — это свет, тишина и тёплые комнаты, где приятно жить всей семьёй. Я говорю ровно и не спеша, чтобы голос звучал естественно.",
  tg: "Салом! Ман овози худамро барои овоздиҳии эълонҳо сабт мекунам. Имрӯз ҳаво хуб аст ва дар шаҳри мо хонаҳои зебои бисёр ҳаст. Хонаи хуб — ин рӯшноӣ, оромӣ ва ҳуҷраҳои гарм аст, ки дар он тамоми оила бо хушӣ зиндагӣ мекунад. Ман баробар ва оҳиста гап мезанам, то овозам табиӣ садо диҳад.",
};

const copy = {
  ru: {
    offer: "Можно озвучивать вашим голосом: пришлите голосовое на 30–60 секунд, и я сделаю из него ваш голос.",
    offerButton: "🎤 Озвучивать моим голосом",
    ask: (text: string) => `Запишите голосовое на 30–60 секунд (подойдёт и видео, и аудиофайл) и пришлите сюда. Прочитайте этот текст ровно и не торопясь:\n\n«${text}»\n\nСоветы: тихая комната, телефон у лица, без музыки и шума, говорите своим обычным голосом. Не вышло с первого раза — не страшно, пришлите ещё. Отменить: «отмена».`,
    short: (sec: number) => `Услышала только ${sec} сек. Нужно хотя бы ${VOICE_CLONE_MIN_SEC}. Пришлите запись подлиннее.`,
    unreadable: "Не смогла разобрать звук. Пришлите голосовое ещё раз (до 20 МБ).",
    tooBig: "Файл слишком большой для Telegram-бота. Пришлите запись до 20 МБ, лучше одним голосовым на минуту.",
    consent: (sec: number) => `Записала ${sec} сек. Нажимая «Да», вы подтверждаете: это ваш голос или его владелец разрешил использовать. Чужие голоса и голоса известных людей клонировать нельзя. Голос хранится в нашем сервисе озвучки, удалить его можно в любой момент: «удали мой голос».`,
    yes: "✅ Да, это мой голос", no: "✖️ Отмена",
    creating: "Делаю ваш голос, это займёт минуту-две. Сообщу, когда будет готово.",
    done: "Готово. «Ваш голос» теперь первый в списке голосов и стоит по умолчанию для ваших озвучек. Послушайте первую озвучку и сравните: клон повторяет тембр, а произношение таджикских слов может отличаться от вашего. Удалить голос: «удали мой голос».",
    slots: "Свободных мест для личных голосов сейчас нет. Я сообщила руководству. Запись сохранена до завтра: нажмите «Да» позже, когда место освободится.",
    failed: "Голос сделать не получилось, сервис озвучки ответил отказом. Я сообщила руководству. Запись можно прислать позже.",
    expired: "Запись уже устарела. Запишите и пришлите её заново.",
    cancelled: "Хорошо, не делаю. Запись удалена.",
    exists: "Ваш голос уже подключён, озвучиваю им. Если хотите записать заново — сначала скажите «удали мой голос».",
    off: "Озвучка вашим голосом пока не включена.",
    noAccess: "Озвучка своего голоса вам недоступна.",
    deleted: "Ваш голос удалён и у нас, и в сервисе озвучки.",
    none: "Личного голоса у вас нет, удалять нечего.",
    deleteFailed: "Сейчас удалить голос не получилось. Он остался на месте; я сообщила руководству, повторите позже.",
    stale: "Это уже неактуально.",
  },
  tg: {
    offer: "Метавонам бо овози худи шумо овоз диҳам: як паёми овозии 30–60 сония фиристед, ман аз он овози шуморо месозам.",
    offerButton: "🎤 Бо овози ман овоз диҳед",
    ask: (text: string) => `Як паёми овозӣ ба давомнокии 30–60 сония сабт кунед (видео ва файли аудио ҳам мешавад) ва инҷо фиристед. Ин матнро баробар ва шитоб накарда бихонед:\n\n«${text}»\n\nМаслиҳат: ҷои ором, телефон назди рӯй, бе мусиқӣ ва садо; бо овози одатии худ гап занед. Агар аввал нашуд, ҳеҷ гап не: боз фиристед. Бекор кардан: «бекор».`,
    short: (sec: number) => `Ман танҳо ${sec} сония шунидам. Ақаллан ${VOICE_CLONE_MIN_SEC} сония лозим аст. Сабти дарозтар фиристед.`,
    unreadable: "Овозро фаҳмида натавонистам. Боз як паёми овозӣ фиристед (то 20 МБ).",
    tooBig: "Файл барои бот хеле калон аст. Сабтро то 20 МБ фиристед, беҳтараш як паёми овозии як дақиқагӣ.",
    consent: (sec: number) => `${sec} сония сабт шуд. Бо пахши «Ҳа» шумо тасдиқ мекунед: ин овози худи шумост ё соҳиби овоз иҷозат додааст. Овози шахси дигар ва шахсони машҳурро клон кардан мумкин нест. Овоз дар хидмати овоздиҳии мо нигоҳ дошта мешавад; онро ҳар вақт нест кардан мумкин аст: «овози маро нест кунед».`,
    yes: "✅ Ҳа, ин овози ман аст", no: "✖️ Бекор",
    creating: "Овози шуморо месозам, як-ду дақиқа мегирад. Вақте тайёр шуд, хабар медиҳам.",
    done: "Тайёр. «Овози шумо» акнун дар рӯйхати овозҳо аввал меистад ва барои овоздиҳиҳои шумо ба таври пешфарз гузошта шудааст. Аввалин овоздиҳиро гӯш кунед ва муқоиса кунед: клон тембро нусха мекунад, аммо талаффузи калимаҳои тоҷикӣ метавонад аз талаффузи шумо фарқ кунад. Нест кардан: «овози маро нест кунед».",
    slots: "Ҳоло барои овозҳои шахсӣ ҷои холӣ нест. Ба роҳбарият хабар додам. Сабт то фардо нигоҳ дошта мешавад: вақте ҷой холӣ шуд, «Ҳа»-ро боз пахш кунед.",
    failed: "Овозро сохта натавонистам, хидмати овоздиҳӣ рад кард. Ба роҳбарият хабар додам. Сабтро баъдтар фиристодан мумкин аст.",
    expired: "Сабт кӯҳна шуд. Онро аз нав сабт карда фиристед.",
    cancelled: "Хуб, намекунам. Сабт нест карда шуд.",
    exists: "Овози шумо аллакай пайваст аст, бо он овоз медиҳам. Агар хоҳед аз нав сабт кунед, аввал «овози маро нест кунед» гӯед.",
    off: "Овоздиҳӣ бо овози шумо ҳоло фаъол нест.",
    noAccess: "Овоздиҳӣ бо овози худатон барои шумо дастрас нест.",
    deleted: "Овози шумо ҳам дар назди мо, ҳам дар хидмати овоздиҳӣ нест карда шуд.",
    none: "Овози шахсии шумо нест, нест кардан лозим нест.",
    deleteFailed: "Ҳоло нест кардани овоз нашуд. Он дар ҷояш монд; ба роҳбарият хабар додам, баъдтар такрор кунед.",
    stale: "Ин дигар аҳамият надорад.",
  },
} as const;

const START_PHRASE = /^(?:(?:пожалуйста[, ]+)?(?:озвуч\p{L}*|озвуч\p{L}*\s+(?:меня|объявлени\p{L}*)|делай\p{L}*)\s+(?:мо(?:им|ё|ей)|сво(?:им|ё|ей))\s+голос\p{L}*|клон\p{L}*\s+(?:(?:мо(?:й|ей|его)|сво(?:й|его))\s+)?голос\p{L}*|(?:записать|запиши)\s+(?:мо[ёй]|сво[ёй])\s+голос|(?:сделай|создай)\s+(?:мо[ёй]|сво[ёй])\s+голос|бо\s+овози\s+(?:ман|худам)\s+овоз\s+дод\p{L}*|овози\s+(?:ман|худам)\s+(?:клон|сабт)\p{L}*)\s*[.!]?$/iu;
const DELETE_PHRASE = /^(?:(?:удали\p{L}*|сотри|стереть|убери)\s+(?:мо[ёй]|сво[ёй]|мой)\s+голос|(?:удали\p{L}*|сотри)\s+(?:мо[ёй]|мой)\s+клон|овози\s+(?:маро|худамро)\s+нест\s+кун\p{L}*)\s*[.!]?$/iu;
const CANCEL_PHRASE = /^(?:отмена|отменить|стоп|не\s+надо|бекор|бекор\s+кун\p{L}*)\s*[.!]?$/iu;

export function parseVoiceCloneCommand(text: string): "start" | "delete" | null {
  const t = text.trim();
  if (!t || t.length > 80) return null;
  if (DELETE_PHRASE.test(t)) return "delete";
  if (START_PHRASE.test(t)) return "start";
  return null;
}

type Media = { fileId: string; size?: number } | null;
function mediaOf(msg: TelegramIncomingMessage): Media {
  const pick = msg.voice ?? msg.audio ?? msg.video_note ?? msg.video;
  if (pick) return { fileId: pick.file_id, size: pick.file_size };
  const doc = msg.document;
  if (doc && /^(audio|video)\//iu.test(doc.mime_type ?? "")) return { fileId: doc.file_id, size: doc.file_size };
  return null;
}

const fresh = (row: { updatedAt: Date }) => Date.now() - row.updatedAt.getTime() < AWAITING_MS;

async function startClone(chatId: string, agentId: string, lang: ChatLang): Promise<void> {
  const c = copy[lang];
  const { config } = await loadNarrationConfiguration();
  if (!voiceCloneEnabled(config)) { await sendMessage(chatId, c.off); return; }
  if (!await canUseFreeNarration(agentId)) { await sendMessage(chatId, c.noAccess); return; }
  const row = await getAgentClone(agentId);
  if (row?.status === "READY") { await sendMessage(chatId, c.exists); return; }
  await removeFile(row?.samplePath);
  await prisma.agentVoiceClone.upsert({
    where: { agentId }, create: { agentId, status: "AWAITING_SAMPLE", lang }, update: { status: "AWAITING_SAMPLE", lang, samplePath: null, sampleSec: null, errorCode: null },
  });
  await sendMessage(chatId, c.ask(READ_TEXT[lang]));
}

async function deleteClone(chatId: string, agentId: string, lang: ChatLang): Promise<void> {
  const c = copy[lang];
  const { key } = await loadNarrationConfiguration();
  const done = await removeAgentClone(agentId, key);
  if (done === "FAILED") {
    void logSystemError("telegram", "Клон голоса: не удалось удалить голос у ElevenLabs по просьбе сотрудника, повторить позже", { dedupKey: "voice-clone-delete-failed" });
    await sendMessage(chatId, c.deleteFailed);
    return;
  }
  await sendMessage(chatId, done === "DELETED" ? c.deleted : c.none);
}

/** Звук от человека, который ждёт «пришлите голос»: скачать → подготовить → спросить согласие. */
async function receiveSample(chatId: string, agentId: string, media: NonNullable<Media>, lang: ChatLang): Promise<void> {
  const c = copy[lang];
  if (media.size && media.size > MAX_DOWNLOAD_BYTES) { await sendMessage(chatId, c.tooBig); return; }
  const buffer = await downloadFile(media.fileId, MAX_DOWNLOAD_BYTES).catch(() => null);
  if (!buffer?.length) { await sendMessage(chatId, c.unreadable); return; }
  const source = path.join(os.tmpdir(), `vclone-src-${randomUUID()}`);
  try {
    await fs.writeFile(source, buffer);
    const prepared = await prepareCloneAudio(source);
    if (!prepared) { await sendMessage(chatId, c.unreadable); return; }
    const seconds = Math.round(prepared.seconds);
    if (!cloneSampleLengthOk(prepared.seconds)) {
      await removeFile(prepared.path);
      await prisma.agentVoiceClone.updateMany({ where: { agentId }, data: { status: "AWAITING_SAMPLE" } });
      await sendMessage(chatId, c.short(seconds));
      return;
    }
    const before = await getAgentClone(agentId);
    await removeFile(before?.samplePath);
    await prisma.agentVoiceClone.updateMany({ where: { agentId }, data: { status: "PENDING_CONSENT", samplePath: prepared.path, sampleSec: Math.min(seconds, VOICE_CLONE_MAX_SEC), lang } });
    await sendMessageWithButtons(chatId, c.consent(seconds), [[{ text: c.yes, callback_data: "vcl:y" }, { text: c.no, callback_data: "vcl:n" }]]);
  } finally {
    await removeFile(source);
  }
}

/**
 * Сообщение в личном чате: просьба про свой голос, «удали мой голос» или запись, которую мы ждём. true — сообщение наше.
 * Выключенный рубильник: просьба получает честное «не включено», запись не принимается, «удали» работает всегда
 * (чужие данные не держим).
 */
export async function handleVoiceCloneMessage(msg: TelegramIncomingMessage, agent: { id: string }): Promise<boolean> {
  if (msg.chat.type !== "private") return false;
  const chatId = String(msg.chat.id);
  const text = (msg.text ?? "").trim();
  const command = text ? parseVoiceCloneCommand(text) : null;
  const row = await getAgentClone(agent.id);
  const waiting = row?.status === "AWAITING_SAMPLE" && fresh(row);
  const media = mediaOf(msg);
  if (!command && !(waiting && (media || (text && CANCEL_PHRASE.test(text))))) return false;
  const lang = await chatLang(chatId, text);
  const c = copy[lang];
  try {
    if (command === "delete") { await deleteClone(chatId, agent.id, lang); return true; }
    if (command === "start") { await startClone(chatId, agent.id, lang); return true; }
    if (text && CANCEL_PHRASE.test(text)) {
      await removeFile(row?.samplePath);
      await prisma.agentVoiceClone.deleteMany({ where: { agentId: agent.id, status: { in: ["AWAITING_SAMPLE", "PENDING_CONSENT"] } } });
      await sendMessage(chatId, c.cancelled);
      return true;
    }
    const { config } = await loadNarrationConfiguration();
    if (!voiceCloneEnabled(config)) { await sendMessage(chatId, c.off); return true; }
    await receiveSample(chatId, agent.id, media!, lang);
  } catch (err) {
    void logSystemError("telegram", `Клон голоса, приём записи: ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "voice-clone-receive" });
    await sendMessage(chatId, c.unreadable).catch(() => {});
  }
  return true;
}

/**
 * Предложение «озвучивать вашим голосом» рядом с выбором голоса. Не чаще раза в сутки на человека; не человеку, у которого
 * голос уже есть или запись в пути; только при включённом рубильнике и доступе к озвучке.
 */
export async function maybeOfferVoiceClone(chatId: string, agentId: string, lang: ChatLang): Promise<boolean> {
  try {
    const { config } = await loadNarrationConfiguration();
    if (!voiceCloneEnabled(config) || !await canUseFreeNarration(agentId)) return false;
    const clone = await getAgentClone(agentId);
    if (clone && clone.status !== "DELETED" && !(clone.status === "AWAITING_SAMPLE" && !fresh(clone))) return false;
    const now = new Date();
    const claimed = await prisma.voiceCloneOffer.updateMany({ where: { agentId, offeredAt: { lt: new Date(now.getTime() - OFFER_EVERY_MS) } }, data: { offeredAt: now } });
    if (!claimed.count) {
      // Первой записи ещё нет: create падает на гонке двух предложений — тогда второе просто не уходит.
      const created = await prisma.voiceCloneOffer.create({ data: { agentId, offeredAt: now } }).then(() => true, () => false);
      if (!created) return false;
    }
    await sendMessageWithButtons(chatId, copy[lang].offer, [[{ text: copy[lang].offerButton, callback_data: "vcl:s" }]]);
    return true;
  } catch (err) {
    void logSystemError("telegram", `Клон голоса, предложение: ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "voice-clone-offer" });
    return false;
  }
}

/** `vcl:s` — начать, `vcl:y` — «это мой голос», `vcl:n` — отмена. true — кнопка наша. */
export async function handleVoiceCloneCallback(query: TelegramCallbackQuery): Promise<boolean> {
  const action = /^vcl:([syn])$/u.exec(query.data ?? "")?.[1];
  if (!action) return false;
  const answer = (text?: string) => answerCallbackQuery(query.id, text).catch(() => {});
  const chat = query.message?.chat;
  if (chat?.type !== "private" || query.from?.id !== chat.id) { await answer(); return true; }
  const chatId = String(chat.id);
  const lang = await chatLang(chatId);
  const c = copy[lang];
  try {
    const agent = await findAgentByTelegramChatId(chatId);
    if (!agent) { await answer(c.stale); return true; }
    if (action === "s") { await answer(); await startClone(chatId, agent.id, lang); return true; }
    const row = await getAgentClone(agent.id);
    if (action === "n") {
      await answer();
      if (row && (row.status === "AWAITING_SAMPLE" || row.status === "PENDING_CONSENT")) {
        await removeFile(row.samplePath);
        await prisma.agentVoiceClone.deleteMany({ where: { agentId: agent.id, status: { in: ["AWAITING_SAMPLE", "PENDING_CONSENT"] } } });
      }
      await sendMessage(chatId, c.cancelled);
      return true;
    }
    // «Да, это мой голос»: один захват строки — двойное нажатие не создаст второй голос.
    const { config, key } = await loadNarrationConfiguration();
    if (!voiceCloneEnabled(config)) { await answer(c.off); return true; }
    if (!row || row.status !== "PENDING_CONSENT" || !row.samplePath) { await answer(c.stale); return true; }
    const exists = await fs.stat(row.samplePath).then(() => true, () => false);
    if (!exists) {
      await prisma.agentVoiceClone.updateMany({ where: { agentId: agent.id }, data: { status: "AWAITING_SAMPLE", samplePath: null, sampleSec: null } });
      await answer(); await sendMessage(chatId, c.expired); return true;
    }
    if (!key) { await answer(); await sendMessage(chatId, c.failed); return true; }
    const claimed = await prisma.agentVoiceClone.updateMany({ where: { agentId: agent.id, status: "PENDING_CONSENT" }, data: { status: "CREATING", consentAt: new Date() } });
    if (!claimed.count) { await answer(); return true; }
    await answer();
    await sendMessage(chatId, c.creating);
    const samplePath = row.samplePath;
    void trackBackgroundTask((async () => {
      try {
        const result = await finishClone({ agentId: agent.id, key, audioPath: samplePath });
        if (!result.ok) {
          // Запись остаётся до решения человека («Да» можно нажать позже), статус возвращается.
          await prisma.agentVoiceClone.updateMany({ where: { agentId: agent.id, status: "CREATING" }, data: { status: "PENDING_CONSENT" } });
          void logSystemError("telegram", `Клон голоса не создан (${result.failure}): ${result.failure === "SLOTS_FULL" ? "нет свободных мест под личные голоса в тарифе ElevenLabs" : "сервис озвучки отказал"}`, { dedupKey: `voice-clone-${result.failure}` });
          await sendMessage(chatId, result.failure === "SLOTS_FULL" ? c.slots : c.failed);
          return;
        }
        await removeFile(samplePath);
        // Свой голос — по умолчанию для озвучек человека (lib/narrationLastChoice.ts: «последний выбор»).
        await rememberNarrationChoice(agent.id, { voiceId: result.voiceId }).catch(() => undefined);
        await sendMessage(chatId, c.done);
      } catch (err) {
        await prisma.agentVoiceClone.updateMany({ where: { agentId: agent.id, status: "CREATING" }, data: { status: "PENDING_CONSENT" } }).catch(() => undefined);
        void logSystemError("telegram", `Клон голоса: ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "voice-clone-create" });
        await sendMessage(chatId, c.failed).catch(() => {});
      }
    })());
  } catch (err) {
    void logSystemError("telegram", `Клон голоса, кнопка: ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "voice-clone-callback" });
    await answer(c.stale);
  }
  return true;
}
