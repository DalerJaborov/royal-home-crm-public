import { describe, expect, it } from "vitest";
import {
  assistantOfferedDeletion, deletionRefusalReply, deletionRefused, isBareDeletionRefusal, isCancelOnly, isDeletionCall,
  isDestructiveAssistantTool, isNegatedDeletion,
} from "../src/ai/assistant/deletionRefusal.js";
import { stripDeliveryNarration } from "../src/ai/assistant/toolReply.js";
import { isDeleteSentRequest } from "../src/telegram/assistantChatCommands.js";

/**
 * «УДАЛИ НЕ НАДО» — ОТМЕНА, А НЕ КОМАНДА (29.11.2026, живая находка владельца в личке Шабнам: после
 * «Пришлёте ещё раз, уберу» реплика «удали не надо» дала вопрос «какого клиента, объект или расход удалить?»).
 * Правки ревью #556: отрицание только при глаголе удаления (запятая рвёт связь), голая отмена — отказ лишь после
 * предложения удалить, ответ кодом — только когда кроме отказа ничего нет.
 */
describe("отрицание при глаголе удаления — отказ (ru + тадж.)", () => {
  it.each([
    "удали не надо", "Удали не надо!", "не удаляй", "Не удаляйте", "не надо удалять", "не нужно ничего удалять",
    "не надо его удалять", "удалять не нужно", "удалять клиента не надо", "сообщения удалять не надо", "нельзя удалять",
    "не убирай", "убирать не надо", "не стирай", "отмени удаление", "Шабнам, не удаляй пожалуйста", "не удалять",
    "не удаляй X, удали Y", "неудаляй", "udali ne nado", "ne udalyay",
    // таджикский: со спецбуквами, без них, смесь
    "нест накун", "Нест накунед", "хазф накун", "пок накунед", "нест кардан лозим нест", "нест кардан даркор нест",
    "удалит накун", "нест кун не", "нест намекунем",
  ])("«%s» — отказ", (text) => {
    expect(isNegatedDeletion(text)).toBe(true);
    expect(deletionRefused(text)).toBe(true);
  });

  it.each([
    "удали клиента 5", "удали объект ОБ-12", "удали расход 300", "нест кун", "клиентро нест кунед", "удали это",
    // «не,» — это «нет»; запятая рвёт связь отрицания с глаголом
    "Не, удали его", "не, удаляй", "удали, это не нужно", "удали его, не надо его хранить", "не надо, удали",
    // похожие, но это просьба удалить или жалоба, а не отказ
    "удали то, что не нужно", "удали всё, что не надо", "удали не этого, а того", "не забудь удалить клиента 5",
    "почему не удалила? удали", "не могу удалить клиента", "найди клиента не из Сино",
    // ревью #556 (второе): придаточное и «не удалось» — не отказ
    "удали клиента которого не надо", "удали дубль кого не надо", "неудалось удалить", "не удалось дозвониться",
  ])("«%s» — не отказ", (text) => {
    expect(isNegatedDeletion(text)).toBe(false);
    expect(deletionRefused(text, "Удалить клиента 5?")).toBe(false);
  });
});

describe("сомнительное — удаляющие инструменты закрыты, но ответа кодом нет (решает модель)", () => {
  it.each(["удали это не нужно", "удали его не надо", "не нужно удали его", "это не нужно удали"])("«%s»", (text) => {
    expect(isNegatedDeletion(text)).toBe(true);
    expect(isBareDeletionRefusal(text)).toBe(false);
  });
});

describe("голая отмена — отказ от удаления только после предложения удалить", () => {
  it.each(["отмена", "Отмени", "отменить", "не надо", "ненадо", "не нужно", "нет, не надо", "нест", "накун", "лозим нест", "даркор нест"])(
    "«%s»", (text) => {
      expect(isCancelOnly(text)).toBe(true);
      expect(deletionRefused(text)).toBe(false);
      expect(deletionRefused(text, "Перенести или отменить показ?")).toBe(false);
      expect(deletionRefused(text, "Удалить клиента Ахмад? Нажмите «Подтвердить».")).toBe(true);
      expect(deletionRefused(text, "Пришлёте этот же ещё раз, уберу.")).toBe(true);
      expect(deletionRefused(text, "Мизоҷро нест кунам?")).toBe(true);
    });
  it.each(["отмени показ завтра", "надо удалить", "не надо звонить, напиши", "нет клиентов?", ""])("«%s» — не голая отмена", (text) => {
    expect(isCancelOnly(text)).toBe(false);
  });
  it("предложение удалить узнаётся по целым словам; «сотруднику», «не удалось» — не предложение", () => {
    expect(assistantOfferedDeletion("Объект в Корзину?")).toBe(true);
    expect(assistantOfferedDeletion("Удаляю клиента Ахмад?")).toBe(true);
    expect(assistantOfferedDeletion("Поставить задачу сотруднику?")).toBe(false);
    expect(assistantOfferedDeletion("Не удалось дозвониться до клиента, отменить показ?")).toBe(false);
    expect(deletionRefused("отменить", "Не удалось дозвониться до клиента, отменить показ?")).toBe(false);
    expect(deletionRefused("не надо", "Поставить задачу сотруднику?")).toBe(false);
    expect(assistantOfferedDeletion("Показ на завтра в 15:00.")).toBe(false);
    expect(assistantOfferedDeletion(null)).toBe(false);
  });
});

describe("ответ кодом — только когда кроме отказа ничего нет (белый список)", () => {
  it.each(["удали не надо", "не удаляй", "нест накун", "не надо удалять", "Шабнам, не удаляй пожалуйста", "удалять клиента не надо", "не удаляй стикер", "ҳоҷат нест, нест накун", "неудаляй"])(
    "«%s» — ответ кодом", (text) => {
      expect(isBareDeletionRefusal(text)).toBe(true);
    });
  it.each([
    "не удаляй, сними с продажи", "не удаляй его, поставь задачу на завтра", "не удаляй клиента, а перенеси показ на завтра",
    "не удаляй X, удали Y", "почему нельзя удалять?", "отмени удаление", "не надо", "кай нест накунам", "не удаляй клиента 5",
  ])("«%s» — модели (просьба, предмет, вопрос, «верни» или голая отмена)", (text) => {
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
  it.each(["удали все сообщения", "удали последнее", "ҳамаашро нест кун", "Не, удали все сообщения"])("«%s» — по-прежнему чистка", (text) => {
    expect(isDeleteSentRequest(text)).toBe(true);
  });
});

describe("какие вызовы закрываются в ходе отказа", () => {
  it.each(["delete_client", "delete_property", "delete_expense", "delete_recurring_expense", "delete_staff", "archive_company_knowledge"])(
    "%s — удаляющий", (name) => expect(isDestructiveAssistantTool(name)).toBe(true));
  it.each(["cancel_showing", "undo_expense_payment", "revert_staff_handover", "annul_deal", "find_clients", "restore_client", "send_academy_link", "decide_request"])(
    "%s — не удаляющий по имени (отмена показа после «не удаляй клиента» законна)", (name) => expect(isDestructiveAssistantTool(name)).toBe(false));
  it("decide_request: одобрить заявку на удаление — нельзя, отклонить — можно, заявка на изменение — можно", () => {
    expect(isDeletionCall("decide_request", { type: "client_delete", decision: "approve" })).toBe(true);
    expect(isDeletionCall("decide_request", { type: "property_delete", decision: "approve" })).toBe(true);
    expect(isDeletionCall("decide_request", { type: "client_delete", decision: "reject" })).toBe(false);
    expect(isDeletionCall("decide_request", { type: "change", decision: "approve" })).toBe(false);
    expect(isDeletionCall("cancel_showing", {})).toBe(false);
  });
});

describe("пересказ отправки после самодоставки", () => {
  it.each([
    "Ссылка на Академию Royal Home отправлена вам в личные сообщения! Там доступны оба курса.",
    "Готово.", "Пайванди Академияро фиристодам!", "",
  ])("«%s» — убирается целиком", (text) => expect(stripDeliveryNarration(text)).toBe(""));
  it("содержательная фраза остаётся", () => {
    expect(stripDeliveryNarration("Отправила ссылку. Чтобы сменить пароль, откройте Профиль и нажмите «Сменить пароль».")).toBe(
      "Чтобы сменить пароль, откройте Профиль и нажмите «Сменить пароль».");
  });
});
