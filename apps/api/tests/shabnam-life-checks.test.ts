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
