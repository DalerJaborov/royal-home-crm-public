/**
 * Единая маска номеров в тексте (lib/phoneTextMask.ts, 30.11.2026).
 * Владелец 29.11.2026: «объекты видит любой, звонить может только тот, кто ведёт объект;
 * номера нету, это будет дырой». Группа — ни одной цифры номера у всех; личка — по праву
 * `properties.viewOwners` (единое правило lib/ownerContact.ts).
 */
import { describe, expect, it } from "vitest";
import {
  GROUP_PHONE_PLACEHOLDER,
  HIDDEN_TEXT,
  PRIVATE_VISIBLE_DIGITS,
  hidePhonesDeep,
  maskPhonesForUnprivileged,
  maskPhonesForViewer,
  maskPhonesInHtmlForViewer,
  propertyTextFor,
  textHasPhone,
} from "../src/lib/phoneTextMask.js";
import { propertyField, plainPropertyField } from "../src/ai/assistant/tools/propertyText.js";
import { sanitizeAssistantReply } from "../src/telegram/assistantReply.js";
import { replyHasPhone } from "../src/telegram/assistantGroupPrivacy.js";
import { publicPropertyDescription, stripPhonesForPublic } from "../src/lib/publicPropertyText.js";

const group = { context: "group", viewerCanSee: true } as const;
const privateNoRight = { context: "private", viewerCanSee: false } as const;
const privateRight = { context: "private", viewerCanSee: true } as const;

/** Сколько цифр номера осталось видно (без чисел, которые в тексте и так были не номером). */
const digits = (s: string) => s.replace(/\D/g, "");

const PHONES = [
  "+992 93 123 45 67",
  "+992931234567",
  "992931234567",
  "992 93 123-45-67",
  "8 (93) 123-45-67",
  "93 123 45 67",
  "931-234-567",
  "931-23-45-67",
  "93.123.45.67",
  "0931234567",
  "881234567",
  "(93) 123 45 67",
  "+7 916 123-45-67",
  "+44 20 7946 0958",
];

describe("группа: номеров ноль", () => {
  for (const phone of PHONES) {
    it(`«${phone}» закрыт целиком`, () => {
      const out = maskPhonesForViewer(`звоните ${phone} Али`, group);
      expect(out).toBe(`звоните ${GROUP_PHONE_PLACEHOLDER} Али`);
    });
  }

  it("право зрителя в группе не учитывается (директор и владелец тоже)", () => {
    expect(maskPhonesForViewer("тел 931234567", { context: "group", viewerCanSee: true })).toBe(`тел ${GROUP_PHONE_PLACEHOLDER}`);
  });

  it("ник и ссылки t.me / wa.me — тоже контакт", () => {
    const out = maskPhonesForViewer("пишите @ali_rent или t.me/ali_rent, wa.me/992931234567", group);
    expect(out).not.toMatch(/ali_rent|992931234567/);
  });
});

describe("реальные тексты объекта", () => {
  const viewerGroup = { surface: "telegram-group", permissions: new Set(["properties.viewOwners"]) };
  const agentPrivate = { surface: "telegram-private", permissions: new Set<string>() };
  const directorPrivate = { surface: "telegram-private", permissions: new Set(["properties.viewOwners"]) };

  it("номер в описании", () => {
    const text = "Срочно! Хозяин уезжает. Звонить: 93 123 45 67 (Фарход), торг.";
    expect(digits(propertyTextFor(text, viewerGroup))).toBe("");
    expect(propertyTextFor(text, agentPrivate)).not.toContain("93 123 45 67");
    expect(propertyTextFor(text, directorPrivate)).toBe(text);
  });

  it("номер в ориентире", () => {
    const text = "напротив школы №12, спросить охранника 919-55-44-33";
    // Слой 1 (30.11.2026): текст с номером в группе — «[текст скрыт]» целиком, не по кускам.
    expect(propertyTextFor(text, viewerGroup)).toBe(HIDDEN_TEXT);
  });

  it("номер в адресе с пробелами и кодом страны", () => {
    const text = "ул. Рудаки 45, кв 12, хозяйка +992 90 777 11 22";
    // Слой 1: без права и в группе — текст целиком скрыт; директору в личке — как есть.
    expect(propertyTextFor(text, agentPrivate)).toBe(HIDDEN_TEXT);
    expect(propertyTextFor(text, viewerGroup)).toBe(HIDDEN_TEXT);
    expect(propertyTextFor(text, directorPrivate)).toBe(text);
  });

  it("номер в названии без пробелов", () => {
    expect(propertyTextFor("3-комн Сино 935554433", viewerGroup)).toBe(HIDDEN_TEXT);
  });

  it("CRM-панель (crm-private) — личка, право решает", () => {
    expect(propertyTextFor("тел 931234567", { surface: "crm-private", permissions: new Set(["properties.viewOwners"]) })).toBe("тел 931234567");
  });

  it("неизвестный канал — как личка без права, номер не открывается", () => {
    expect(propertyTextFor("тел 931234567", {})).not.toContain("931234567");
  });

  it("инструмент: propertyField маскирует до обёртки недоверенного текста", () => {
    const out = propertyField(viewerGroup, "кв. у метро, тел. 93-123-45-67", 200) ?? "";
    expect(out).not.toMatch(/93-123|45-67/);
    expect(out).toContain(HIDDEN_TEXT);
    expect(plainPropertyField({}, "Сино, 931 234 567") ?? "").not.toContain("931 234 567");
  });
});

describe("не номер — не трогаем", () => {
  const keep = [
    "Показ 22.09.2026 14:30",
    "с 2026-11-30 по 01.12.26",
    "Цена 1 200 000 000 сомони",
    "$ 120 000",
    "85 000 USD",
    "ОБ-1234, ОБ-000088",
    "площадь 120 м², этаж 5/9, 3 комнаты",
    "дом 12, кв 45",
    "id 12345678-1234-1234-1234-123456789012",
    "Клиент ветвления показа 1786815047512",
  ];
  for (const text of keep) {
    it(`«${text}»`, () => {
      expect(maskPhonesForViewer(text, group)).toBe(text);
      expect(maskPhonesForViewer(text, privateNoRight)).toBe(text);
    });
  }
});

describe("личка", () => {
  it("с правом — текст как есть", () => {
    expect(maskPhonesForViewer("тел +992 93 123 45 67", privateRight)).toBe("тел +992 93 123 45 67");
  });

  it("без права — маска «кроме середины», в любой записи", () => {
    for (const phone of PHONES) {
      const out = maskPhonesForViewer(`тел ${phone}`, privateNoRight);
      expect(out, phone).not.toBe(`тел ${phone}`);
      expect(out, phone).toContain("•");
    }
  });

  it("короткий международный с плюсом", () => {
    expect(maskPhonesForViewer("+12345678", privateNoRight)).toContain("•");
  });
});

describe("уведомления: широкий разбор, даты целы", () => {
  it("номера без плюса, которые раньше проходили", () => {
    for (const phone of ["881234567", "0881234567", "93 001 24 56", "931-234-567", "88 123 45 67"]) {
      expect(maskPhonesForUnprivileged(`звонить ${phone}`), phone).not.toBe(`звонить ${phone}`);
    }
  });

  it("дата и время рядом не портятся", () => {
    expect(maskPhonesForUnprivileged("Показ 22.09.2026 14:30 — ОБ-88")).toBe("Показ 22.09.2026 14:30 — ОБ-88");
  });
});

describe("HTML Telegram", () => {
  it("теги и id в ссылках не трогаются, текст между ними маскируется", () => {
    const html = '<a href="tg://user?id=123456789012">Али</a>: тел 931234567';
    const out = maskPhonesInHtmlForViewer(html, group);
    expect(out).toContain('href="tg://user?id=123456789012"');
    expect(out).toContain(`тел ${GROUP_PHONE_PLACEHOLDER}`);
  });
});

describe("финальная маска ответа в группе", () => {
  it("sanitizeAssistantReply(…, true) не оставляет ни одной цифры номера (раньше 7 из 9)", () => {
    for (const phone of ["+992930012456", "93 001 24 56", "0931234567", "881234567"]) {
      const out = sanitizeAssistantReply(`Собственник: ${phone}`, true);
      expect(out, phone).toBe(`Собственник: ${GROUP_PHONE_PLACEHOLDER}`);
    }
  });

  it("ссылка на объект, цена и дата в ответе целы", () => {
    const out = sanitizeAssistantReply("[ОБ-88 · Сино](/properties/88): 85 000 USD, показ 22.09.2026", true);
    expect(out).toContain("(/properties/88)");
    expect(out).toContain("85 000 USD");
    expect(out).toContain("22.09.2026");
  });

  it("детектор номера в ответе группы видит и 3-3-3", () => {
    expect(textHasPhone("931 234 567")).toBe(true);
    expect(replyHasPhone("наберите 931 234 567")).toBe(true);
    expect(replyHasPhone("ОБ-88 за 85 000 USD")).toBe(false);
  });
});

// ── Независимое ревью 30.11.2026 ──────────────────────────────────────────────────────────────
describe("ревью 30.11: блокер — полумаска «9312••567» в группе", () => {
  it("уже закрытый наполовину номер закрывается целиком", () => {
    expect(sanitizeAssistantReply("Алишер 9312••567", true)).toBe(`Алишер ${GROUP_PHONE_PLACEHOLDER}`);
    expect(maskPhonesForViewer("Клиент +9929312••567", group)).toBe(`Клиент ${GROUP_PHONE_PLACEHOLDER}`);
    expect(textHasPhone("Алишер 9312••567")).toBe(true);
  });

  it("одни «•» без цифр — не номер (заглушка группы не трогается)", () => {
    expect(maskPhonesForViewer(`тел ${GROUP_PHONE_PLACEHOLDER}`, group)).toBe(`тел ${GROUP_PHONE_PLACEHOLDER}`);
    expect(textHasPhone("t.me/••• и @•••")).toBe(false);
  });

  it("ответ любого инструмента в группе (hidePhonesDeep): ни полумаски, id и ссылки целы", () => {
    const result = { client: "Алишер 9312••567", phone: "+992 93•• 567", id: "a1234567890b", href: "/clients/123456789", list: [{ title: "Сино, тел 931234567" }], n: 931234567 };
    const out = hidePhonesDeep(result) as typeof result;
    expect(out.client).toBe(`Алишер ${GROUP_PHONE_PLACEHOLDER}`);
    expect(out.phone).toBe(GROUP_PHONE_PLACEHOLDER);
    expect(out.list[0].title).toBe(`Сино, тел ${GROUP_PHONE_PLACEHOLDER}`);
    expect(out.id).toBe("a1234567890b");
    expect(out.href).toBe("/clients/123456789");
    expect(out.n).toBe(931234567);
  });
});

describe("ревью 30.11: формы номера, которые проходили", () => {
  const leaks = [
    "93 123\n45 67", // п. 2: перенос строки
    "93 123\r\n45 67",
    "992931234567992931234568", // п. 3: два номера вплотную
    "931234567931234568",
    "931 234 567 сом", // п. 4: номер перед валютой
    "931 234 567 смн",
    "931 234 567 TJS",
    "+992 931 234 567 $",
    "93,123,45,67", // п. 5: разделители
    "93_123_45_67",
    "93*123*45*67",
    "93|123|45|67",
    "93:123:45:67",
    "93~123~45~67",
    "93、123、45、67",
    "93٫123٫45٫67",
    "93،123،45،67",
  ];
  for (const phone of leaks) {
    it(`${JSON.stringify(phone)}: группа — ни одной цифры, личка — не больше трёх`, () => {
      expect(digits(maskPhonesForViewer(`тел ${phone} Али`, group))).toBe("");
      expect(digits(sanitizeAssistantReply(`тел ${phone} Али`, true))).toBe("");
      const priv = maskPhonesForViewer(`тел ${phone} Али`, privateNoRight);
      for (const run of priv.match(/[\d•]+/g) ?? []) expect(digits(run).length, priv).toBeLessThanOrEqual(PRIVATE_VISIBLE_DIGITS);
    });
  }

  it("метка времени из 13 цифр — по-прежнему не номер", () => {
    expect(maskPhonesForViewer("Клиент 1786815047512", group)).toBe("Клиент 1786815047512");
  });
});

describe("ревью 30.11: суммы, диапазоны и цены без валюты — не номер", () => {
  const keep = [
    "Бюджет 450 000 – 600 000 сомони",
    "от 450 000 до 600 000 сом",
    "Цена снижена: 1 200 000 000 сомони",
    "комиссия 3 000 000 сом / 12 000 000 сом",
    "3 561,25 TJS",
    "Показ в 14:30, 15:00",
  ];
  for (const text of keep) {
    it(`«${text}»`, () => {
      expect(maskPhonesForViewer(text, group)).toBe(text);
      expect(maskPhonesForUnprivileged(text)).toBe(text);
      expect(sanitizeAssistantReply(text, true)).toBe(text);
    });
  }
});

describe("переделка 30.11: сумма без валюты и 7+ цифр — закрыта (лучше лишнее, чем утечка)", () => {
  // Номер Сейшел «2 510 123» и Ботсваны «71 123 456» пишутся так же, как цена без валюты, — отличить нельзя.
  for (const text of ["2 510 123", "71 123 456", "2 510 123 - 2 600 456"]) {
    it(`«${text}»`, () => expect(textHasPhone(text)).toBe(true));
  }
  // Ревью 4: КРУГЛАЯ сумма разрядами («450 000», «3 000 000») — деньги: номер на «000» разрядами не пишут,
  // а иначе «1к — 350 000, 2к — 480 000» съедалось как номер.
  for (const text of ["450 000 - 600 000", "комиссия 3 000 000 / 12 000 000"]) {
    it(`«${text}» — круглые суммы, не номер`, () => expect(textHasPhone(text)).toBe(false));
  }
});

describe("ревью 30.11: личка без права — не больше трёх последних цифр", () => {
  for (const phone of PHONES) {
    it(`«${phone}»`, () => {
      const out = maskPhonesForViewer(`тел ${phone}`, privateNoRight);
      const run = out.replace(/^тел /, "");
      expect(digits(run).length, out).toBeLessThanOrEqual(PRIVATE_VISIBLE_DIGITS);
    });
  }
});

describe("ревью 30.11: наружу (страница /l/<токен>, реклама Meta) — номеров ноль", () => {
  it("описание без номера и без заглушки, цена и дата целы", () => {
    const out = publicPropertyDescription("Светлая. Звоните 93 123 45 67 (Фарход), торг. 450 000 сомони, свободна с 01.12.2026", {});
    expect(out).not.toMatch(/93|45 67|•/);
    expect(out).toContain("450 000 сомони");
    expect(out).toContain("01.12.2026");
  });

  it("полумаска, ник и ссылка тоже убраны", () => {
    expect(stripPhonesForPublic("3-комн Сино, тел 9312••567, t.me/ali_rent @ali_rent")).not.toMatch(/\d{3}|•|ali_rent/);
  });
});

describe("ревью 30.11, дыра D: «Жизнь Шабнам» проверяет номер той же маской группы", () => {
  it("hasPhone видит полумаску, перенос строки и номер перед валютой; цену — нет", async () => {
    const { hasPhone } = await import("../src/lib/shabnamLife/checks.js");
    for (const text of ["Алишер 9312••567", "93 123\n45 67", "931 234 567 сом", "пишите @ali_rent"]) expect(hasPhone(text), text).toBe(true);
    expect(hasPhone("ОБ-88 за 450 000 сомони, показ 22.09.2026 14:30")).toBe(false);
  });
});
