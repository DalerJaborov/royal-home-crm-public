/**
 * МОЖНО ЛИ НАБРАТЬ НОМЕР: ОДНО ПРАВИЛО — ОДНО МЕСТО.
 *
 * Это правило было написано дважды, и стороны отвечают на него по разным
 * поводам: сервер решает, ЗВОНИТЬ ли (`lib/telephony/ariClient.ts`), сайт
 * решает, показывать ли КНОПКУ звонка (`lib/phone.ts`). Именно поэтому
 * расхождение здесь особенно неприятно: разойдутся — агент видит кнопку,
 * жмёт, а звонок не уходит, и выглядит это как поломка телефонии, а не как
 * разная проверка номера.
 */

import { CLIENT_PHONE_MASK_CHAR, isMaskedClientPhone } from "./maskContacts.js";

/** Только цифры: набирают их, а не скобки, пробелы и плюс. */
export function phoneDigits(phone: string): string {
  return String(phone ?? "").replace(/\D/g, "");
}

/**
 * Три формы таджикского номера, которые станция умеет набрать:
 *   992 XX XXX XX XX — двенадцать цифр с кодом страны;
 *   0 XX XXX XX XX   — десять цифр с ведущим нулём (местная запись);
 *   XX XXX XX XX     — девять цифр без всего.
 */
export function isDialableTajikNumber(phone: string): boolean {
  // Закрытый маской номер не набирается никогда (tajikNationalNumber маску не принимает). Без этого
  // `+791612••567` (иностранный, скрыты две цифры) давал ровно девять цифр и сходил за местный.
  // Одно правило с карточкой (24.12.2026): что карточка принимает как таджикский номер, то станция и набирает.
  return tajikNationalNumber(phone) !== null;
}

/**
 * Девять национальных цифр таджикского номера (без 992 и без ведущего нуля) или
 * null, если запись не из трёх форм выше. Одно место, где номер раскладывается:
 * провайдер СМС (`apps/api/src/lib/sms/phone.ts`) собирает из него 992XXXXXXXXX.
 */
export function tajikNationalNumber(phone: string | null | undefined): string | null {
  if (isMaskedClientPhone(phone ?? "")) return null;
  const digits = phoneDigits(phone ?? "");
  if (!digits) return null;
  // Та же нормализация, что при сохранении карточки (normalizePhoneDigits): «+992 0 …», «00992 …», «0 …».
  const full = phoneDigits(normalizePhoneDigits(digits));
  if (full.length !== 12 || !full.startsWith("992")) return null;
  // Первую цифру не проверяем: коды операторов меняются (у MegaFon есть код на «0»), закрыта только длина.
  return full.slice(3);
}

/**
 * Таджикский номер в едином виде `+992XXXXXXXXX` или null. Только целые записи (tajikNationalNumber и
 * «992 0 …»), а не «последние девять цифр»: хвост от «+992» с восемью цифрами захватывал цифру кода
 * страны и превращался в чужой живой номер (24.12.2026). Первую цифру не проверяем — коды операторов меняются.
 */
export function tajikPhoneOrNull(phone: string | null | undefined): string | null {
  const national = tajikNationalNumber(phone);
  return national ? `+992${national}` : null;
}

/**
 * Мобильный ли таджикский номер: СМС доставляется только на него (городские
 * 37/44/3xx СМС не принимают, деньги за такое СМС уходят впустую). Мобильные коды
 * Таджикистана начинаются на 5, 7, 8, 9 (50/55, 70/77/78, 80/87/88, 90-93/98/99).
 * ОЦЕНКА по плану нумерации, не по списку оператора: ошибка в сторону «не слать»
 * стоит одной СМС, ошибка в сторону «слать» — 0,045 сомони.
 */
export function isTajikMobileNumber(phone: string | null | undefined): boolean {
  const national = tajikNationalNumber(phone);
  return national !== null && /^[5789]/.test(national);
}

/**
 * ИНОСТРАННЫЙ ЛИ НОМЕР (17.11.2026, «53 „не ответил“ — 0 звонков»).
 *
 * Станция агентства набирает только Таджикистан: единственный исходящий маршрут
 * FreePBX (`outrt-1`, шаблон `_.`) отдаёт транку цифры как есть, и номер
 * `79•••••••84` уходит оператору без международного выхода. Журнал станции:
 * все такие вызовы — NO ANSWER за 0 секунд и сразу «номер не обслуживается».
 * CRM при этом писала клиенту «не ответил», хотя его телефон не звонил ни разу.
 *
 * Понимает и закрытый номер (`+791612••567` — у смотрящего нет права видеть цифры):
 * маска оставляет начало номера (всё, кроме двух цифр середины и трёх последних), и «+» без 992 в начале — это другая страна.
 * Закрытый номер без «+» по маске не опознать — тогда «не знаем» (false), и
 * решает сервер, у которого есть настоящие цифры.
 */
export function isForeignPhone(phone: string | null | undefined): boolean {
  const raw = String(phone ?? "").trim();
  if (!raw) return false;
  if (isMaskedClientPhone(raw)) {
    const head = raw.split(CLIENT_PHONE_MASK_CHAR)[0] ?? "";
    const headDigits = phoneDigits(head);
    // У короткой записи голова до маски может оказаться короче кода страны («+99»): это
    // начало таджикского кода, не другая страна. Иностранным считаем только голову,
    // которая уже разошлась с 992 (ложный отказ хуже недозвона).
    return head.trimStart().startsWith("+") && headDigits.length > 0 && !"992".startsWith(headDigits) && !headDigits.startsWith("992");
  }
  if (isDialableTajikNumber(raw)) return false;
  const digits = phoneDigits(raw);
  // Десять и больше цифр в не таджикской записи — код другой страны (`7…`, `1…`,
  // российское `8…`, международный выход `00…`). Короче — не «заграница», а
  // обрывок. Начинается с 992 или с одиночного 0, но длина не та — это таджикский
  // номер с опечаткой, а не иностранный: о нём другая ошибка.
  if (digits.length < 10) return false;
  if (digits.startsWith("992")) return false;
  if (digits.startsWith("0") && !digits.startsWith("00")) return false;
  return true;
}

/**
 * ЦИФРЫ НОМЕРА → ПОЛНЫЙ МЕЖДУНАРОДНЫЙ ВИД (перенесено сюда из apps/api/src/lib/shared/phoneText.ts
 * 24.12.2026 без смены поведения: им же пользуется правило «можно ли позвонить» ниже, а оно нужно и
 * сайту, и схемам). Девять цифр — местный таджикский; «0» + девять — местный набор; «8» + десять —
 * российская запись; «992 0» + девять — код страны и местный ноль сразу; «00» — международный выход
 * вместо «+», проверяется последним (у MegaFon есть код «01», см. историю в phoneText.ts).
 */
export function normalizePhoneDigits(digits: string): string {
  if (digits.length === 9) return `+992${digits}`;
  if (digits.length === 10 && digits.startsWith("0")) return `+992${digits.slice(1)}`;
  if (digits.length === 11 && digits.startsWith("8")) return `+7${digits.slice(1)}`;
  if (digits.length === 13 && digits.startsWith("9920")) return `+992${digits.slice(4)}`;
  if (digits.length > 2 && digits.startsWith("00")) return normalizePhoneDigits(digits.slice(2));
  return `+${digits}`;
}

/**
 * ОДНО ПРАВИЛО «ПО ЭТОМУ НОМЕРУ МОЖНО ПОЗВОНИТЬ» ДЛЯ НОМЕРА КЛИЕНТА (24.12.2026, класс «+992 и восемь
 * цифр»). Живой случай: клиент Instagram написал «+992» и восемь цифр вместо девяти; разбор принял
 * это за «любой международный номер с плюсом», бот ответил «номер получил», карточка завелась с
 * номером, по которому нельзя дозвониться, и агенты пять раз за одиннадцать дней звонили в никуда.
 *
 * Проверяется ТОЛЬКО длина, не первая цифра (коды операторов меняются, владелец 03.09.2026):
 *  - Таджикистан (992) — ровно девять цифр после кода, план нумерации закрытый;
 *  - другая страна — 10–15 цифр вместе с кодом (E.164); точнее чужой план мы не знаем.
 * Запись приводится к полному виду тем же normalizePhoneDigits, что и при сохранении.
 */
export function isPlausibleClientPhone(phone: string | null | undefined): boolean {
  return phoneDigitProblem(phone) === null;
}

/** Что не так с длиной номера. `tajik` — это таджикский номер (992, местная запись), и счёт идёт
 *  по девяти цифрам после кода; иначе — по всему номеру вместе с кодом страны. */
export interface PhoneDigitProblem {
  kind: "short" | "long";
  tajik: boolean;
  /** Сколько цифр насчитали (у таджикского — без 992). */
  digits: number;
  /** Сколько не хватает / сколько лишних (у иностранного — до 10 / сверх 15). */
  off: number;
}

/**
 * null — длина номера в порядке; иначе — что именно не так. Пустой номер и номер, закрытый маской,
 * здесь не судим (null): пустого нет, а у закрытого цифры видит только сервер.
 */
export function phoneDigitProblem(phone: string | null | undefined): PhoneDigitProblem | null {
  const raw = String(phone ?? "").trim();
  if (!raw || isMaskedClientPhone(raw)) return null;
  const digits = phoneDigits(raw);
  if (!digits) return null;
  // Десять цифр без «+» и без «00», не с нуля: у иностранного номера здесь нет кода страны (российское
  // «916 …» без 7 сохранилось бы как «+916…» — чужая страна), а таджикский — с лишней цифрой. Уточнить у
  // клиента дешевле, чем сохранить номер, по которому не дозвониться. «7…»/«8…» из 11 цифр сюда не попадают.
  if (!raw.startsWith("+") && !digits.startsWith("00") && digits.length === TJ_NATIONAL_LENGTH + 1 && !digits.startsWith("0")) {
    return { kind: "long", tajik: true, digits: digits.length, off: 1 };
  }
  const full = phoneDigits(normalizePhoneDigits(digits));
  if (full.startsWith("992")) {
    const national = full.length - 3;
    if (national === TJ_NATIONAL_LENGTH) return null;
    return national < TJ_NATIONAL_LENGTH
      ? { kind: "short", tajik: true, digits: national, off: TJ_NATIONAL_LENGTH - national }
      : { kind: "long", tajik: true, digits: national, off: national - TJ_NATIONAL_LENGTH };
  }
  // Семь-восемь цифр без кода страны и без «+» — местный номер без одной-двух цифр: тоже таджикский счёт.
  // Короче — не номер вовсе, а обрывок (о нём общий текст «номер записан неверно»).
  if (!raw.startsWith("+") && !raw.startsWith("00") && digits.length < TJ_NATIONAL_LENGTH && digits.length >= TJ_NATIONAL_LENGTH - 2) {
    return { kind: "short", tajik: true, digits: digits.length, off: TJ_NATIONAL_LENGTH - digits.length };
  }
  if (full.length < 10) return { kind: "short", tajik: false, digits: full.length, off: 10 - full.length };
  if (full.length > 15) return { kind: "long", tajik: false, digits: full.length, off: full.length - 15 };
  return null;
}

/** Девять цифр таджикского номера без кода страны. */
const TJ_NATIONAL_LENGTH = 9;

function digitsWord(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "цифры";
  return "цифр";
}

/**
 * ЧТО НЕ ТАК С НОМЕРОМ — ОДНОЙ СТРОКОЙ ДЛЯ СОТРУДНИКА (карточка у кнопки «Позвонить», отказ звонка,
 * сообщение формы). Бытовыми словами, без «формата» и «E.164». null — с длиной всё в порядке.
 */
export function phoneDigitProblemText(phone: string | null | undefined): string | null {
  const p = phoneDigitProblem(phone);
  if (!p) return null;
  if (p.tajik) {
    return p.kind === "short"
      ? `В номере не хватает ${p.off === 1 ? "одной цифры" : `${p.off} ${digitsWord(p.off)}`}, уточните у клиента`
      : `В номере ${p.off === 1 ? "лишняя цифра" : `лишние цифры (${p.off})`}, уточните у клиента`;
  }
  return p.kind === "short" ? "В номере не хватает цифр, уточните у клиента" : "В номере лишние цифры, уточните у клиента";
}

/** Сообщение формы, когда номер не прошёл проверку длины (карточка клиента, запасной номер). */
export function phoneDigitProblemFormError(phone: string | null | undefined): string {
  const p = phoneDigitProblem(phone);
  if (p?.tajik) {
    return p.kind === "short"
      ? `В номере не хватает ${p.off === 1 ? "одной цифры" : `${p.off} ${digitsWord(p.off)}`}: у таджикского номера 9 цифр после +992`
      : `В номере ${p.off === 1 ? "лишняя цифра" : "лишние цифры"}: у таджикского номера 9 цифр после +992`;
  }
  return "Введите корректный номер телефона";
}

/** Иностранный номер: что сказать сотруднику вместо звонка. Один текст на сервер и сайт. */
export const FOREIGN_PHONE_CALL_ERROR =
  "Номер не таджикский: станция агентства звонит только по Таджикистану. Напишите клиенту в чате (WhatsApp, Instagram) или попросите таджикский номер.";

/** Номер записан неверно (не таджикская запись и не похож на иностранный). */
export const INVALID_PHONE_CALL_ERROR = "Номер записан неверно — станция не сможет его набрать. Исправьте номер в карточке клиента.";

/**
 * ОДНА ДВЕРЬ «МОЖНО ЛИ ЗВОНИТЬ НА ЭТОТ НОМЕР КЛИЕНТА»: null — можно, строка —
 * почему нельзя (её и показывать сотруднику). Звонок, который станция заведомо не
 * наберёт, не заводится вовсе: иначе он кончается исходом «клиент не ответил»,
 * задачами «перезвонить» и переводом клиента в «не отвечает» без единого гудка.
 */
export function stationDialRefusal(phone: string | null | undefined): string | null {
  const raw = String(phone ?? "");
  if (isDialableTajikNumber(raw)) return null;
  if (isForeignPhone(raw)) return FOREIGN_PHONE_CALL_ERROR;
  // Таджикский номер с неверным числом цифр (+992 и восемь цифр, 24.12.2026): прямо сказать, чего не
  // хватает, а не «номер не таджикский» — иначе агент ищет клиенту WhatsApp вместо того, чтобы спросить номер.
  if (!phoneDigitProblem(raw)?.tajik) return INVALID_PHONE_CALL_ERROR;
  const why = notDialableReasonShort(raw);
  return `${why.charAt(0).toUpperCase()}${why.slice(1)}, станция его не наберёт. Уточните номер у клиента в переписке и исправьте карточку.`;
}

/**
 * ПОЧЕМУ CRM НЕ НАБИРАЕТ НОМЕР — КОРОТКО, ДЛЯ ЗАМЕТОК И УВЕДОМЛЕНИЙ («номер не таджикский» /
 * «в номере не хватает одной цифры»). Раньше любой ненабираемый номер назывался «не таджикским»,
 * и про «+992» с недостающей цифрой хронология писала «номер не таджикский» (живой случай 24.12.2026).
 */
export function notDialableReasonShort(phone: string | null | undefined): string {
  const p = phoneDigitProblem(phone);
  if (p?.tajik) {
    return p.kind === "short"
      ? `в номере не хватает ${p.off === 1 ? "одной цифры" : `${p.off} ${digitsWord(p.off)}`}`
      : `в номере ${p.off === 1 ? "лишняя цифра" : "лишние цифры"}`;
  }
  return isForeignPhone(phone) ? "номер не таджикский" : "номер записан неверно";
}

/**
 * ЕДИНЫЙ ВИД НОМЕРА СОТРУДНИКА В БАЗЕ (23.11.2026): `+992XXXXXXXXX`.
 *
 * Номер — логин входа по СМС (`Agent.phone`, @unique), и искать его `phoneCandidates` в
 * `routes/auth.ts` должен по одной записи. Раньше сохранялось как ввели: у двух новых
 * сотрудников легло `97XXXXXXX`, они вписали «+992 97…», учётка не нашлась, СМС не ушла.
 *
 * Таджикский номер в любой из трёх записей (`tajikNationalNumber`) приводится к
 * `+992` + девять цифр. Иностранный остаётся как введён (обрезан по краям): так уже
 * допускалось, СМС на него просто не идёт. Остальное (обрывок, закрытый маской номер,
 * таджикский с опечаткой в длине) — null: сохранять такое нельзя.
 */
export function normalizeStaffPhone(phone: string | null | undefined): string | null {
  const raw = String(phone ?? "").trim();
  if (!raw) return null;
  const national = staffNationalNumber(raw);
  if (national) return `+992${national}`;
  return isForeignPhone(raw) ? raw : null;
}

/**
 * ДЕВЯТЬ ЦИФР НОМЕРА СОТРУДНИКА, КАК ЕГО НАБИРАЮТ ЛЮДИ (24.12.2026, «сотрудника с таким номером не нашла»).
 *
 * К трём формам tajikNationalNumber добавлены две, которые пишут руками и в которых нет другого смысла:
 *   00 992 XX XXX XX XX — международный выход «00» вместо «+»;
 *   +992 0XX XXX XX XX  — местный ноль, оставленный после кода страны.
 * Одно место для заведения (normalizeStaffPhone), поиска учётки (staffPhoneLookupForms) и поиска Шабнам
 * (lib/agentNameLookup.ts findStaffByPhone): что принимает заведение, то находит и поиск.
 * Номера клиентов этим не разбираются: для них «00…» — по-прежнему чужая страна (isForeignPhone).
 */
export function staffNationalNumber(phone: string | null | undefined): string | null {
  const direct = tajikNationalNumber(phone);
  if (direct) return direct;
  if (isMaskedClientPhone(phone ?? "")) return null;
  const digits = phoneDigits(phone ?? "");
  if (digits.length === 14 && digits.startsWith("00992")) return digits.slice(5);
  if (digits.length === 13 && digits.startsWith("9920")) return digits.slice(4);
  if (digits.length === 15 && digits.startsWith("009920")) return digits.slice(6);
  return null;
}

/**
 * Все записи, в которых один и тот же номер сотрудника мог лечь в базу: «как ввели»,
 * `+992N`, `992N`, `0N` и голые девять цифр. Единственный источник для поиска учётки
 * по номеру (вход по СМС, проверка занятости, звонок сотрудника) — закрывает и уже
 * записанные кривые номера, пока их не привели к одному виду.
 */
export function staffPhoneLookupForms(phone: string | null | undefined): string[] {
  const raw = String(phone ?? "").trim();
  if (!raw) return [];
  const national = staffNationalNumber(raw);
  // «00992N» — так до 24.12.2026 ложился номер, набранный с «00» (считался иностранным и сохранялся как ввели).
  const forms = national ? [`+992${national}`, `992${national}`, national, `0${national}`, `00992${national}`] : [];
  return [...new Set([raw, ...forms])];
}
