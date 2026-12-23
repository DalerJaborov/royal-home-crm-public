import { describe, expect, it } from "vitest";
import { cleanLifeText, maxSimilarity, memoryBlocked, numbersIn, numbersInWords, repeatsOpening, unknownNumbers } from "../src/lib/shabnamLife/checks.js";
import { isForgetMeRequest } from "../src/lib/shabnamLife/memory.js";
import { reactionEmojis } from "../src/lib/shabnamLife/reactions.js";
import { parseLifeDecision, wakeChance } from "../src/lib/shabnamLife/wake.js";

// «Жизнь Шабнам» (29.11.2026): проверки кодом, которые модель не может обойти. Каждая проверена нарочной поломкой:
// число не из сырья, телефон, «ты», повтор начала, здоровье в памяти.

describe("цифры только из того, что ей показали", () => {
  it("числа разбираются, «1 200» — одно число, «7 показов, 5 сделок» — два", () => {
    expect(numbersIn("за неделю 1 200 просмотров")).toEqual(["1200"]);
    expect(numbersIn("7 показов, 5 сделок")).toEqual(["7", "5"]);
    expect(numbersIn("рост 4,5%")).toEqual(["4.5"]);
  });
  it("число, которого нет в сырье, ловится; есть — проходит", () => {
    const shown = "Сегодня: показов 7, звонков 31. Ролик ОБ-55: всего просмотров 900";
    expect(unknownNumbers("Вчера было 7 показов и 900 просмотров у ОБ-55", shown)).toEqual([]);
    expect(unknownNumbers("Было 18 показов", shown)).toEqual(["18"]);
  });
});

describe("чистка её текста", () => {
  it("телефон в группу — никогда", () => {
    expect(cleanLifeText("Позвоните клиенту 93 123 45 67")).toEqual({ blocked: "phone" });
  });
  it("на «ты» не пишет", () => {
    expect(cleanLifeText("Ты молодец сегодня")).toEqual({ blocked: "informal" });
    // «Ты» без местоимения и таджикские повелительные — та же проверка (охота 22.12.2026).
    for (const t of ["Давай, ещё один показ", "Слушай, кофе остыл", "Смотри, какая погода", "Инро бубин, дӯстам"]) expect(cleanLifeText(t), t).toEqual({ blocked: "informal" });
    for (const t of ["Давайте ещё один показ", "Слушайте, кофе остыл", "Смотрите, какая погода"]) expect(cleanLifeText(t), t).toEqual({ text: t });
  });
  it("ссылки не вставляет", () => {
    expect(cleanLifeText("Смотрите https://example.com")).toEqual({ blocked: "link" });
  });
  it("свобода оформления: смайлики и абзацы остаются, длинное тире заменяется", () => {
    const out = cleanLifeText("Дустон, у нас рекорд 🎉🎉\n\nТак держать — вы лучшие 😄");
    expect("text" in out && out.text).toContain("🎉🎉");
    expect("text" in out && out.text).not.toContain("—");
  });
});

describe("не повторяется", () => {
  it("то же начало из трёх слов — повтор, другое — нет", () => {
    const recent = ["Пока вы спали, я разбирала заявки", "Ой, тихо сегодня"];
    expect(repeatsOpening("Пока вы спали, я смотрела ролики", recent)).toBe(true);
    expect(repeatsOpening("Ночью я смотрела ролики", recent)).toBe(false);
  });
  it("похожесть по смыслу: тот же вектор — 1, другой — меньше", () => {
    expect(maxSimilarity([1, 0, 0], [[1, 0, 0]])).toBeCloseTo(1);
    expect(maxSimilarity([1, 0, 0], [[0, 1, 0]])).toBeCloseTo(0);
    expect(maxSimilarity(null, [[1, 0]])).toBe(0);
  });
});

describe("память: чего не запоминает и «забудь меня»", () => {
  it("здоровье, семья, вера, долги — не запоминаются", () => {
    expect(memoryBlocked("Ноза болеет третий день")).toBe(true);
    expect(memoryBlocked("у Тимура развод")).toBe(true);
    expect(memoryBlocked("Ноза пьёт только зелёный чай")).toBe(false);
    // Безобидное с похожими корнями не блокируется: «долго», «умеренная», «народы», «выбор квартиры».
    expect(memoryBlocked("клиент долго ищет двушку по умеренной цене")).toBe(false);
    expect(memoryBlocked("выбор квартиры в Сино, народы любят этот район")).toBe(false);
    expect(memoryBlocked("у него долги перед банком")).toBe(true);
  });
  it("«забудь про меня» по-русски и по-таджикски", () => {
    expect(isForgetMeRequest("забудь про меня")).toBe(true);
    expect(isForgetMeRequest("Забудьте обо мне пожалуйста")).toBe(true);
    expect(isForgetMeRequest("маро фаромӯш кун")).toBe(true);
    expect(isForgetMeRequest("забудь про ОБ-55")).toBe(false);
  });
});

describe("решение модели и пробуждение", () => {
  it("кривой ответ модели — null, форма по умолчанию — текст", () => {
    expect(parseLifeDecision({ action: "shout" })).toBeNull();
    expect(parseLifeDecision({ action: "say", form: "dance", text: "Привет", topic: "", mood: "", why: "" })?.form).toBe("text");
  });
  it("ночной тишины нет, но шанс проснуться ночью меньше", () => {
    const day = wakeChance(new Date("2026-11-29T07:00:00Z")); // 12:00 Душанбе
    const night = wakeChance(new Date("2026-11-29T22:00:00Z")); // 03:00 Душанбе
    expect(night).toBeGreaterThan(0);
    expect(night).toBeLessThan(day);
  });
  it("реакции: эмодзи разбираются, мусор — null", () => {
    expect(reactionEmojis({ chat: { id: -100 }, message_id: 5, user: { id: 7 }, new_reaction: [{ type: "emoji", emoji: "😂" }] })).toEqual(["😂"]);
    expect(reactionEmojis({ foo: 1 })).toBeNull();
  });
});

describe("второе ревью 29.11: цифры только из тел, числа словами, память о семье и здоровье", () => {
  it("метки времени, даты и «Участник NNN» — не источник цифр", () => {
    const feed = "30.11.2026 14:07 Участник 457: всем привет\n2026-11-29 ролик: всего просмотров 900";
    expect(unknownNumbers("Сегодня 7 показов и 30 звонков, 14 клиентов", feed).sort()).toEqual(["14", "30", "7"]);
    expect(unknownNumbers("У ролика уже 900 просмотров", feed)).toEqual([]);
  });
  it("числа словами тоже проверяются", () => {
    expect(numbersInWords("Цена пятьсот тысяч сомони")).toEqual(["500000"]);
    expect(numbersInWords("ярим миллион")).toEqual(["500000"]);
    expect(numbersInWords("панҷ ҳазор")).toEqual(["5000"]);
    expect(unknownNumbers("Было семь показов", "показов 7")).toEqual([]);
    expect(unknownNumbers("Было восемь показов", "показов 7")).toEqual(["8"]);
  });
  it("дети, родители, свадьба, развод, болезни — не в память о человеке; клиентская потребность — пишется", () => {
    for (const t of ["у Тимура родился сын", "дочка пошла в школу", "Фаридун женится", "у брата свадьба", "он разведён", "у неё диабет",
      "депрессия после отпуска", "сломал ногу", "давление скачет", "писари Нозаро хонадор шуд"]) {
      expect(memoryBlocked(t, "person")).toBe(true);
    }
    expect(memoryBlocked("семья с детьми ищет трёшку", "client")).toBe(false);
  });
});

describe("третье ревью 29.11: числа словами в любом падеже, таджикские склейки, метки только в начале строки", () => {
  it("русские числа в косвенных падежах, собирательные, дюжина, полтора, десяток, сотня", () => {
    expect(numbersInWords("больше двадцати звонков")).toEqual(["20"]);
    expect(numbersInWords("около тридцати клиентов")).toEqual(["30"]);
    expect(numbersInWords("семеро клиентов")).toEqual(["7"]);
    expect(numbersInWords("из трёх показов")).toEqual(["3"]);
    expect(numbersInWords("пятерых агентов")).toEqual(["5"]);
    expect(numbersInWords("дюжина заявок")).toEqual(["12"]);
    expect(numbersInWords("полтора миллиона")).toEqual(["1500000"]);
    expect(numbersInWords("десяток объектов")).toEqual(["10"]);
    expect(numbersInWords("сотня просмотров")).toEqual(["100"]);
    expect(numbersInWords("двадцати пяти тысяч")).toEqual(["25000"]);
    expect(numbersInWords("пятисот тысяч")).toEqual(["500000"]);
    expect(numbersInWords("полмиллиона")).toEqual(["500000"]);
    // Один-два — обычная речь; «двух тысяч» — уже данные.
    expect(numbersInWords("двух клиентов")).toEqual([]);
    expect(numbersInWords("двух тысяч")).toEqual(["2000"]);
  });
  it("таджикские составные: «-сад», связка «-у», счётное «-то»", () => {
    expect(numbersInWords("панҷсад ҳазор")).toEqual(["500000"]);
    expect(numbersInWords("бисту панҷ")).toEqual(["25"]);
    expect(numbersInWords("дусаду бист")).toEqual(["220"]);
    expect(numbersInWords("ҳазору панҷсад")).toEqual(["1500"]);
    expect(numbersInWords("панҷто объект")).toEqual(["5"]);
    // «детский сад» — место, а не сто.
    expect(numbersInWords("рядом детский сад")).toEqual([]);
  });
  it("выдуманное число словами ловится, показанное — проходит", () => {
    const shown = "#12 2026-11-29 14:07 Ноза: сегодня 20 звонков";
    expect(unknownNumbers("Больше двадцати звонков сегодня", shown)).toEqual([]);
    expect(unknownNumbers("Около тридцати клиентов", shown)).toEqual(["30"]);
    expect(unknownNumbers("Пятерых агентов похвалили", shown)).toEqual(["5"]);
  });
  it("время ВНУТРИ сообщения — данные; метка строки ленты — нет", () => {
    const feed = "#41 2026-11-29 14:07 Ноза: Показ в 12:30 на Рудаки\n2026-11-29 15:10 [text] Ваш показ скоро";
    expect(unknownNumbers("Напоминаю: показ в 12:30", feed)).toEqual([]);
    expect(unknownNumbers("Уже 14 показов", feed)).toEqual(["14"]);
    expect(unknownNumbers("Было 41 звонок", feed)).toEqual(["41"]);
  });
});

describe("третье ревью 29.11: память — смерть, болезни, родня, вера; рабочие фразы не режутся", () => {
  it("личная память: соседние слова тоже стоп", () => {
    for (const t of ["дедушка скончался", "брат погиб", "падараш мурд", "у неё ковид", "грипп третий день", "простудилась",
      "у отца рак", "аллергия на кошек", "у неё был выкидыш", "сын инвалид", "ходит к психологу", "внук родился",
      "дедушка приехал", "тётя в гостях", "дядя помог", "невестка пришла", "зять купил машину", "ҳамсараш омад",
      "набера дорад", "бобояш омад", "амакаш", "хола омад", "келин омад", "домод омад", "ходит в мечеть", "он мусульманин"]) {
      expect(memoryBlocked(t, "person"), t).toBe(true);
    }
  });
  it("рабочие заметки о клиенте и объекте не режутся", () => {
    for (const t of ["в квартире сломался кондиционер", "давление на цену со стороны продавца", "зарплата 5000, бюджет до 60 000",
      "рядом детский сад и школа", "клиент изменил бюджет", "спокойная улица, тихий двор", "Ислам привёл клиента", "ценовая политика застройщика"]) {
      expect(memoryBlocked(t, "client"), t).toBe(false);
      expect(memoryBlocked(t, "property"), t).toBe(false);
    }
  });
  it("и в рабочей памяти смерть, беременность, вера, долги — стоп", () => {
    for (const t of ["продавец умер, продают наследники", "клиентка беременна", "ходит в мечеть рядом", "продаёт из-за долгов"]) {
      expect(memoryBlocked(t, "client"), t).toBe(true);
    }
  });
});
