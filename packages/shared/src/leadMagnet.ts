import { z } from "zod";

/**
 * Воронка «комментарий → чек-лист в директ»: общий словарь сервера и экрана.
 *
 * Схема одна на обе стороны нарочно. Половина полей здесь — тексты, которые
 * уходят в Instagram, и ограничения на них ставит не наш вкус, а Meta: подпись
 * кнопки длиннее двадцати знаков она просто отвергает, а узнать об этом на живой
 * рекламе — значит потерять лидов молча. Пусть форма не даёт сохранить то, что
 * всё равно не отправится.
 */

/** Подпись быстрой кнопки в Instagram — жёсткий предел Meta, не наш выбор. */
export const QUICK_REPLY_TITLE_MAX = 20;

/** Предел длины сообщения в Instagram Direct. */
export const IG_MESSAGE_MAX = 1000;

/**
 * ТЕКСТ ПОД КНОПКОЙ — НЕ ДЛИННЕЕ 80 ЗНАКОВ (владелец 17.08.2026).
 *
 * Сообщения с кнопкой Meta шлёт карточкой, а у карточки жёсткие рамки: 80 знаков
 * заголовку и 80 подзаголовку. Длинный текст приходится резать пополам, и хвост
 * повисает над кнопкой отдельной серой строкой — владелец увидел это на живом
 * клиенте: «...ба тугмаи зерин» / «пахш кунед». Некрасиво и непонятно.
 *
 * Поэтому шаги воронки, у которых ЕСТЬ кнопка (приглашение и просьба
 * подписаться), ограничены одной строкой карточки. Остальные тексты — обычные
 * сообщения без кнопок, и их предел прежний.
 */
export const IG_CARD_TEXT_MAX = 80;

/** PDF в личное сообщение Instagram — до 25 МБ. */
export const LEAD_MAGNET_FILE_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Название кампании. Видит только владелец, в Instagram оно не уходит — предел
 * наш, чтобы список кампаний оставался читаемым.
 *
 * Экспортировано ради дублирования кампании (POST /lead-magnets/:id/duplicate):
 * оно дописывает к названию « (копия)» и обязано обрезать результат ровно по
 * той же мерке, иначе копия сохранялась бы в обход формы и переставала
 * проходить её же проверку при первом «Сохранить».
 */
export const LEAD_MAGNET_NAME_MAX = 80;

/** Где человек сейчас в воронке. */
export const LEAD_MAGNET_STATES = ["INVITED", "AWAITING_FOLLOW", "DELIVERED", "FAILED"] as const;
export type LeadMagnetState = (typeof LEAD_MAGNET_STATES)[number];

/** Где выдаётся файл. Instagram — с подпиской; WhatsApp и Facebook — сразу (23.12.2026). */
export const LEAD_MAGNET_CHANNELS = ["INSTAGRAM", "WHATSAPP", "FACEBOOK"] as const;
export type LeadMagnetChannel = (typeof LEAD_MAGNET_CHANNELS)[number];
export const LEAD_MAGNET_CHANNEL_LABELS: Record<LeadMagnetChannel, string> = {
  INSTAGRAM: "Instagram",
  WHATSAPP: "WhatsApp",
  FACEBOOK: "Facebook",
};

export const LEAD_MAGNET_STATE_LABELS: Record<LeadMagnetState, string> = {
  INVITED: "Написали в директ",
  AWAITING_FOLLOW: "Просим подписаться",
  DELIVERED: "Файл отдан",
  FAILED: "Не дошло",
};

const text = (max: number) => z.string().trim().min(1).max(max);

/**
 * Ключевое слово. Пробелы по краям срезаем, пустые строки не принимаем: пустое
 * слово совпало бы с любым комментарием и превратило бы кампанию с ключевым
 * словом в кампанию «на всё подряд» — молча и незаметно для владельца.
 */
const keyword = z.string().trim().min(2).max(60);

export const leadMagnetCampaignInputSchema = z
  .object({
    name: text(LEAD_MAGNET_NAME_MAX),
    enabled: z.boolean().default(false),
    /**
     * Аккаунт Instagram, чьи комментарии ловит кампания (17.08.2026).
     *
     * Пусто — «любой аккаунт», прежнее поведение: кампании, заведённые до
     * появления поля, обязаны работать без правки руками. Заполнено — комментарии
     * остальных аккаунтов эта кампания не видит, и соавторский пост, доставленный
     * в вебхуки обоих аккаунтов, перестаёт рассылать по два приглашения.
     */
    accountId: z.guid().nullish(),
    /** Адрес публикации в Instagram; пусто — ловим под любой нашей публикацией. */
    postUrl: z.string().trim().max(500).nullish(),
    /**
     * ЕЩЁ публикации той же кампании (просьба владельца 30.08.2026: «хочу в одну
     * кампанию добавлять несколько ссылок»). Раньше на каждый ролик заводили копию
     * кампании — и копии расходились настройками, а человек, написавший под двумя
     * роликами, получал два приглашения.
     */
    postUrls: z.array(z.string().trim().max(500)).max(20).default([]),
    keywords: z.array(keyword).max(20).default([]),
    anyComment: z.boolean().default(false),
    publicReplies: z.array(text(280)).max(10).default([]),
    // С кнопкой — карточка, у неё своя короткая рамка (см. IG_CARD_TEXT_MAX).
    inviteText: text(IG_CARD_TEXT_MAX),
    inviteButton: text(QUICK_REPLY_TITLE_MAX),
    requireFollow: z.boolean().default(true),
    /** Требовать подписку на ВСЕ наши аккаунты Instagram, а не только на «свой». */
    requireFollowAll: z.boolean().default(false),
    followText: text(IG_CARD_TEXT_MAX),
    followButton: text(QUICK_REPLY_TITLE_MAX),
    notFollowingText: text(IG_CARD_TEXT_MAX),
    maxFollowChecks: z.number().int().min(1).max(10).default(3),
    deliverIfUnsure: z.boolean().default(true),
    /** Второе «я подписался» открывает выдачу, даже если Instagram подписки не видит. */
    deliverOnSecondClaim: z.boolean().default(false),
    deliveredText: text(IG_MESSAGE_MAX),
    /** Запасная ссылка на файл — уходит, если файла нет или Meta его не приняла. */
    link: z.string().trim().url().max(500).nullish(),
    handoffToBot: z.boolean().default(true),
    /** WhatsApp и Facebook: файл сразу, без подписки (владелец 23.12.2026). Включено. */
    deliverInWhatsapp: z.boolean().default(true),
    deliverInFacebook: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    // Кампания без единого ключевого слова и без «любого комментария» не
    // сработает НИ РАЗУ. Молча включённая пустая кампания — худший исход:
    // владелец запускает рекламу и ждёт лидов, которых не будет.
    if (!v.anyComment && v.keywords.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["keywords"],
        message: "Добавьте ключевое слово или включите ответ на любой комментарий",
      });
    }
    // Ловить любой комментарий под ВСЕМИ публикациями сразу — это писать в директ
    // каждому, кто вообще что-то написал под любым нашим постом. Так теряют аккаунт.
    if (v.anyComment && !v.postUrl?.trim() && v.postUrls.every((u) => !u.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["postUrl"],
        message: "Для ответа на любой комментарий укажите публикацию — иначе воронка сработает под всеми постами",
      });
    }
  });

export type LeadMagnetCampaignInput = z.input<typeof leadMagnetCampaignInputSchema>;

/** Кампания в том виде, в каком её отдаёт сервер. */
export interface LeadMagnetCampaign {
  id: string;
  name: string;
  enabled: boolean;
  /** Аккаунт Instagram, чьи комментарии ловит кампания. null — любой (прежнее
   *  поведение; так выглядят все кампании, заведённые до 17.08.2026). */
  accountId: string | null;
  postUrl: string | null;
  mediaId: string | null;
  postUrls: string[];
  mediaIds: string[];
  requireFollowAll: boolean;
  deliverOnSecondClaim: boolean;
  keywords: string[];
  anyComment: boolean;
  publicReplies: string[];
  inviteText: string;
  inviteButton: string;
  requireFollow: boolean;
  followText: string;
  followButton: string;
  notFollowingText: string;
  maxFollowChecks: number;
  deliverIfUnsure: boolean;
  deliveredText: string;
  filePath: string | null;
  fileName: string | null;
  fileSize: number | null;
  link: string | null;
  handoffToBot: boolean;
  deliverInWhatsapp: boolean;
  deliverInFacebook: boolean;
  createdAt: string;
  updatedAt: string;
  /** Счётчики воронки: сколько человек дошло до каждой ступени. */
  stats: LeadMagnetStats;
}

export interface LeadMagnetStats {
  /** Всего людей, которым ушло приглашение. */
  invited: number;
  /** Из них сейчас ждут подписки. */
  awaitingFollow: number;
  /** Получили файл или ссылку. */
  delivered: number;
  /** Не дошло — записан отказ. */
  failed: number;
  /**
   * Сколько из получивших дошли до карточки клиента: бот довёл разговор до
   * телефона. Главное число кампании — остальные меряют работу воронки, это
   * меряет её пользу.
   */
  leads: number;
}

/** Строка журнала выдач. */
export interface LeadMagnetDelivery {
  id: string;
  campaignId: string;
  campaignName: string;
  /** Канал выдачи: INSTAGRAM, WHATSAPP или FACEBOOK. */
  channel: LeadMagnetChannel;
  /** Идентификатор человека в этом канале (IGSID, номер WhatsApp, PSID). */
  igUserId: string;
  username: string | null;
  commentText: string | null;
  state: LeadMagnetState;
  followChecks: number;
  wasFollowing: boolean | null;
  deliveredAsFile: boolean | null;
  /** Карточка клиента, если разговор дошёл до телефона (берётся из диалога). */
  clientId: string | null;
  clientShortId: number | null;
  invitedAt: string;
  deliveredAt: string | null;
  lastError: string | null;
}

/**
 * Тексты по умолчанию — то, что подставляется в форму новой кампании.
 *
 * Здесь, а не в компоненте: ровно те же строки нужны серверу, когда кампания
 * заводится не из формы (сид, перенос), и разъехавшиеся копии текста, который
 * читает клиент, — это две разные воронки под одним названием.
 */
export const LEAD_MAGNET_DEFAULTS = {
  /**
   * ТЕКСТЫ С КНОПКОЙ — В ОДНУ СТРОКУ КАРТОЧКИ (владелец 17.08.2026).
   *
   * Прежние были вдвое длиннее, и Meta резала их пополам: хвост «пахш кунед»
   * повисал над кнопкой отдельной серой строкой. Смысл при сокращении не потерян
   * — сама кнопка и говорит, что делать, а повторять это словами незачем.
   */
  inviteText: "Здравствуйте! Чек-лист готов — заберите его по кнопке ниже.",
  inviteButton: "Хочу чек-лист",
  // Прямо и без упрёка: человек не сделал ничего плохого, он просто ещё не
  // подписан. «Мы дарим подписчикам» звучало как условие сделки, а не как
  // понятный шаг, и на этом месте люди отваливаются чаще всего.
  followText: "Чек-лист отправляем подписчикам. Подпишитесь — и заберите по кнопке.",
  followButton: "Я подписался",
  notFollowingText: "Подписки пока не вижу. Проверьте, пожалуйста, и нажмите ещё раз.",
  deliveredText: "Готово! Вот ваш чек-лист. Если появятся вопросы по квартирам — пишите сюда, помогу.",
} as const;

/**
 * Совпало ли ключевое слово с комментарием.
 *
 * По ВХОЖДЕНИЮ и без учёта регистра: человек под рекламой пишет не «ЧЕКЛИСТ», а
 * «хочу чеклист пожалуйста» или «Чек-лист!». Точное совпадение отсекало бы почти
 * всех, а именно они и есть оплаченные рекламой лиды.
 *
 * Дефисы, пробелы и подчёркивания внутри слова убираются с обеих сторон: «чек-лист»,
 * «чек лист» и «чеклист» для человека одно и то же слово, и владелец не обязан
 * перечислять все три написания.
 *
 * Чистая функция и экспортирована ради теста: правило отбора решает, кому уйдёт
 * личное сообщение, а проверять это на живых подписчиках нельзя.
 */
export function matchesKeyword(commentText: string, keywords: readonly string[]): boolean {
  const haystack = normalizeForMatch(commentText);
  if (!haystack) return false;
  if (keywords.some((k) => {
    const needle = normalizeForMatch(k);
    return needle.length > 0 && haystack.includes(needle);
  })) return true;
  /**
   * ОДНА ОПЕЧАТКА — ТОЖЕ ЗАЯВКА (владелец 16.12.2026: «любой вид слов и ошибок…
   * под любыми новыми роликами»). Правило то же, что в личке (matchesDmKeyword):
   * слово от пяти букв, та же первая буква, одна правка — «санчищ», «снчиш»,
   * «дастру». Сверяем по отдельным словам комментария и по соседним парам.
   */
  const words = commentText.toLowerCase().split(/[^\p{L}\p{N}\-_]+/u).map(normalizeForMatch).filter(Boolean);
  const pieces = [...words, ...words.slice(1).map((w, i) => words[i] + w)];
  return keywords.some((k) => {
    const needle = normalizeForMatch(k);
    if (needle.length < DM_TYPO_MIN_LENGTH) return false;
    return pieces.some(
      (p) => p[0] === needle[0] && Math.abs(p.length - needle.length) <= 1 && withinOneEdit(p, needle)
    );
  });
}

/**
 * КОДОВОЕ СЛОВО, НАПИСАННОЕ САМОМУ АККАУНТУ В ЛИЧКУ (владелец 10.12.2026: «если
 * пишут в личку, просто в личку пишут, тоже отправляй этот файл… Проверь
 * подписку и отправляй»).
 *
 * Строже, чем у комментария: в личку пишут и настоящие вопросы о квартирах, и
 * перехватить такой вопрос воронкой — значит оставить покупателя без ответа.
 * Поэтому только КОРОТКОЕ сообщение (до DM_KEYWORD_MAX_WORDS слов): «Дастур»,
 * «салом, чек-лист лутфан» — да, длинный рассказ с упоминанием чек-листа — нет.
 *
 * Опечатку прощаем одну (вставка, пропуск, замена, перестановка соседних букв) и
 * только в слове из пяти и более букв с той же первой буквой: «дастр», «чеклис»,
 * «дасутр» — да; короткие слова одной правкой превращаются в другие настоящие
 * слова, и ложных выдач тогда не избежать.
 */
export const DM_KEYWORD_MAX_WORDS = 8;
const DM_TYPO_MIN_LENGTH = 5;

export function matchesDmKeyword(messageText: string, keywords: readonly string[]): boolean {
  const words = messageText
    .toLowerCase()
    .split(/[^\p{L}\p{N}\-_]+/u)
    .map(normalizeForMatch)
    .filter(Boolean);
  if (words.length === 0 || words.length > DM_KEYWORD_MAX_WORDS) return false;
  if (matchesKeyword(messageText, keywords)) return true;
  // «чек лис» — два слова, а ключ один: сверяем и соседние пары, склеенные вместе.
  const pieces = [...words, ...words.slice(1).map((w, i) => words[i] + w)];
  return keywords.some((k) => {
    const needle = normalizeForMatch(k);
    if (needle.length < DM_TYPO_MIN_LENGTH) return false;
    return pieces.some(
      (p) => p[0] === needle[0] && Math.abs(p.length - needle.length) <= 1 && withinOneEdit(p, needle)
    );
  });
}

/** Расстояние Дамерау–Левенштейна не больше единицы (с перестановкой соседних букв). */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length === b.length) {
    const diff: number[] = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
    if (diff.length === 1) return true;
    return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (long.length - short.length !== 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(i) === long.slice(i + 1);
}

/**
 * ОДНО СЛОВО — ТРИ НАПИСАНИЯ (прод 15–16.12.2026: «санҷиш» под рекламой).
 *
 * Человек с телефона пишет как удобно: «Санҷиш» таджикской буквой, «Санчиш»
 * русской, «sanjish» латиницей. Владелец вписал в кампанию одно «санчиш», и
 * половина откликов мимо него прошла. Поэтому обе стороны сводятся к одному
 * скелету: таджикские буквы — к ближайшим русским, латиница — в кириллицу
 * (сначала сочетания «sh», «ch»…, потом одиночные буквы).
 */
const TAJIK_FOLD: Record<string, string> = { "ҷ": "ч", "ғ": "г", "қ": "к", "ӯ": "у", "ҳ": "х", "ӣ": "и", "ё": "е" };
const LATIN_PAIRS: Array<[string, string]> = [
  ["sh", "ш"], ["ch", "ч"], ["zh", "ж"], ["kh", "х"], ["ck", "к"], ["ya", "я"], ["yu", "ю"], ["yo", "е"],
];
const LATIN_SINGLE: Record<string, string> = {
  a: "а", b: "б", c: "к", d: "д", e: "е", f: "ф", g: "г", h: "х", i: "и", j: "ч", k: "к", l: "л", m: "м",
  n: "н", o: "о", p: "п", q: "к", r: "р", s: "с", t: "т", u: "у", v: "в", w: "в", x: "х", y: "й", z: "з",
};

function normalizeForMatch(value: string): string {
  let s = value.toLowerCase().replace(/[\s\-_.]+/g, "");
  s = s.replace(/[ҷғқӯҳӣё]/g, (ch) => TAJIK_FOLD[ch] ?? ch);
  for (const [from, to] of LATIN_PAIRS) s = s.split(from).join(to);
  return s.replace(/[a-z]/g, (ch) => LATIN_SINGLE[ch] ?? ch);
}

/**
 * ПРОСЬБА ГАЙДА В WHATSAPP И FACEBOOK (23.12.2026; правило переписано после ревью того же дня).
 *
 * Живые просьбы 16–18.12.2026: «Санҷиш», «15 қоидаҳо мехарам», «Кани феҳрист», «Кани маводхо?» и два готовых
 * вопроса рекламы. Первое правило («название гайда в сообщении до 12 слов») забирало ход у любого вопроса с этим
 * словом: «Санҷиш, квартираи 2 хонага чанд?» получал файл, а на цену бот молчал. Теперь решает СПИСОК СЛОВ:
 * сообщение режется на части (по точке, запятой, «?»), и часть — просьба, если в ней название гайда и рядом только
 * приветствие, вежливость и слова просьбы («ройгон», «пришлите», «кани»…) или в ней прямое слово просьбы.
 *  - «bare» — кроме просьбы в сообщении ничего нет: ход забирает воронка;
 *  - «withQuestion» — просьба и другой вопрос: файл уходит, на вопрос отвечает бот;
 *  - null — название без просьбы («Санҷиш кардам», «Дастур лозим нест», «Феҳристи нархҳо»): воронка не вмешивается.
 * В Instagram не применяется: там по-прежнему решают слова кампании (matchesDmKeyword).
 *
 * Все списки хранятся в скелете normalizeForMatch: «санҷиш», «санчиш» и «sanjish» — одно слово.
 */
/** Готовые вопросы рекламы (подсказка кнопки объявления): приходят вместе с карточкой рекламы (Instagram 17–18.12). */
const AD_READY_QUESTIONS = [
  "Шумо дастури ройгон барои харидани манзили дастрас медиҳед?",
  "Манзил чиро бояд санҷид, то онро харида шавам?",
].map(wordsSkeleton);

/** Скелет без знаков препинания: готовый вопрос сравнивается целиком, запятая и «?» не мешают. */
function wordsSkeleton(text: string): string {
  return normalizeForMatch(text.replace(/[^\p{L}\p{N}\s]+/gu, " "));
}

/** Названия гайда из роликов — с формами слова, а не «с начала слова»: «Гаидар» и «Гайдук» — люди, не гайд. */
const GUIDE_NAME_FORMS: ReadonlyArray<{ re: RegExp; word: string; language: "ru" | "tg" }> = [
  { re: /^дастур(и|ро|хо|хои|хоро|ам|атон)?$/u, word: "дастур", language: "tg" },
  { re: /^санчиш(и|ро|хо)?$/u, word: "санчиш", language: "tg" },
  { re: /^\d*коида(и|ро|хо|хои|хоро)?$/u, word: "коида", language: "tg" },
  { re: /^фехрист(и|ро)?$/u, word: "фехрист", language: "tg" },
  { re: /^рохнамо(и|ро|хо)?$/u, word: "рохнамо", language: "tg" },
  { re: /^мавод(и|ро|хо|хои|хоро)?$/u, word: "мавод", language: "tg" },
  { re: /^(гайд|гаид)(а|у|е|ом|ы)?$/u, word: "гайд", language: "ru" },
  { re: /^гуиде$/u, word: "гайд", language: "ru" },
  { re: /^чеклист(а|у|е|ом|ы)?$/u, word: "чеклист", language: "ru" },
  { re: /^памятк(а|у|и|е|ой)$/u, word: "памятк", language: "ru" },
  { re: /^\d*правил$/u, word: "15правил", language: "ru" },
];
/** «Наш файл» для переспроса того, кто гайд уже получал («Файл наомад», «PDF не открывается»). */
const FILE_WORD_FORMS: ReadonlyArray<{ re: RegExp; word: string; language: "ru" | "tg" }> = [
  { re: /^файл(и|ро|а|у)?$/u, word: "файл", language: "tg" },
  { re: /^(пдф|пдфро)$/u, word: "пдф", language: "tg" },
];
/** «Феҳрист» рядом с жильём — просьба подборки, «мавод» рядом со стройкой — стройматериал. */
const LISTING_NEAR_FEHRIST = /хона|квартир|манзил|ҳуҷра|хучра|объект|ҳавлӣ|хавли/iu;
const BUILDING_NEAR_MAVOD = /сохтмон|строит|бино|таъмир|ремонт/iu;

const GREETING_WORDS = new Set(["салом", "саломалейкум", "ассалом", "ассалому", "ассаламу", "алейкум", "алайкум", "алейкуму",
  "валейкум", "ваалейкум", "салам", "здравствуйте", "здраствуйте", "здрасте", "привет", "добрый", "доброе", "день", "утро", "вечер",
  "ака", "апа", "акачон", "апачон"].map(normalizeForMatch));
/** Вежливость и связки: сами по себе ни о чём не спрашивают. */
const FILLER_WORDS = new Set(["лутфан", "илтимос", "пожалуйста", "пожалуста", "рахмат", "спасибо", "ташаккур", "шумо", "ман", "мо",
  "ба", "ин", "хамон", "ро", "хам", "ва", "и", "мне", "нам", "я", "вы", "ваш", "вашу", "ваши", "этот", "эту", "барои", "мумкин",
  "можно", "не", "бошад", "please"].map(normalizeForMatch));
/** «Где он?», «не пришёл» — просьба нашего файла у того, кто его ждёт. */
const MISSING_WORDS = new Set(["кани", "где", "кучо", "кучост", "наомад", "нарасид", "нафиристодед", "нафиристодаед", "пришел", "пришло",
  "пришла", "получил", "получила", "открывается", "открылся", "открылось", "пришлите", "отправьте", "фиристед"].map(normalizeForMatch));
/** Прямые слова просьбы. «Лозим» («нужно») сюда нарочно не входит: «Рохнамо лозим» — разговор, а не просьба файла. */
const ASK_WORDS = new Set(["ройгон", "медихед", "медихедми", "дихед", "фирист", "фиристонед", "пришли", "скиньте", "скинь",
  "отправь", "дайте", "дай", "хочу", "хотел", "хотела", "хотим", "мехохам", "мехостам", "получить"].map(normalizeForMatch));
/** «Мехарам» («покупаю») — просьба только рядом с «15 қоида»: так называли гайд в ролике. */
const BUY_WORDS = new Set(["мехарам", "харидан"].map(normalizeForMatch));

export interface DirectGuideAsk {
  kind: "bare" | "withQuestion";
  /** Просьба узнана по слову кампании, а не только по названию из рекламы. */
  viaKeyword: boolean;
  /** Язык просьбы — для выбора файла. */
  language: "ru" | "tg";
  /** Сказано, что файла нет или где он («кани», «наомад», «не пришёл»). */
  missing: boolean;
}

function isAskWord(skeleton: string): boolean {
  return ASK_WORDS.has(skeleton) || MISSING_WORDS.has(skeleton) || skeleton.startsWith("бесплатн");
}

function keywordHit(piece: string, keywords: readonly string[]): boolean {
  return keywords.some((k) => {
    const needle = normalizeForMatch(k);
    if (!needle) return false;
    if (piece === needle) return true;
    return needle.length >= DM_TYPO_MIN_LENGTH && piece[0] === needle[0] && Math.abs(piece.length - needle.length) <= 1 &&
      withinOneEdit(piece, needle);
  });
}

interface ClauseRead { names: Array<{ word: string; language: "ru" | "tg" | null; viaKeyword: boolean }>; ask: boolean; missing: boolean;
  buy: boolean; other: boolean }

function readClause(clause: string, keywords: readonly string[], fileWords: boolean): ClauseRead {
  const tokens = clause.toLowerCase().split(/[^\p{L}\p{N}\-_]+/u).filter(Boolean);
  const out: ClauseRead = { names: [], ask: false, missing: false, buy: false, other: false };
  const forms = fileWords ? [...GUIDE_NAME_FORMS, ...FILE_WORD_FORMS] : GUIDE_NAME_FORMS;
  for (let i = 0; i < tokens.length;) {
    let taken = 0;
    // «чек лист», «15 правил» — название из двух-трёх слов склеивается.
    for (let n = Math.min(3, tokens.length - i); n >= 1 && !taken; n--) {
      const piece = normalizeForMatch(tokens.slice(i, i + n).join(""));
      const form = forms.find((f) => f.re.test(piece));
      const viaKeyword = keywordHit(piece, keywords);
      if (form || viaKeyword) {
        out.names.push({ word: form?.word ?? piece, language: form?.language ?? null, viaKeyword });
        taken = n;
      }
    }
    if (taken) { i += taken; continue; }
    const word = normalizeForMatch(tokens[i]);
    i++;
    if (/^\d+$/u.test(word) || GREETING_WORDS.has(word) || FILLER_WORDS.has(word)) continue;
    if (BUY_WORDS.has(word)) { out.buy = true; continue; }
    if (isAskWord(word)) { out.ask = true; if (MISSING_WORDS.has(word)) out.missing = true; continue; }
    out.other = true;
  }
  return out;
}

/**
 * Просьба гайда в WhatsApp или Facebook (см. комментарий выше). `keywords` — слова кампании владельца,
 * они считаются названием гайда наравне со словами из рекламы. `fileWords` — ещё и «файл», «PDF»: только
 * для того, кто гайд уже получал (asksMissingGuideFile).
 */
export function directGuideAsk(messageText: string, keywords: readonly string[], opts: { fileWords?: boolean } = {}): DirectGuideAsk | null {
  // Пометки кода («[вложение]», «(комментарий под нашим постом)») — не слова человека.
  const own = messageText.replace(/\[[^\]]*\]/gu, " ").replace(/\((?:комментари|comment)[^)]*\)/giu, " ").trim();
  if (!own) return null;
  const listing = LISTING_NEAR_FEHRIST.test(own);
  const building = BUILDING_NEAR_MAVOD.test(own);
  let requests = 0, questions = 0, viaKeyword = false, missing = false;
  let language: "ru" | "tg" | null = null;
  for (const sentence of own.split(/[.!?;\n]+/u)) {
    if (!sentence.trim()) continue;
    if (AD_READY_QUESTIONS.includes(wordsSkeleton(sentence))) {
      requests++;
      language ??= "tg";
      viaKeyword ||= keywords.length > 0 && readClause(sentence, keywords, false).names.some((n) => n.viaKeyword);
      continue;
    }
    for (const clause of sentence.split(/,/u)) {
      const read = readClause(clause, keywords, opts.fileWords === true);
      // «Феҳристи хонаҳо» — подборка; «маводи сохтмонӣ» — стройка: такое название не считается.
      const names = read.names.filter((n) => !(n.word === "фехрист" && listing) && !(n.word === "мавод" && building));
      const buyAsks = read.buy && names.some((n) => n.word === "коида");
      const otherWords = read.other || (read.buy && !buyAsks);
      const isRequest = names.length > 0 && (read.ask || buyAsks || !otherWords);
      if (isRequest) {
        requests++;
        if (otherWords) questions++;
        viaKeyword ||= names.some((n) => n.viaKeyword);
        missing ||= read.missing;
        language ??= names.find((n) => n.language)?.language ?? null;
      } else if (otherWords || names.length > 0) {
        questions++;
      }
    }
  }
  if (requests === 0) return null;
  const detected: "ru" | "tg" = language ?? (/[ҷғқӯҳӣ]/iu.test(own) || /^[\x00-\x7f]*$/u.test(own) ? "tg" : /[а-яё]/iu.test(own) ? "ru" : "tg");
  return { kind: questions > 0 ? "withQuestion" : "bare", viaKeyword, language: detected, missing };
}

/** Просьба гайда в WhatsApp или Facebook: голая или вместе с вопросом (directGuideAsk). */
export function matchesDirectGuideRequest(messageText: string, keywords: readonly string[]): boolean {
  return directGuideAsk(messageText, keywords) !== null;
}

/**
 * «Файл наомад», «PDF не открывается», «Дастур куҷост?» — переспрос того, кто гайд уже получал: названо наше
 * (гайд, файл, PDF), сказано, что его нет, и больше ничего. «Где файл договора аренды» — чужой файл, не наш.
 */
export function asksMissingGuideFile(messageText: string): boolean {
  const ask = directGuideAsk(messageText, [], { fileWords: true });
  return ask?.kind === "bare" && ask.missing;
}

/** Слово-название гайда и его язык (для выбора файла); null — просьбы нет. */
export function guideNameWord(messageText: string): { word: string; language: "ru" | "tg" } | null {
  const ask = directGuideAsk(messageText, []);
  return ask ? { word: "", language: ask.language } : null;
}
