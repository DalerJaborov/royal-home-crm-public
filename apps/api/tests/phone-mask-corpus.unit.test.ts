import { describe, expect, it } from "vitest";
import { maskPhonesInText, propertyTextFor, textHasPhone } from "../src/lib/phoneTextMask.js";
import { stripPhonesForPublic } from "../src/lib/publicPropertyText.js";
import { sanitizeAssistantReply } from "../src/telegram/assistantReply.js";
import {
  CLEAN_MANUAL,
  CLEAN_MONEY,
  CLEAN_PROD_LIKE,
  CLEAN_REPLIES,
  PHONE_ATTACKS,
  generateDescriptions,
} from "./fixtures/phone-mask-corpus.js";

/**
 * Ревью 4 (30.11.2026), блокер: цена в «$/€» рядом с числом склеивалась в «номер» — на публичном сайте и
 * в каталоге Meta молча вырезались цены и этажи, в группе Шабнам съедала список объектов. Корпус —
 * скрипты ревьюера (fp/simple/gen/reply/atk/money), превращённые в тест: ложных — ноль, номеров — все.
 */

const group = { context: "group" as const, viewerCanSee: false };

describe("ревью 4: описание объекта — не номер", () => {
  for (const [name, list] of [["вручную", CLEAN_MANUAL], ["цены в $", CLEAN_MONEY], ["как на проде", CLEAN_PROD_LIKE]] as const) {
    it(`${name}: ни одного срабатывания, текст наружу и в группу без изменений`, () => {
      const bad = list.filter((t) => textHasPhone(t));
      expect(bad).toEqual([]);
      for (const t of list) {
        expect(stripPhonesForPublic(t)).toBe(t);
        expect(propertyTextFor(t, { surface: "telegram-group" })).toBe(t);
        expect(maskPhonesInText(t, group)).toBe(t);
      }
    });
  }

  it("2000 сгенерированных описаний (seed ревьюера) — ноль срабатываний", () => {
    const bad = generateDescriptions(2000, 12345).filter((t) => textHasPhone(t));
    expect(bad).toEqual([]);
  });

  it("ещё 10 000 с другими seed — ноль срабатываний", () => {
    const bad: string[] = [];
    for (const seed of [1, 777, 4242, 99991, 31337]) bad.push(...generateDescriptions(2000, seed).filter((t) => textHasPhone(t)));
    expect(bad).toEqual([]);
  });

  it("ответ Шабнам со списком объектов в группе не меняется (ссылки и цены целы)", () => {
    for (const t of CLEAN_REPLIES) expect(sanitizeAssistantReply(t, true)).toBe(t);
  });
});

describe("ревью 4: номер и обход — ловится всегда", () => {
  for (const t of PHONE_ATTACKS) {
    it(JSON.stringify(t), () => {
      expect(textHasPhone(t)).toBe(true);
      // После маски группы номера нет: детектор на готовом тексте чист.
      expect(textHasPhone(maskPhonesInText(t, group))).toBe(false);
    });
  }

  it("лишняя цифра впереди и валюта (миллиард) — номер, круглый миллиард — цена", () => {
    for (const t of ["1 935 551 234 сом", "5 935 551 234 $", "$1 935 551 234", "бюджет 5935551234", "935 551 234 000 сом", "1935 551 234 м²"]) {
      expect(maskPhonesInText(t, group), t).not.toMatch(/935|551|234/);
    }
    expect(textHasPhone("Цена 1 200 000 000 сомони")).toBe(false);
  });

  it("сумма рядом с номером остаётся, номер закрыт целиком", () => {
    expect(maskPhonesInText("93 555 12 34 сом", group)).toBe("••• сом");
    expect(maskPhonesInText("Цена: 4 420 794 6095 $", group)).toBe("Цена: ••• $");
    expect(maskPhonesInText("ОБ-000104 · 3к · 9/12 · 88 м² · 120 000 $ · 93 555 12 34", group)).toBe(
      "ОБ-000104 · 3к · 9/12 · 88 м² · 120 000 $ · •••",
    );
    expect(maskPhonesInText("ID: 93 555 12 34", group)).toBe("ID: •••");
    expect(maskPhonesInText("93&nbsp;555&nbsp;12&nbsp;34", group)).toBe("•••");
  });
});
