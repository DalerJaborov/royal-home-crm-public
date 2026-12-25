import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { trashReturnVerdict } from "../src/lib/trashReturn.js";
import { isEmptyCustomerMessage } from "../src/lib/customerContentfulMessage.js";
import { looksLikeNoContactComplaint } from "../src/ai/complaintGuard.js";
import { customerComplainsNoContact } from "../src/ai/customerAskSignals.js";
import { isOptOutMessage } from "../src/lib/optOutPhrases.js";

/**
 * КЛИЕНТ ИЗ КОРЗИНЫ НАПИСАЛ СНОВА: КОГДА КАРТОЧКУ ВОЗВРАЩАТЬ (24.12.2026, поток P2). Чистые правила: отказ, «ок» и
 * смайлик карточку не возвращают; удалённый как не клиент возвращается только словами о покупке или продаже.
 */
describe("trashReturnVerdict", () => {
  it("содержательное сообщение обычного клиента — вернуть", () => {
    expect(trashReturnVerdict(["Здравствуйте, квартира ещё продаётся?"], "client")).toBe("return");
    expect(trashReturnVerdict(["Салом, хона ҳоло ҳаст?"], "client")).toBe("return");
  });

  it("«ок», смайлик, «спасибо» — не возвращать", () => {
    for (const text of ["ок", "👍", "Спасибо", "Рахмат", "хорошо", "..."]) {
      expect(trashReturnVerdict([text], "client"), text).toBe("empty");
    }
  });

  it("«не пишите мне» — не возвращать, даже рядом с другими словами", () => {
    expect(trashReturnVerdict(["Не пишите мне больше"], "client")).toBe("opt_out");
    expect(trashReturnVerdict(["Здравствуйте", "Не пишите мне больше"], "client")).toBe("opt_out");
  });

  it("отказ, а потом клиент сам вернулся к делу — вернуть", () => {
    expect(trashReturnVerdict(["Не пишите мне больше", "Передумал, пишите. Хочу купить квартиру"], "client")).toBe("return");
  });

  it("прощание с делом («уже купил») — не возвращать", () => {
    expect(trashReturnVerdict(["Уже купил, не актуально"], "client")).not.toBe("return");
  });

  it("удалён как не клиент — только слова о покупке или продаже", () => {
    expect(trashReturnVerdict(["Вы набираете сотрудников?"], "non_client")).toBe("not_business");
    expect(trashReturnVerdict(["Хочу купить квартиру в центре"], "non_client")).toBe("return");
  });

  it("тестовая карточка не возвращается никогда", () => {
    expect(trashReturnVerdict(["Хочу купить квартиру"], "test")).toBe("test_card");
  });
});

describe("trashReturnVerdict: ревью 24.12", () => {
  it("убрана без заявки (причину не знаем): реклама и «вы звонили?» — спросить руководство, слова о покупке — вернуть", () => {
    expect(trashReturnVerdict(["Скидки на рекламу, продвижение"], "unknown")).toBe("ask_unclear");
    expect(trashReturnVerdict(["Здравствуйте, вы звонили?"], "unknown")).toBe("ask_unclear");
    expect(trashReturnVerdict(["Хочу купить квартиру"], "unknown")).toBe("return");
  });
  it("«нет» — тишина, «кто это?» — спросить руководство", () => {
    for (const text of ["нет", "Нет.", "неа"]) expect(trashReturnVerdict([text], "client"), text).toBe("empty");
    for (const text of ["Кто это?", "кто вы", "Шумо кӣ?", "Откуда у вас мой номер?"]) expect(trashReturnVerdict([text], "client"), text).toBe("ask_unclear");
  });
  it("«Отпишитесь от меня» — отказ; голое «отпишитесь» значит «ответьте» — не отказ", () => {
    expect(trashReturnVerdict(["Отпишитесь от меня"], "client")).toBe("opt_out");
    for (const text of ["Отпишитесь", "Отпишитесь, пожалуйста", "Спасибо, отпишитесь", "Ок отпишитесь"]) expect(isOptOutMessage(text), text).toBe(false);
    expect(isOptOutMessage("Отпишитесь от меня пожалуйста")).toBe(true);
    expect(isOptOutMessage("отпишитесь мне")).toBe(false);
    expect(isOptOutMessage("Отпишитесь, как будет информация по квартире")).toBe(false);
  });
  it("дубль, «ошиблись номером», второй возврат — спросить руководство даже со словами о покупке", () => {
    expect(trashReturnVerdict(["Хочу купить квартиру"], "mismatch")).toBe("ask_mismatch");
    expect(trashReturnVerdict(["Хочу купить квартиру"], "returned_before")).toBe("ask_returned_before");
  });
  it("голосовое, фото, видео, файл без текста — спросить; наклейка — ничего; «не клиент» с фото — тишина", () => {
    for (const kind of ["audio", "image", "video", "document"]) expect(trashReturnVerdict([""], "client", [kind]), kind).toBe("ask_media");
    expect(trashReturnVerdict([""], "client", ["unknown"])).toBe("empty");
    expect(trashReturnVerdict([""], "non_client", ["image"])).toBe("empty");
  });
});

describe("isEmptyCustomerMessage", () => {
  it("пустое — без слов о деле", () => {
    for (const text of ["ок", "Ok", "👍👍", "Спасибо!", "Ташаккур", "Хорошо, жду"]) expect(isEmptyCustomerMessage(text), text).toBe(true);
  });
  it("содержательное — вопрос или слово о деле", () => {
    for (const text of ["Спасибо, а сколько стоит квартира?", "Когда можно посмотреть?", "Перезвоните мне", "Нарх чанд аст?"]) {
      expect(isEmptyCustomerMessage(text), text).toBe(false);
    }
  });
});

describe("«тамос нагирифт»: первое лицо — не жалоба (ревью PR 642)", () => {
  it("«ман тамос нагирифтам» — клиент о себе", () => {
    for (const text of ["Ман тамос нагирифтам", "Мо тамоз нагирифтем", "man tamos nagiriftam", "Ман тамос нагирифтаам",
      "Мо тамос нагирифтаем", "man tamos nagiriftaam"]) {
      expect(looksLikeNoContactComplaint(text), text).toBe(false);
      expect(customerComplainsNoContact(text), text).toBe(false);
    }
  });
  it("«тамос нагирифтед / нагирифтанд / нагирифт» — жалоба, как раньше", () => {
    for (const text of ["Ҳанӯз тамос нагирифтед", "Тамоз нагирифт", "Касе тамос нагирифтанд", "hanuz tamos nagiriftand",
      "Шумо тамос нагирифтаед"]) {
      expect(looksLikeNoContactComplaint(text), text).toBe(true);
    }
    // Вторая дверь «специалист не связался» — то же первое лицо (тот же класс).
    expect(looksLikeNoContactComplaint("мутахассис тамос нагирифт")).toBe(true);
    expect(looksLikeNoContactComplaint("мутахассис тамос нагирифтам")).toBe(false);
  });
});

describe("сторож: из Корзины карточку возвращает одна дверь", () => {
  /** Кто снимает отметку «в Корзине» (`deletedById: null`). Объекты — свои двери; старый путь заявки (intake.ts) —
   *  наследие, его возврат клиента идёт мимо ядра. Новый файл здесь — второй путь возврата без проверок двери
   *  lib/restoreClient.ts (живой дубль, уволенный агент, очередь): зовите её (с клиентом — lib/trashReturn.ts). */
  const ALLOWED = new Set(["lib/restoreClient.ts", "services/leads/intake.ts", "lib/trashProperty.ts", "routes/siteNotifications.ts",
    // 26.12.2026: возврат объекта при отказе от удаления с сайта записывается вместе с подтверждением публикации.
    "lib/siteSync.ts"]);
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
    });
  }
  it("`deletedById: null` — только в известных дверях", () => {
    const root = join(import.meta.dirname, "../src");
    const writers = files(root).filter((path) => readFileSync(path, "utf8").includes("deletedById: null"))
      .map((path) => relative(root, path).replaceAll("\\", "/"));
    expect(writers.filter((path) => !ALLOWED.has(path))).toEqual([]);
    expect(writers).toContain("lib/restoreClient.ts");
  });
  it("возврат объекта через публикацию зовёт только разбор уведомлений сайта", () => {
    const root = join(import.meta.dirname, "../src");
    const callers = files(root).filter((path) => !path.endsWith("siteSync.ts") && /syncPropertiesToSite\([^;]*"restore"/.test(readFileSync(path, "utf8")))
      .map((path) => relative(root, path).replaceAll("\\", "/"));
    expect(callers).toEqual(["routes/siteNotifications.ts"]);
  });
});
