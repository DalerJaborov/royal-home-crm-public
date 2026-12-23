/**
 * ЯЗЫК ОТВЕТА ПОД ПОСТОМ (охота 22.12.2026, поток C, пункт 5): 9 таджикских комментариев за 10 дней получили ответ
 * по-русски. Язык решает дверь ядра (ai/customerDmLanguage.ts), у комментариев своего детектора нет.
 * Тексты — перефразы живых комментариев 14–22.12, без имён и номеров.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { customerPublicLanguage } from "../src/ai/customerAgentConversationPolicy.js";

describe("таджикский комментарий — ответ по-таджикски", () => {
  it.each([
    "Ай потолог об намечака", "400 та шава ма харидор", "Хамияхушру фахмоне сино куохай", "Доми Султони Кабирай?",
    "Кисой шохмансурай", "narxw", "Боварам..намбиеоед", "Саломалекм ростхаст ёне", "Киматттт", "Бехад кимат",
    "Ин чхели хона ки кухниш дар калидор", "Салом", "Кимат",
  ])("%s", text => expect(customerPublicLanguage(text)).toBe("tg"));
});

describe("русский комментарий — ответ по-русски", () => {
  it.each([
    "Старый дом", "Сколько стоит?", "Просто нет слов моя мечта", "В расрочку можно купит", "Шикарно", "Красота", "Цена?",
    "Где находится?", "Ремонт свежий?", "Какой этаж", "Ипотека есть?", "Дорого", "Это рост цены", "Хочу такой дом",
    "Саломолек как можно связаться свами", "Намешать краски",
  ])("%s", text => expect(customerPublicLanguage(text)).toBe("ru"));
});

it("сторож: у комментариев нет своего детектора языка — только дверь ядра", () => {
  const source = readFileSync(new URL("../src/ai/customerAgentConversationPolicy.ts", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("export function customerPublicLanguage"), source.indexOf("export function customerPublicLanguage") + 900);
  expect(body).toMatch(/groundedCustomerDmLanguage\(text\)/u);
  expect(body).toMatch(/resolveCustomerDmLanguage\(text\)/u);
  expect(body).not.toMatch(/return 'ru';|clientLanguageScores/u);
});
