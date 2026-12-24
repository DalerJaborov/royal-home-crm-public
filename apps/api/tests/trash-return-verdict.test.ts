import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { trashReturnVerdict } from "../src/lib/trashReturn.js";
import { isEmptyCustomerMessage } from "../src/lib/customerContentfulMessage.js";
import { looksLikeNoContactComplaint } from "../src/ai/complaintGuard.js";
import { customerComplainsNoContact } from "../src/ai/customerAskSignals.js";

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
    for (const text of ["Ман тамос нагирифтам", "Мо тамоз нагирифтем", "man tamos nagiriftam"]) {
      expect(looksLikeNoContactComplaint(text), text).toBe(false);
      expect(customerComplainsNoContact(text), text).toBe(false);
    }
  });
  it("«тамос нагирифтед / нагирифтанд / нагирифт» — жалоба, как раньше", () => {
    for (const text of ["Ҳанӯз тамос нагирифтед", "Тамоз нагирифт", "Касе тамос нагирифтанд", "hanuz tamos nagiriftand"]) {
      expect(looksLikeNoContactComplaint(text), text).toBe(true);
    }
  });
});

describe("сторож: из Корзины карточку возвращает одна дверь", () => {
  /** Кто снимает отметку «в Корзине» (`deletedById: null`). Объекты — свои двери; старый путь заявки (intake.ts) —
   *  наследие, его возврат клиента идёт мимо ядра. Новый файл здесь — второй путь возврата без проверок двери
   *  lib/restoreClient.ts (живой дубль, уволенный агент, очередь): зовите её (с клиентом — lib/trashReturn.ts). */
  const ALLOWED = new Set(["lib/restoreClient.ts", "services/leads/intake.ts", "lib/trashProperty.ts", "routes/siteNotifications.ts"]);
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
});
