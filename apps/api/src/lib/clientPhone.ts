/**
 * Кому виден телефон клиента — одно правило на всю CRM.
 *
 * Решение владельца 07.08.2026: рядовой сотрудник не видит номера клиента ВООБЩЕ,
 * связь идёт только через кнопку «Позвонить» — набирает АТС. Иначе клиента уводили
 * из агентства в личный телефон: разговор не записывался, в хронологии не оставалось
 * следа, а при уходе сотрудника база оставалась в его записной книжке.
 *
 * Почему отдельный файл, а не функция внутри routes/clients.ts, где она жила раньше:
 * правило обходили ВСЕ остальные маршруты. Телефон приходил целиком в календаре,
 * сделках, инбоксе, на главной и в карточке сотрудника — то есть закрытым он был
 * ровно в одном разделе из шести, и это выглядело работающим ограничением. Тот же
 * урок уже был с контактами собственников (см. lib/ownerContact.ts): правило,
 * записанное в одном маршруте, не является правилом.
 *
 * Маска прячет СЕРЕДИНУ номера (`+9929300••456`, владелец 19.11.2026: «укажи всё,
 * кроме середины»): сотруднику нужно узнавать номер на глаз — оператор (93/90/88…)
 * и хвост, — отличать двух Мадин в списке и видеть, что номер вообще есть.
 *
 * Скрыто ДВЕ цифры — решение владельца 19.11.2026 («Сделать 2»), принятое после
 * предупреждения: две цифры — это сто вариантов, их можно перебрать через WhatsApp.
 * Захочется строже — меняется одна константа ниже. Закрытый номер не набирается и
 * не уходит в СМС: `isDialableTajikNumber` и `tajikNationalNumber` маску не принимают.
 */

import { CLIENT_PHONE_MASK_CHAR } from "@royal-home/shared";
import { findPhoneSpans, maskPhonesForUnprivileged, PHONE_SCAN_LIMIT } from "./phoneTextMask.js";

/** Признак руководителя: право видеть чужих клиентов целиком. Роль не годится —
 *  директор может закрыть чужие карточки конкретному сотруднику, и тогда телефоны
 *  всё равно приходили бы открытыми. */
export type CanSeeFullPhone = boolean;

/** Сколько цифр в середине номера закрыто и сколько видно в конце. */
const MASK_HIDDEN_DIGITS = 2;
const MASK_TAIL_DIGITS = 3;

/**
 * ПОЗИЦИИ СЧИТАЮТСЯ ПО ЦИФРАМ, А НЕ ПО ЗНАКАМ (ревью 19.11.2026). Номер в базе
 * лежит «как набрали»: с пробелами, скобками, иногда с подписью после цифр. Счёт
 * по знакам на `+992 931 234 567` закрывал пробел и ОДНУ цифру (десять вариантов
 * вместо ста), а на `+992931234456 Мадина` — две буквы имени, и номер был открыт
 * целиком. Тот же номер в тексте маскировался по чистым цифрам, то есть закрывал
 * другие позиции: две маски накладывались и оставляли десять вариантов.
 *
 * Уже закрытый знак считается занятой позицией цифры — повторная маска ничего не
 * сдвигает и не закрывает лишнего. Разделители и подпись остаются на месте.
 */
export function maskClientPhone(phone: string): string {
  const digitAt: number[] = [];
  for (let i = 0; i < phone.length; i++) {
    const c = phone[i];
    if ((c >= "0" && c <= "9") || c === CLIENT_PHONE_MASK_CHAR) digitAt.push(i);
  }
  // Внутренние номера (1006) и служебные коды — не личные данные клиента.
  if (digitAt.length <= 6) return phone;
  // Символ маски — общий с @royal-home/shared: по нему и сервер, и форма
  // «Изменить клиента» узнаю́т закрытый номер и не принимают его за набранный.
  const hidden = new Set(digitAt.slice(-(MASK_TAIL_DIGITS + MASK_HIDDEN_DIGITS), -MASK_TAIL_DIGITS));
  let out = "";
  for (let i = 0; i < phone.length; i++) out += hidden.has(i) ? CLIENT_PHONE_MASK_CHAR : phone[i];
  return out;
}

/**
 * НОМЕР ВНУТРИ ТЕКСТА: ГДЕ ОН КОНЧАЕТСЯ (19.11.2026, облачный прогон поймал утечку).
 *
 * Разбор текста берёт цепочку цифр с разделителями, а за номером в тексте часто
 * идут ещё цифры: номер и «2 комнаты», имя карточки с меткой времени после номера.
 * Маска «две цифры перед тремя последними» по такой цепочке закрывала чужие цифры
 * в хвосте, а сам номер оставляла открытым целиком. Сдвиг на одну цифру не лучше:
 * в поле закрыты одни две цифры, в тексте соседние, вместе остаётся десять
 * вариантов. Прежняя маска (пять и больше закрытых знаков) этого не замечала.
 *
 * Поэтому маска «кроме середины» ставится только там, где границы номера известны:
 *   · 992 и девять цифр — таджикский, первые двенадцать цифр;
 *   · «+7» и десять цифр — первые одиннадцать;
 *   · ровно девять цифр без плюса или десять с ведущим нулём — местная запись.
 * Хвост после номера: короткий остаётся как есть (это не номер), от семи цифр
 * закрывается целиком (может быть вторым номером). Границы неизвестны — видны
 * только две первые и две последние цифры, остальное закрыто.
 */
export function maskPhoneRun(digits: string, withPlus: boolean): string {
  const sign = withPlus ? "+" : "";
  let phoneLength = 0;
  if (digits.startsWith("992") && digits.length >= 12) phoneLength = 12;
  else if (withPlus && digits.startsWith("7") && digits.length >= 11) phoneLength = 11;
  // Девять цифр — местная запись, только если начинается как таджикский номер (мобильные
  // 5, 7, 8, 9; городские 3 и 4): иначе это может быть короткий городской с приписанными цифрами.
  else if (!withPlus && digits.length === 9 && /^[345789]/.test(digits)) phoneLength = 9;
  else if (!withPlus && digits.length === 10 && digits.startsWith("0")) phoneLength = 10;
  if (phoneLength === 0) {
    // Две первые и две последние: по ним цепочку ещё можно узнать (журнал помощника,
    // имя карточки), а закрытые в поле цифры в них не попадают ни у одной записи —
    // у номера из семи цифр закрыты третья и четвёртая, у длинных — пятая с конца и дальше.
    return sign + digits.slice(0, 2) + CLIENT_PHONE_MASK_CHAR.repeat(Math.max(digits.length - 4, MASK_HIDDEN_DIGITS)) + digits.slice(-2);
  }
  const masked = maskClientPhone(sign + digits.slice(0, phoneLength));
  const rest = digits.slice(phoneLength);
  if (!rest) return masked;
  return `${masked} ${rest.length >= 7 ? CLIENT_PHONE_MASK_CHAR.repeat(rest.length) : rest}`;
}

/** Телефон в том виде, в каком его можно показать этому сотруднику. */
export function clientPhoneFor(phone: string, canSeeFull: CanSeeFullPhone): string {
  return canSeeFull ? phone : maskClientPhone(phone);
}

/**
 * НОМЕР ВНУТРИ ТЕКСТА — ТА ЖЕ УТЕЧКА, ЧТО И ПОЛЕ `phone` (владелец 20.08.2026).
 *
 * Живой случай: агент открыл карточку и увидел «Входящий +992910001003» —
 * маскировка поля `phone` работала как задумано, но номер лежал В ИМЕНИ
 * карточки, которое CRM сама и составила при звонке с незнакомого номера
 * (lib/telephony/incomingCalls.ts и соседи). Правило «агент не видит номер»
 * обходилось не дырой в правиле, а тем, что номер оказался не в том поле.
 *
 * Сами карточки с тех пор заводятся уже с маской в имени (см. те же файлы), но
 * заведённые ДО этого живут в базе с открытым номером — эта функция закрывает
 * их на выдаче, и заодно ловит номер, вписанный в имя руками.
 *
 * ЧТО СЧИТАЕМ НОМЕРОМ — с 30.11.2026 решает ОДИН детектор, lib/phoneTextMask.ts (окно из 40 знаков,
 * 7 цифр, любые разделители и письменности, libphonenumber вторым мнением). Прежние узкие регулярки
 * (ведущий «+», 992 и девять, голые девять с девятки, цепочка из 9+ цифр) обходились приставкой
 * 00/810, редким разделителем и тегом — их больше нет. Здесь остаётся только ВИД маски для CRM
 * («кроме середины», решение владельца 19.11.2026), границы номера дают findPhoneSpans.
 */


/**
 * ССЫЛКИ И НИКИ — ТА ЖЕ ЛАЗЕЙКА, ЧТО И НОМЕР В ТЕКСТЕ (владелец 01.09.2026).
 *
 * Правило «сотрудник не видит контакт клиента в обход АТС» до сих пор ловило
 * только цифры номера. Ссылка t.me/username или wa.me/79161234567, а ник
 * @username в переписке (Telegram/Instagram) проходили насквозь — тот же обход,
 * что уже был с номером, спрятанным не в том поле (см. историю выше в файле),
 * только через другой канал контакта: договориться в обход АТС можно и без
 * цифр. Маскируем по тому же принципу — опознаваемо, что здесь была ссылка или
 * ник, но не сам контакт. Email сюда намеренно НЕ входит — вне задачи.
 *
 * `\b` перед `t.me`/`wa.me` — чтобы не задеть случайную подстроку внутри
 * другого домена вроде «start.me» (там перед «t.me» нет границы слова).
 */
const TG_LINK_RE = /\b(?:https?:\/\/)?(?:t(?:elegram)?\.me)\/(\+?[a-zA-Z0-9_]{3,32})\b/gi;
const WA_LINK_RE = /\b(?:https?:\/\/)?wa\.me\/(\+?\d{6,15})\b/gi;
// Отрицательный lookbehind исключает «@» внутри email (user@domain) — там перед
// «@» стоит буква/цифра/точка локальной части, а у ника перед «@» — пробел,
// начало строки или знак препинания.
const MENTION_RE = /(?<![\w@.])@([a-zA-Z0-9_]{3,32})\b/g;

function maskContactsInText(text: string): string {
  return text
    .replace(TG_LINK_RE, () => `t.me/${CLIENT_PHONE_MASK_CHAR.repeat(5)}`)
    .replace(WA_LINK_RE, (_match, digitsRaw: string) => {
      const digits = digitsRaw.replace(/\D/g, "");
      return `wa.me/${CLIENT_PHONE_MASK_CHAR.repeat(Math.max(digits.length, 6))}`;
    })
    .replace(MENTION_RE, () => `@${CLIENT_PHONE_MASK_CHAR.repeat(5)}`);
}

export function maskPhonesInText(text: string): string {
  return maskPhoneNumbersInText(maskContactsInText(text));
}

/**
 * Только номера, без ников и ссылок — для служебных текстов (журнал ошибок,
 * lib/systemError.ts): там «@аккаунт» и ссылка — это имя НАШЕЙ страницы или
 * сервиса, по которому ищут поломку, а номер клиента — личные данные.
 */
export function maskPhoneNumbersInText(text: string): string {
  // Имя и журнал ошибок: только то, что само похоже на номер — id и метки времени остаются (findPhoneSpans).
  return maskPhoneSpans(text, true);
}

function maskPhoneSpans(text: string, likelyOnly: boolean): string {
  if (!text) return text;
  let out = "";
  let pos = 0;
  for (const span of findPhoneSpans(text, { likelyOnly })) {
    const raw = text.slice(span.start, span.end);
    // Уже закрытый номер («+9929300••456») второй раз не маскируем: маска не сдвигается при повторе.
    if (raw.includes(CLIENT_PHONE_MASK_CHAR)) continue;
    const tags = raw.match(/<[a-zA-Z/!][^<>]{0,300}>/g)?.join("") ?? "";
    out += text.slice(pos, span.start) + maskPhoneRun(span.digits, /^[+＋]/u.test(raw)) + tags;
    pos = span.end;
  }
  // Хвост сверх предела детектора (PHONE_SCAN_LIMIT) — та же маска, что у единой функции.
  return out + (text.length > PHONE_SCAN_LIMIT ? maskPhonesForUnprivileged(text.slice(pos)) : text.slice(pos));
}

/**
 * НОМЕР В ПЕРЕСКАЗЕ — ТА ЖЕ УТЕЧКА, ЧТО И В ПОЛЕ (владелец 30.08.2026).
 *
 * Поле `phone` закрыто маской с 07.08.2026, а клиент между тем диктует номер в
 * переписку или голосом — и он всплывает открытым текстом там, куда правило не
 * заглядывало ни разу: в сводке «Коротко ИИ» (Client.aiInsight), в причине
 * оценки, в хронологии (Interaction.notes), в расшифровке разговора и в его
 * разборе. Право `clients.viewPhone` при этом обходится не дырой в правиле, а
 * тем, что номер лежит не в том поле — ровно как когда-то с именем карточки.
 *
 * Для таких текстов маскируем строже, чем имя: сначала узкий разбор, потом
 * добивка по цепочке из 9+ цифр с разделителями.
 */
export function maskPhonesInFreeText(text: string): string {
  // Детектор один (lib/phoneTextMask.ts); свободный текст — без поблажки имени: любая цепочка от 7 цифр,
  // не похожая на сумму, дату или площадь, закрыта.
  return maskPhoneSpans(maskContactsInText(text), false);
}

/** Свободный текст в том виде, в каком его можно показать этому сотруднику.
 *  null/undefined проходят насквозь — чтобы вызов не обрастал проверками. */
export function phoneSafeText<T extends string | null | undefined>(text: T, canSeeFull: CanSeeFullPhone): T {
  if (canSeeFull || typeof text !== "string") return text;
  return maskPhonesInFreeText(text) as T;
}

/**
 * СВОБОДНЫЙ ТЕКСТ СДЕЛКИ (18.11.2026): заметка, причина отмены, отметка выплаты.
 * Тот же номер «не в том поле», что в заметках клиента. Одна функция для всех
 * мест, где Deal уходит наружу целиком: список «Сделки» и сделки в карточке клиента.
 */
export function dealTextPhoneSafe<
  T extends { notes?: string | null; annulReason?: string | null; realtorPayoutNote?: string | null },
>(deal: T, canSeeFull: CanSeeFullPhone): T {
  if (canSeeFull) return deal;
  const out = { ...deal };
  for (const key of ["notes", "annulReason", "realtorPayoutNote"] as const) {
    if (typeof out[key] === "string") (out as Record<string, unknown>)[key] = maskPhonesInFreeText(out[key] as string);
  }
  return out;
}

/**
 * То же для разбора звонка (Interaction.callAnalysis) — это Json-колонка, номер
 * может лежать в любой её строке (совет агенту, цитата возражения). Обходим
 * дерево целиком: перечислять поля значило бы завести второе место, где можно
 * забыть про новое.
 */
export function maskPhonesDeep(value: unknown, canSeeFull: CanSeeFullPhone): unknown {
  if (canSeeFull || value === null || value === undefined) return value;
  if (typeof value === "string") return maskPhonesInFreeText(value);
  if (Array.isArray(value)) return value.map((item) => maskPhonesDeep(item, canSeeFull));
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskPhonesDeep(v, canSeeFull)])
    );
  }
  return value;
}

/** Имя клиента в том виде, в каком его можно показать этому сотруднику: без
 *  номера телефона внутри, если права на номер нет. */
export function clientNamePhoneSafe(fullName: string, canSeeFull: CanSeeFullPhone): string {
  return canSeeFull ? fullName : maskPhonesInText(fullName);
}

/**
 * Применяет правило к вложенному клиенту в любой сущности — задаче календаря,
 * сделке, диалогу, строке дашборда. Возвращает новый объект, исходный не меняется.
 *
 * Работает и когда клиента нет (задача без клиента, диалог без карточки) — в таких
 * местах раньше приходилось писать проверку на null у каждого вызова.
 *
 * ИМЯ ЗАКРЫВАЕТСЯ ЗДЕСЬ ЖЕ, А НЕ ОТДЕЛЬНОЙ СТРОКОЙ В КАЖДОМ МАРШРУТЕ (22.09.2026).
 * Номер внутри `fullName` — та же утечка, что и поле `phone` (разбор в шапке
 * clientNamePhoneSafe ниже): карточку незнакомого звонившего CRM заводила с
 * ОТКРЫТЫМ номером в имени. Карточка клиента это учитывает (presentClient), а
 * вложенный клиент — нет: календарь (`GET /calendar/tasks`, до 500 задач) и
 * Главная отдавали `phone` замаскированным и тут же `fullName` вида
 * «Входящий +992910001003» рядом. Право `clients.viewPhone` обходилось не дырой в
 * правиле, а тем, что номер лежал в соседнем поле — ровно тот случай, ради
 * которого весь этот файл и заведён.
 *
 * Поля необязательны: вызов, выбравший только `fullName` (лента активности) или
 * только `phone`, проходит через ту же точку, а не заводит себе вторую.
 */
export function withMaskedClient<
  T extends { client?: { phone?: string; fullName?: string } | null } | null | undefined,
>(entity: T, canSeeFull: CanSeeFullPhone): T {
  if (!entity || canSeeFull || !entity.client) return entity;
  const { phone, fullName } = entity.client;
  return {
    ...entity,
    client: {
      ...entity.client,
      ...(typeof phone === "string" ? { phone: maskClientPhone(phone) } : {}),
      ...(typeof fullName === "string" ? { fullName: clientNamePhoneSafe(fullName, false) } : {}),
    },
  };
}
