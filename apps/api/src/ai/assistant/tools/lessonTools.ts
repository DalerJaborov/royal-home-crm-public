import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { academyHomeLink, academyInviteText } from "@royal-home/shared";
import { prisma } from "../../../db.js";
import { describeError } from "../../../lib/describeError.js";
import { markAcademyInvited } from "../../../lib/newcomerChain.js";
import { logSystemError } from "../../../lib/systemError.js";
import {
  catalogProblem,
  findLessonByNumber,
  formatDuration,
  lessonNumberFromQuery,
  loadLessonCatalog,
  searchLessons,
  type Lesson,
  type LessonLang,
} from "../../../lib/lessons/catalog.js";
import {
  broadcastLessons,
  chatRefusalText,
  lessonCaption,
  sendLessonVideo,
  takeLessonBroadcastSlot,
  takeLessonSendSlot,
} from "../../../lib/lessons/sender.js";
import { sendMessage, sendPhotoFromDisk, TelegramApiError } from "../../../telegram/api.js";
import type { AssistantActor } from "../actor.js";
import type { AssistantReadToolPlugin, AssistantToolContext } from "./types.js";

/**
 * ВИДЕОУРОКИ ПО CRM В ШАБНАМ (28.11.2026): найти, объяснить по тексту урока, прислать в Telegram.
 *
 *  - find_lessons — чтение: до 5 уроков и фрагмент ответа ИЗ ТЕКСТА УРОКА (lib/lessons/catalog.ts);
 *  - send_lesson — шлёт один урок: в тот чат, где попросили (личка или группа), или в личку просящему;
 *  - send_all_lessons — оглавление, все уроки по порядку, «Это все»; раз в час на чат.
 *
 * Только для сотрудников (актор с ролью): клиентов среди акторов помощницы нет, а режим просмотра (акционер)
 * не может слать общее — это `sideEffect: "shared"` (writeGate.ts). Уроки не секретны, поэтому в общей группе
 * инструменты не скрываются (GROUP_HIDDEN_TOOLS их не содержит). protect_content — только в личке.
 */
const TAJIK_LETTERS = /[ғӣқӯҳҷҒӢҚӮҲҶ]/u;

const staffAllowed = (actor: AssistantActor) => Boolean(actor.id) && Boolean(actor.role);

const langSchema = z.preprocess((v) => (v === "tg" ? "tj" : v === null || v === "" ? undefined : v), z.enum(["ru", "tj"]).optional());

/** Язык урока: назван — он; иначе таджикский, если человек писал таджикскими буквами; иначе русский. */
function defaultLang(explicit: LessonLang | undefined, ctx: AssistantToolContext): LessonLang {
  if (explicit) return explicit;
  return ctx.question && TAJIK_LETTERS.test(ctx.question) ? "tj" : "ru";
}

const NO_TELEGRAM = "Telegram не привязан: CRM → Профиль → «Личный чат с ботом CRM в Telegram» → «Привязать»";

interface ResolvedTarget {
  chatId: string;
  /** Личный чат человека — там можно запретить пересылку. */
  isPrivate: boolean;
}

async function ownChatId(actor: AssistantActor): Promise<string | null> {
  const agent = await prisma.agent.findUnique({ where: { id: actor.id }, select: { telegramChatId: true } });
  return agent?.telegramChatId ?? null;
}

/** Куда слать: "me" — в личку просящему; "here" — туда, где попросили. */
async function resolveTarget(actor: AssistantActor, target: "here" | "me"): Promise<ResolvedTarget | { error: string }> {
  if (target === "here" && actor.surface === "telegram-group") {
    if (!actor.groupChat?.chatId) return { error: "В группе я присылаю уроки, когда ко мне обращаются напрямую" };
    return { chatId: actor.groupChat.chatId, isPrivate: false };
  }
  if (target === "here" && actor.surface === "telegram-private" && actor.telegramChatId) {
    return { chatId: actor.telegramChatId, isPrivate: true };
  }
  // Личка по просьбе («мне в личку») и вход из CRM: личный чат из профиля.
  const chatId = await ownChatId(actor);
  if (!chatId) return { error: NO_TELEGRAM };
  return { chatId, isPrivate: true };
}

/**
 * УШЛО В ТОТ ЖЕ ЧАТ, ГДЕ ИДЁТ РАЗГОВОР (29.11.2026, живая находка владельца в личке Шабнам).
 *
 * Карточка Академии ушла в личку, а модель второй репликой дописала «Ссылка отправлена вам в личные
 * сообщения!» — человек уже в личке, фраза неверна и лишняя. Причина: результат говорил `to: "личка"`
 * и для лички, где просили, и для «в личку из группы». Теперь результат различает: «уже здесь» (ответ
 * не нужен, `replyNotNeeded` — Telegram не шлёт текст модели, assistantBot.ts) и «ушло в личные
 * из группы/CRM» (одна короткая фраза). Сравнение по номеру чата, а не по target: «me» из лички —
 * тот же самый чат.
 */
function deliveredHere(actor: AssistantActor, chatId: string): boolean {
  if (actor.surface === "telegram-private") return Boolean(actor.telegramChatId) && String(actor.telegramChatId) === chatId;
  if (actor.surface === "telegram-group") return Boolean(actor.groupChat?.chatId) && String(actor.groupChat?.chatId) === chatId;
  return false;
}

export const DELIVERED_HERE_NOTE =
  "Уже в этом чате, человек это видит. Не пиши, что отправила (и тем более «в личные сообщения»), не пересказывай подпись. Если больше ничего не спрашивали, ответь одним словом «Готово».";
export const DELIVERED_TO_DM_NOTE = "Ушло человеку в личные сообщения Telegram. Скажи одной короткой фразой: «Отправила вам в личные».";

/** Итог доставки урока или ссылки: куда ушло и нужен ли ещё текст модели. */
function deliveryResult(actor: AssistantActor, target: ResolvedTarget, payload: Record<string, unknown>, opts: { selfContained: boolean; note?: string }) {
  const here = deliveredHere(actor, target.chatId);
  return {
    ok: true,
    done: true,
    ...payload,
    to: here ? (target.isPrivate ? "этот личный чат" : "эта группа") : target.isPrivate ? "личка" : "эта группа",
    deliveredHere: here,
    // Сообщение говорит само за себя (карточка Академии, видео с подписью): второй репликой не дублируем.
    ...(here && opts.selfContained ? { replyNotNeeded: true } : {}),
    note: opts.note ?? (here ? (opts.selfContained ? DELIVERED_HERE_NOTE : "Уже идёт в этот чат. Скажи одной короткой фразой, что уроки придут по очереди.") : DELIVERED_TO_DM_NOTE),
  };
}

function describeLesson(lesson: Lesson, snippet?: string) {
  return {
    number: lesson.number,
    title: lesson.title,
    lang: lesson.lang,
    duration: formatDuration(lesson.durationSec),
    ...(snippet ? { answerFromLesson: snippet } : {}),
  };
}

// ─── find_lessons ───────────────────────────────────────────────────────────

const findSchema = z.object({
  query: z.string().trim().min(1).max(300),
  lang: langSchema,
});

export const findLessonsTool: AssistantReadToolPlugin = {
  name: "find_lessons",
  level: "A",
  description:
    "Найти видеоурок по CRM: сотрудник спрашивает «как…» про действие в CRM или просит урок. query — его слова («как принять " +
    "заявку», «звонок», «урок 5»). Вернёт до 5 уроков: номер, название (тема), язык, длительность и answerFromLesson — фрагмент " +
    "ответа ИЗ ТЕКСТА УРОКА. Ответь человеку по сути из этого фрагмента своими словами, коротко, и предложи прислать урок " +
    "(send_lesson). Не присылай урок сам без просьбы или согласия. Нет подходящего урока — так и скажи, не выдумывай. " +
    "Если пришло lessons: [] и note «Уроки пока не загружены» — скажи это честно.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Что ищет человек: «как принять заявку», «урок 5», слова темы." },
      lang: { type: "string", enum: ["ru", "tj"], description: "Язык урока; не указан — язык человека." },
    },
    required: ["query"],
  },
  statusPhrase: "Ищу урок…",
  allowed: staffAllowed,
  async run(raw, ctx) {
    if (!staffAllowed(ctx.actor)) return { error: "Уроки доступны сотрудникам CRM" };
    const parsed = findSchema.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Нужен запрос: о чём урок или его номер" };
    const catalog = await loadLessonCatalog();
    const problem = catalogProblem(catalog);
    if (problem || catalog.status !== "ok") return { lessons: [], note: problem ?? "Уроки пока не загружены" };
    const lang = defaultLang(parsed.data.lang, ctx);
    const hits = searchLessons(catalog.lessons, parsed.data.query, lang, 5);
    if (hits.length === 0) {
      return { lessons: [], note: "Подходящего урока нет в каталоге. Не выдумывай урок; ответь, если знаешь сама, или скажи честно" };
    }
    return { lang, lessons: hits.map((h) => describeLesson(h.lesson, h.snippet)) };
  },
};

// ─── send_lesson ────────────────────────────────────────────────────────────

const targetSchema = z.preprocess((v) => (v === null || v === "" ? undefined : v), z.enum(["here", "me"]).default("here"));

const sendSchema = z
  .object({
    number: z.coerce.number().int().min(1).max(999).nullish(),
    query: z.string().trim().max(300).nullish(),
    lang: langSchema,
    target: targetSchema,
  })
  .refine((v) => v.number != null || Boolean(v.query), { message: "number или query" });

export const sendLessonTool: AssistantReadToolPlugin = {
  name: "send_lesson",
  level: "A",
  description:
    "Прислать видеоурок по CRM в Telegram ФАЙЛОМ. Звать только когда прямо просят видео или файл конкретного урока. Просьба «пришли уроки», «как обучиться» — это send_academy_link. " +
    "number — номер урока, либо query — слова темы. lang — ru или tj (не указан — язык человека). target: «here» — в тот " +
    "чат, где просят (личка или группа; по умолчанию), «me» — в личку просящему («скинь мне в личку»). Видео уходит с " +
    "подписью «Урок N. Тема». Получил ok — делай, как сказано в note (урок в этом же чате — ничего не дописывай про отправку). Получил error — перескажи честно. " +
    "В группе, где просят «скиньте всем», это тоже «here».",
  parameters: {
    type: "object",
    properties: {
      number: { type: "integer", description: "Номер урока." },
      query: { type: "string", description: "Слова темы, если номер неизвестен." },
      lang: { type: "string", enum: ["ru", "tj"] },
      target: { type: "string", enum: ["here", "me"], description: "here — сюда (по умолчанию); me — в личку просящему." },
    },
  },
  statusPhrase: "Отправляю урок…",
  sideEffect: "shared",
  allowed: staffAllowed,
  async run(raw, ctx) {
    const actor = ctx.actor;
    if (!staffAllowed(actor)) return { error: "Уроки доступны сотрудникам CRM" };
    const parsed = sendSchema.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Назовите номер урока или тему" };
    const catalog = await loadLessonCatalog();
    const problem = catalogProblem(catalog);
    if (problem || catalog.status !== "ok") return { error: problem ?? "Уроки пока не загружены" };
    const lang = defaultLang(parsed.data.lang, ctx);

    let lesson: Lesson | null = null;
    const number = parsed.data.number ?? (parsed.data.query ? lessonNumberFromQuery(parsed.data.query) : null);
    if (number != null) {
      lesson = findLessonByNumber(catalog.lessons, number, lang);
      if (!lesson) {
        const other = catalog.lessons.find((l) => l.number === number);
        return {
          error: other
            ? `Урока ${number} на ${lang === "tj" ? "таджикском" : "русском"} пока нет, есть на ${other.lang === "tj" ? "таджикском" : "русском"} (укажите lang)`
            : `Урока ${number} в каталоге нет`,
        };
      }
    } else if (parsed.data.query) {
      lesson = searchLessons(catalog.lessons, parsed.data.query, lang, 1).find((h) => h.lesson.lang === lang)?.lesson ?? null;
      if (!lesson) return { error: "Подходящего урока не нашла. Назовите номер или тему иначе" };
    }
    if (!lesson) return { error: "Назовите номер урока или тему" };

    const target = await resolveTarget(actor, parsed.data.target);
    if ("error" in target) return target;
    const slot = takeLessonSendSlot(target.chatId, lesson);
    if (!slot.ok) return { error: slot.error };
    if (ctx.signal?.aborted) {
      slot.done(false);
      return { error: "Не успела отправить урок, попросите ещё раз", code: "ABORTED" };
    }

    // Метка «уже отправлен» ставится только после успеха (slot.done(true)); любой сбой снимает замок.
    let result: Awaited<ReturnType<typeof sendLessonVideo>>;
    try {
      result = await sendLessonVideo(target.chatId, lesson, { protect: target.isPrivate });
    } catch (err) {
      slot.done(false);
      throw err;
    }
    slot.done(result.ok);
    if (!result.ok) return { error: result.error };
    return deliveryResult(actor, target, { sent: lessonCaption(lesson) }, { selfContained: true });
  },
};

// ─── send_academy_link ──────────────────────────────────────────────────────

/** Обложка Академии (JPG 1200x630): уходит фото с подписью, штатным путём отправки фото (sendPhotoFromDisk). */
const ACADEMY_COVER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../assets/academy/academy-cover-1200x630.jpg");

/** fetch с AbortSignal.timeout падает TimeoutError (или AbortError): исход отправки неизвестен. */
function isTimeoutError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

async function coverExists(): Promise<boolean> {
  try {
    return (await stat(ACADEMY_COVER_PATH)).isFile();
  } catch {
    return false;
  }
}

/** Та же ссылка в тот же чат не чаще раза в минуту (двойное нажатие, зацикленная модель). Память процесса. */
const ACADEMY_LINK_REPEAT_MS = 60_000;
const lastAcademyLinkByChat = new Map<string, number>();

/** Для тестов. */
export function resetAcademyLinkLimits(): void {
  lastAcademyLinkByChat.clear();
}

const academyLinkSchema = z.object({ lang: langSchema, target: targetSchema });

export const sendAcademyLinkTool: AssistantReadToolPlugin = {
  name: "send_academy_link",
  level: "A",
  description:
    "Прислать ОДНУ ссылку на всю Академию Royal Home (оба курса, все уроки, русский и таджикский). Звать, когда просят " +
    "«пришли уроки», «как обучиться CRM», «скинь ссылку на уроки» (в личку или в группу) и когда сама предлагаешь " +
    "обучиться и человек согласен. Уходит одно сообщение: короткая подпись и ссылка; кто не приглашён, увидит «Подать заявку». " +
    "lang — язык подписи (не указан — язык человека). target: «here» — сюда (по умолчанию), «me» — в личку просящему. " +
    "Получил ok — делай, как сказано в note: ссылка в этом же чате — не пиши, что отправила; ушла из группы в личку — одна короткая фраза «Отправила вам в личные». " +
    "Видео по очереди (send_lesson, send_all_lessons) — только если прямо попросили файлы видео. " +
    "Пригласить в Академию другого сотрудника («добавь N в Академию») — send_academy_invite, не этот инструмент.",
  parameters: {
    type: "object",
    properties: {
      lang: { type: "string", enum: ["ru", "tj"] },
      target: { type: "string", enum: ["here", "me"], description: "here — сюда (по умолчанию); me — в личку просящему." },
    },
  },
  statusPhrase: "Готовлю ссылку на уроки…",
  sideEffect: "shared",
  allowed: staffAllowed,
  async run(raw, ctx) {
    const actor = ctx.actor;
    if (!staffAllowed(actor)) return { error: "Уроки доступны сотрудникам CRM" };
    const parsed = academyLinkSchema.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Язык — ru или tj" };
    const lang = defaultLang(parsed.data.lang, ctx);
    const target = await resolveTarget(actor, parsed.data.target);
    if ("error" in target) return target;
    const now = Date.now();
    const prev = lastAcademyLinkByChat.get(target.chatId);
    if (prev !== undefined && now - prev < ACADEMY_LINK_REPEAT_MS) {
      return { error: "Ссылка на уроки уже отправлена в этот чат меньше минуты назад. Она выше в переписке" };
    }
    if (ctx.signal?.aborted) return { error: "Не успела отправить ссылку, попросите ещё раз", code: "ABORTED" };
    lastAcademyLinkByChat.set(target.chatId, now);
    // Одно сообщение: обложка и подпись со ссылкой в тексте (открывается одним нажатием). Нет файла или фото не
    // принято (канал без картинок) — то же самое текстом.
    const caption = `${academyInviteText(lang)}\n${academyHomeLink(process.env.ACADEMY_BOT_USERNAME)}`;
    try {
      let sentPhoto = false;
      if (await coverExists()) {
        try {
          await sendPhotoFromDisk(target.chatId, ACADEMY_COVER_PATH, caption, undefined, undefined, { typedErrors: true });
          sentPhoto = true;
        } catch (err) {
          if (err instanceof TelegramApiError && err.errorCode === 403) throw err;
          if (isTimeoutError(err)) {
            // Ответ не дождались: фото могло уйти. Второе сообщение не шлём, замок на минуту остаётся.
            void logSystemError("api", `Обложка Академии: Telegram не ответил вовремя, текст не дублирую: ${describeError(err)}`, { dedupKey: "academy-cover-timeout" });
            // Доставка не подтверждена (ревью #556): тишины нет, ссылка — текстом в ответе модели, чтобы человек её
            // точно получил. Если фото всё же дошло, ссылка повторится один раз — лучше, чем потерять её.
            // Ссылку человек получит в любом случае (фото или текст в ответе) — при увольнении её закрыть и в Академии.
            await markAcademyInvited(actor.id);
            return deliveryResult(actor, target, { sent: "ссылка на Академию", delivery: "не подтверждена", link: academyHomeLink(process.env.ACADEMY_BOT_USERNAME) },
              { selfContained: false, note: "Telegram не подтвердил доставку карточки. Дай ссылку из поля link одной короткой фразой, как есть, не переписывая." });
          }
          void logSystemError("api", `Обложка Академии не отправлена, шлю текстом: ${describeError(err)}`, { dedupKey: "academy-cover-send" });
        }
      } else {
        void logSystemError("api", "Файл обложки Академии не найден на сервере, ссылка уходит текстом", { dedupKey: "academy-cover-missing" });
      }
      if (!sentPhoto) await sendMessage(target.chatId, caption);
    } catch (err) {
      lastAcademyLinkByChat.delete(target.chatId);
      if (err instanceof TelegramApiError && (err.errorCode === 400 || err.errorCode === 403)) return { error: chatRefusalText(err, "link") };
      void logSystemError("api", `Ссылка на Академию не отправлена: ${describeError(err)}`);
      return { error: "Не получилось отправить ссылку. Попробуйте чуть позже" };
    }
    // Отдали ссылку в Академию (24.12.2026): отметка нужна увольнению — шаг «закрыть в Академии».
    await markAcademyInvited(actor.id);
    return deliveryResult(actor, target, { sent: "ссылка на Академию" }, { selfContained: true });
  },
};

// ─── send_all_lessons ───────────────────────────────────────────────────────

const sendAllSchema = z.object({ lang: langSchema, target: targetSchema });

export const sendAllLessonsTool: AssistantReadToolPlugin = {
  name: "send_all_lessons",
  level: "A",
  description:
    "Прислать ВСЕ видеоуроки по CRM по порядку ФАЙЛАМИ, только если прямо попросили видеофайлы («скинь все видео файлами»). Обычная просьба «скинь уроки» — это send_academy_link. Сначала строка-оглавление, потом " +
    "уроки с паузами, в конце «Это все». lang — ru или tj (не указан — язык человека). target: «here» — сюда (по умолчанию), " +
    "«me» — в личку просящему. Идёт в фоне несколько минут: получил ok — скажи, что присылаю, уроки придут по очереди. " +
    "Не чаще раза в час на чат. Один урок — это send_lesson.",
  parameters: {
    type: "object",
    properties: {
      lang: { type: "string", enum: ["ru", "tj"] },
      target: { type: "string", enum: ["here", "me"], description: "here — сюда (по умолчанию); me — в личку просящему." },
    },
  },
  statusPhrase: "Готовлю все уроки…",
  sideEffect: "shared",
  allowed: staffAllowed,
  async run(raw, ctx) {
    const actor = ctx.actor;
    if (!staffAllowed(actor)) return { error: "Уроки доступны сотрудникам CRM" };
    const parsed = sendAllSchema.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Язык — ru или tj" };
    const catalog = await loadLessonCatalog();
    const problem = catalogProblem(catalog);
    if (problem || catalog.status !== "ok") return { error: problem ?? "Уроки пока не загружены" };
    const lang = defaultLang(parsed.data.lang, ctx);
    const lessons = catalog.lessons.filter((l) => l.lang === lang);
    if (lessons.length === 0) return { error: `Уроков на ${lang === "tj" ? "таджикском" : "русском"} пока нет` };

    const target = await resolveTarget(actor, parsed.data.target);
    if ("error" in target) return target;
    const slot = takeLessonBroadcastSlot(target.chatId);
    if (!slot.ok) return { error: slot.error };

    // Рассылка идёт дольше срока ответа помощницы: запускаем в фоне, человеку отвечаем сразу.
    // slot отмечается успешным внутри, когда дошло первое сообщение; провал на нём час не блокирует.
    void broadcastLessons(target.chatId, lessons, { protect: target.isPrivate, slot }).catch((err) => {
      slot.done(false);
      return logSystemError("api", `Рассылка всех уроков не дошла до конца: ${describeError(err)}`);
    });
    return deliveryResult(actor, target, { started: true, count: lessons.length }, { selfContained: false });
  },
};

export const lessonTools: readonly AssistantReadToolPlugin[] = [findLessonsTool, sendAcademyLinkTool, sendLessonTool, sendAllLessonsTool];
