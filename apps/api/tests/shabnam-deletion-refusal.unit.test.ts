import { describe, expect, it } from "vitest";
import {
  deletionRefusalReply, deletionRefused, isBareDeletionRefusal, isCancelOnly, isDestructiveAssistantTool, isNegatedDeletion,
} from "../src/ai/assistant/deletionRefusal.js";
import { isDeleteSentRequest } from "../src/telegram/assistantChatCommands.js";

/**
 * «УДАЛИ НЕ НАДО» — ОТМЕНА, А НЕ КОМАНДА (29.11.2026, живая находка владельца в личке Шабнам: после
 * «Пришлёте ещё раз, уберу» реплика «удали не надо» дала вопрос «какого клиента, объект или расход удалить?»).
 */
describe("отрицание рядом с удалением — отказ от удаления (ru + тадж.)", () => {
  it.each([
    "удали не надо", "Удали не надо!", "не удаляй", "Не удаляйте", "не надо удалять", "не нужно ничего удалять",
    "не надо его удалять", "удалять не нужно", "удалять клиента не надо", "сообщения удалять не надо", "нельзя удалять",
    "не убирай", "убирать не надо", "не стирай", "отмени удаление", "Шабнам, не удаляй пожалуйста",
    // таджикский: со спецбуквами, без них, смесь
    "нест накун", "Нест накунед", "хазф накун", "пок накунед", "нест кардан лозим нест", "нест кардан даркор нест",
    "удалит накун", "нест кун не", "нест намекунем",
  ])("«%s» — отказ", (text) => {
    expect(isNegatedDeletion(text)).toBe(true);
    expect(deletionRefused(text)).toBe(true);
  });

  it.each([
    "удали клиента 5", "удали объект ОБ-12", "удали расход 300", "нест кун", "клиентро нест кунед", "удали это",
    // похожие, но это просьба удалить или жалоба, а не отказ
    "удали то, что не нужно", "удали всё, что не надо", "удали не этого, а того", "не забудь удалить клиента 5",
    "почему не удалила? удали", "не могу удалить клиента", "найди клиента не из Сино",
  ])("«%s» — не отказ", (text) => {
    expect(isNegatedDeletion(text)).toBe(false);
  });
});

describe("голая отмена", () => {
  it.each(["отмена", "Отмени", "не надо", "ненадо", "не нужно", "нет, не надо", "нест", "накун", "лозим нест", "даркор нест"])(
    "«%s» — отмена", (text) => {
      expect(isCancelOnly(text)).toBe(true);
      expect(deletionRefused(text)).toBe(true);
    });
  it.each(["отмени показ завтра", "надо удалить", "не надо звонить, напиши", "нет клиентов?", ""])("«%s» — не голая отмена", (text) => {
    expect(isCancelOnly(text)).toBe(false);
  });
});

describe("короткая реплика отвечается кодом, без модели", () => {
  it.each(["удали не надо", "не удаляй", "нест накун", "не надо удалять"])("«%s» — ответ кодом", (text) => {
    expect(isBareDeletionRefusal(text)).toBe(true);
  });
  it.each([
    "почему нельзя удалять?", "не удаляй клиента, а перенеси показ на завтра", "отмени удаление", "не надо",
    "кай нест накунам", "не удаляй клиента 5 и найди мне объект в Сино на третьем этаже до 60 тысяч",
  ])("«%s» — модели (вопрос, другая просьба, «верни», голая отмена или длинная)", (text) => {
    expect(isBareDeletionRefusal(text)).toBe(false);
  });
  it("ответ — коротко на языке человека, без тире", () => {
    expect(deletionRefusalReply("ru")).toBe("Хорошо, не удаляю.");
    expect(deletionRefusalReply("tg")).toBe("Хуб, нест намекунам.");
    expect(deletionRefusalReply("ru") + deletionRefusalReply("tg")).not.toMatch(/[—–]/u);
  });
});

describe("«удали присланное» не стирает сообщения на отрицание", () => {
  it.each(["удали сообщения не надо", "сообщения удалять не надо", "переписку не удаляй", "паёмҳоро нест накун"])("«%s» — ничего не стираем", (text) => {
    expect(isDeleteSentRequest(text)).toBe(false);
  });
  it.each(["удали все сообщения", "удали последнее", "ҳамаашро нест кун"])("«%s» — по-прежнему чистка", (text) => {
    expect(isDeleteSentRequest(text)).toBe(true);
  });
});

describe("какие инструменты закрываются в ходе отказа", () => {
  it.each(["delete_client", "delete_property", "delete_expense", "delete_recurring_expense", "delete_staff", "cancel_showing", "annul_deal", "archive_company_knowledge"])(
    "%s — удаляющий", (name) => expect(isDestructiveAssistantTool(name)).toBe(true));
  it.each(["find_clients", "restore_client", "restore_property", "send_academy_link", "create_task", "set_switch"])(
    "%s — не удаляющий", (name) => expect(isDestructiveAssistantTool(name)).toBe(false));
});
