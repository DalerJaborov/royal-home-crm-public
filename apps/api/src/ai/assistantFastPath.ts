import { formatClientCode, formatClientName, formatPropertyCode, normalizeInstagramUrl, parseShortCode } from "@royal-home/shared";
import type { AssistantCard, AssistantClientCard, AssistantPropertyCard } from "@royal-home/shared";
import { prisma } from "../db.js";
import { clientNamePhoneSafe, clientPhoneFor } from "../lib/clientPhone.js";
import { GROUP_PHONE_PLACEHOLDER, hidePhonesCompletely, propertyTextFor } from "../lib/phoneTextMask.js";
import type { AssistantActor } from "./assistant.js";
import { trashActorOf } from "./assistant/actor.js";
import { trashedPropertyNoteFor } from "./assistant/tools/propertyPresenter.js";
import { propertyIdsByInstagramLink } from "../lib/propertyRefLookup.js";
import { instagramLinkCodes } from "../lib/instagramPostLead.js";
import { PROPERTY_OBJECT_STEM } from "./propertyObjectWord.js";

/**
 * БЫСТРЫЙ ПУТЬ ПОМОЩНИКА БЕЗ МОДЕЛИ (полоса А, docs/design/internal-assistant-
 * architecture-2026-10-31.md, п. 1.4 и задача 1.5).
 *
 * Фраза, которая целиком состоит из номера карточки («ОБ-000088», «объект 88»,
 * «ПК-42»), телефона или ссылки на пост Instagram, не требует понимания языка:
 * ответ — одна выборка из базы. Ждать на неё три похода в Gemini незачем, да и
 * квоту на это тратить нечего. Любая фраза, которую не удалось разобрать
 * ОДНОЗНАЧНО, возвращает null — и дальше работает обычный путь через модель.
 *
 * ПРАВА — ТЕ ЖЕ, ЧТО У ИНСТРУМЕНТОВ ПОМОЩНИКА (assistant.ts, runTool), без новых
 * правил:
 *   · клиент: удалённый (Корзина) не отдаётся; агент без `clients.viewAll` видит
 *     только своих и только принятых заявок (`ownScope`, `clientUnavailable`);
 *   · телефон — по общему правилу CRM (`clientPhoneFor`, право clients.viewPhone,
 *     непринятая заявка номера не раскрывает), номер внутри имени маскируется;
 *   · поиск клиента ПО ТЕЛЕФОНУ — только тому, кому номер виден: иначе право
 *     обходится перебором («найди клиента с номером …57» = ответ да/нет на догадку);
 *   · объекты, как в search_properties, видны всем ролям; карточки из Корзины — нет, но на
 *     номер удалённого объекта приходит справка «в Корзине, удалён …» (lib/trashAccess.ts).
 * Нет доступа или ничего не найдено — null (пусть отвечает обычный путь: он сам
 * честно скажет «не нашёл», не раскрывая, существует ли закрытая карточка).
 *
 * РЕГУЛЯРКИ БЕЗ `\b` И `\w`: в JS они молчат на кириллице (см. CLAUDE.md,
 * «Ловушки»), поэтому границы слов — пробелы и начало/конец строки.
 */

export interface AssistantFastPathResult {
  cards: AssistantCard[];
  /** Короткий текстовый ответ — попадает в историю диалога как реплика помощника. */
  reply: string;
  /** Имя «инструмента» для журнала обращений (AiAssistantAuditLog): быстрый путь читает те же данные, что и модель. */
  tool: string;
  /** Что открыли — id карточки, не телефон и не текст вопроса (журнал хранит факт обращения). */
  argsSummary: string;
  /** 1 — номер оказался у объекта в Корзине: ответ-справка без карточки (пачка 2). */
  trashed?: number;
}

/** Слова-«глаголы» перед номером: «покажи ОБ-88», «найди клиента ПК-5». */
const LEADING_FILLER = /^(?:(?:покажи|показать|найди|найти|открой|открыть|дай|дайте|что\s+за|кто\s+такой|кто\s+это|инфо(?:рмация)?\s+по|карточка|карточку|show|open|find)\s+)+/i;

// Варианты слова «объект» — один список на сервер (ai/propertyObjectWord.ts); «ob» — латиница кода «ob-88».
const PROPERTY_WORDS = `(?:${PROPERTY_OBJECT_STEM}|ob)`;
const PROPERTY_PREFIX = "(?:об|ob)";
const CLIENT_WORDS = "(?:клиент(?:а)?|покупател[ья]|продав(?:ец|ца))";
const CLIENT_PREFIX = "(?:пк|пр|по|кл|pk|pr|po|kl)";
const SEP = "[\\s.\\-–—]*";
const NUMBER = "[№#]?\\s*(\\d{1,9})";

const PROPERTY_CODE_RE = new RegExp(`^(?:${PROPERTY_WORDS}\\s*${SEP}|${PROPERTY_PREFIX}${SEP})${NUMBER}$`, "i");
const CLIENT_CODE_RE = new RegExp(`^(?:${CLIENT_WORDS}\\s*${SEP}|${CLIENT_PREFIX}${SEP})${NUMBER}$`, "i");

/** Телефон целиком: цифры, плюс, пробелы, скобки, дефисы; допускается слово «телефон/номер» впереди. */
const PHONE_ONLY_RE = /^(?:(?:телефон|тел|номер|phone)[\s.:]*)?(\+?[\d\s()\-]{7,22})$/i;
/** Сколько лишних символов вокруг ссылки допустимо: «вот ссылка …» — ещё не вопрос, требующий модели. */
const INSTAGRAM_EXTRA_TEXT_LIMIT = 40;
const MAX_CARDS = 5;

function clean(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[?!.…]+$/u, "")
    .replace(LEADING_FILLER, "")
    .trim();
}

/** «+992 90 123-45-67», «0901234567», «901234567» → «+992901234567»; иначе null. */
export function toCrmPhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("992")) return `+${digits}`;
  if (digits.length === 10 && digits.startsWith("0")) return `+992${digits.slice(1)}`;
  if (digits.length === 9) return `+992${digits}`;
  return null;
}

type Intent =
  | { kind: "property-code"; shortId: number }
  | { kind: "client-code"; shortId: number }
  | { kind: "instagram"; code: string; link: string }
  | { kind: "phone"; phone: string };

/** Разбор фразы в намерение. Экспортирован ради unit-тестов без базы. */
export function parseFastPathIntent(text: string): Intent | null {
  const raw = text.trim();
  if (!raw || raw.length > 300) return null;

  // Один разбор ссылки с find_property и заявкой по ссылке (lib/instagramPostLead.ts).
  const instagramCode = instagramLinkCodes(raw)[0];
  if (instagramCode) {
    const canonical = normalizeInstagramUrl(raw);
    if (!canonical) return null;
    const urlLength = /\S*instagram\.com\/\S*/i.exec(raw)?.[0].length ?? 0;
    if (raw.length - urlLength > INSTAGRAM_EXTRA_TEXT_LIMIT) return null;
    return { kind: "instagram", code: instagramCode, link: raw };
  }

  const phrase = clean(raw);
  const property = PROPERTY_CODE_RE.exec(phrase);
  if (property) {
    const shortId = parseShortCode(property[1]);
    return shortId === null ? null : { kind: "property-code", shortId };
  }
  // "номер 112" means a card; 9+ digits remain a phone, never a guessed UUID.
  const numberedClient = /^(?:(?:клиент(?:а)?|покупател[ья]|продав(?:ец|ца))\s+)?(?:по\s+)?номер(?:у)?\s*[№#]?\s*(\d{1,8})$/i.exec(phrase);
  const client = CLIENT_CODE_RE.exec(phrase) ?? numberedClient;
  if (client) {
    const shortId = parseShortCode(client[1]);
    return shortId === null ? null : { kind: "client-code", shortId };
  }
  const phone = PHONE_ONLY_RE.exec(phrase);
  if (phone) {
    const normalized = toCrmPhone(phone[1]);
    return normalized ? { kind: "phone", phone: normalized } : null;
  }
  return null;
}

const propertyInclude = {
  district: { select: { name: true } },
  assignedAgent: { select: { fullName: true } },
} as const;

function propertyCard(p: {
  id: string;
  shortId: number;
  title: string;
  price: unknown;
  currency: string;
  status: string;
  rooms: number | null;
  areaSqm: unknown;
  district: { name: string } | null;
  assignedAgent: { fullName: string } | null;
}, actor: AssistantActor): AssistantPropertyCard {
  return {
    kind: "property",
    id: p.id,
    code: formatPropertyCode(p.shortId),
    // Название идёт и в ответ, и в подпись кнопки: номер в нём — по праву зрителя (lib/phoneTextMask.ts).
    title: propertyTextFor(p.title, actor),
    price: Number(p.price),
    currency: p.currency === "USD" ? "USD" : "TJS",
    status: p.status,
    district: p.district?.name ?? null,
    rooms: p.rooms,
    areaSqm: Number(p.areaSqm),
    agent: p.assignedAgent?.fullName ?? null,
    href: `/properties/${p.id}`,
  };
}

function clientCard(
  c: {
    id: string;
    shortId: number;
    kind: "BUYER" | "SELLER" | "OTHER";
    fullName: string;
    dualIntent: boolean;
    phone: string;
    status: string;
    acceptedAt: Date | null;
    lastContactAt: Date | null;
    assignedAgent: { fullName: string } | null;
  },
  actor: AssistantActor
): AssistantClientCard {
  const inGroup = actor.surface === "telegram-group";
  return {
    kind: "client",
    id: c.id,
    code: formatClientCode(c.shortId, c.kind),
    // Общая группа: номеров ноль, ни полумаски (блокер ревью 30.11.2026).
    name: inGroup ? hidePhonesCompletely(formatClientName(c)) : clientNamePhoneSafe(formatClientName(c), actor.canViewPhone),
    // Тот же запрет, что в search_clients: непринятая заявка номера не раскрывает даже тому, у кого есть право.
    phone: inGroup ? GROUP_PHONE_PLACEHOLDER : clientPhoneFor(c.phone, actor.canViewPhone && c.acceptedAt !== null),
    agent: c.assignedAgent?.fullName ?? null,
    lastContactAt: c.lastContactAt ? c.lastContactAt.toISOString() : null,
    href: `/clients/${c.id}`,
  };
}

/** Условие видимости клиента — зеркало ownScope/clientUnavailable из runTool (assistant.ts). */
function visibleClientWhere(actor: AssistantActor) {
  const ownScope = actor.canViewAllClients ? undefined : actor.id;
  return {
    deletedAt: null,
    // Агент не видит ЧУЖИХ и ещё НЕ ПРИНЯТЫХ заявок (REST отдаёт ему 404 / скрывает до принятия).
    ...(ownScope ? { assignedAgentId: ownScope, acceptedAt: { not: null } } : {}),
  };
}

const clientInclude = { assignedAgent: { select: { fullName: true } } } as const;

async function findByIntent(intent: Intent, actor: AssistantActor): Promise<AssistantCard[]> {
  switch (intent.kind) {
    case "property-code": {
      const p = await prisma.property.findFirst({
        where: { shortId: intent.shortId, deletedAt: null },
        include: propertyInclude,
      });
      return p ? [propertyCard(p, actor)] : [];
    }
    case "instagram": {
      // Одна дверь с find_property (lib/propertyRefLookup.ts): точный код поста, ролик и фото-посты.
      const ids = await propertyIdsByInstagramLink(intent.link, MAX_CARDS);
      if (ids.length === 0) return [];
      const rows = await prisma.property.findMany({
        where: { id: { in: ids }, deletedAt: null },
        include: propertyInclude,
        orderBy: { createdAt: "desc" },
        take: MAX_CARDS,
      });
      return rows.map((row) => propertyCard(row, actor));
    }
    case "client-code": {
      const rows = await prisma.client.findMany({
        where: { shortId: intent.shortId, ...visibleClientWhere(actor) },
        include: clientInclude,
        orderBy: { id: "asc" },
        take: MAX_CARDS,
      });
      return rows.map((c) => clientCard(c, actor));
    }
    case "phone": {
      // Поиск по номеру — только тому, кому номер виден (см. шапку файла).
      if (!actor.canViewPhone) return [];
      const c = await prisma.client.findFirst({
        where: { phone: intent.phone, ...visibleClientWhere(actor) },
        include: clientInclude,
      });
      return c ? [clientCard(c, actor)] : [];
    }
  }
}

/** Язык ответа быстрого пути: язык разговора сотрудника (assistantLanguage), а не жёсткий русский. */
export type FastPathLanguage = "ru" | "tg";

function replyFor(cards: AssistantCard[], language: FastPathLanguage): string {
  return cards
    .map((card) => {
      if (card.kind === "property") {
        const title = card.title.replace(/[\[\]\r\n]+/g, " ").trim();
        const amount = card.price.toLocaleString("ru-RU");
        const currency = card.currency === "USD" ? "USD" : language === "tg" ? "сомонӣ" : "сомони";
        return language === "tg"
          ? `Ёфтам [${card.code} · ${title}](${card.href}): ${amount} ${currency}.`
          : `Нашла [${card.code} · ${title}](${card.href}): ${amount} ${currency}.`;
      }
      return language === "tg"
        ? `Муштариро ёфтам: [${card.name}](${card.href}) (${card.code}).`
        : `Нашла клиента [${card.name}](${card.href}) (${card.code}).`;
    })
    .join("\n");
}

/**
 * Пробует ответить без модели. null — «это не моё»: фраза не разобрана
 * однозначно, ничего не найдено или у вызвавшего нет доступа; тогда работает
 * обычный путь через Gemini. Бросает только ошибки базы — вызывающий обязан
 * поймать и тоже уйти на обычный путь.
 */
export async function tryAssistantFastPath(
  text: string, actor: AssistantActor, language: FastPathLanguage = "ru",
): Promise<AssistantFastPathResult | null> {
  const intent = parseFastPathIntent(text);
  if (!intent) return null;
  const cards = await findByIntent(intent, actor);
  if (cards.length === 0) {
    if (intent.kind !== "property-code") return null;
    // Номер удалённого объекта: «в Корзине, удалён тогда-то, кем», а не «не нашла» (пачка 2).
    // Та же справка и то же правило Корзины, что у get_property_card/find_property.
    const note = await trashedPropertyNoteFor(String(intent.shortId), trashActorOf(actor), language);
    if (note) {
      return {
        cards: [],
        reply: note,
        tool: "fast_path.property-code",
        argsSummary: JSON.stringify({ shortId: intent.shortId, inTrash: true }),
        trashed: 1,
      };
    }
    return {
      cards: [],
      reply: language === "tg"
        ? `Объекти ОБ-${String(intent.shortId).padStart(6, "0")}-ро дар байни кортҳои дастрас наёфтам.`
        : `Не нашла объект ОБ-${String(intent.shortId).padStart(6, "0")} среди доступных карточек.`,
      tool: "fast_path.property-code",
      argsSummary: JSON.stringify({ shortId: intent.shortId }),
    };
  }
  const first = cards[0];
  return {
    cards,
    reply: replyFor(cards, language) + (cards.length > 1
      ? language === "tg" ? "\nКадом кортро кушоям? Равшан кунед." : "\nУточните, какую карточку открыть."
      : ""),
    tool: `fast_path.${intent.kind}`,
    argsSummary: JSON.stringify(first.kind === "client" ? { clientId: first.id } : { propertyId: first.id }),
  };
}
