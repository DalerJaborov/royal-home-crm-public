import * as participation from "../src/telegram/assistantGroupParticipation.js";
import * as assistantName from "../src/telegram/assistantName.js";
import * as assistantLimits from "../src/telegram/assistantLimits.js";
import { STAFF_TOOL_NAMES } from "../src/ai/assistant/tools/staffToolNames.js";
import * as publicListings from "../src/telegram/assistantGroupPublicListing.js";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as shared from "@royal-home/shared";
import { describe, expect, it, vi } from "vitest";
import { unstubbedModule } from "./helpers/unstubbedModule.js";
import { pacingStub } from "./helpers/pacingStub.js";

vi.mock("../src/db.js", () => ({ prisma: { $disconnect: async () => {} } }));

/** Actual handler with inert persistence/provider/action boundaries. No Telegram sends. */
function fixture(type: "group" | "supergroup" | "private" = "supergroup") {
  let now = 1000;
  let group: { chatId: string; createdAt: Date } | null = { chatId: "-100", createdAt: new Date(now) };
  let active = true;
  let enabled = true;
  const actions = [{ id: "test-action", agentId: "test-author", createdAt: new Date(2000),
    status: "PENDING", expiresAt: new Date(Date.now() + 10 * 60_000) }];
  const answer = vi.fn(async () => {});
  const edit = vi.fn(async () => {});
  const confirm = vi.fn(async () => ({ action: { preview: { title: "Fixture action" } }, replay: false }));
  const cancel = vi.fn(async () => {});
  // Истёкшая пачка расходов (17.11.2026): «Показать снова» — свой путь, тоже за проверкой группы.
  let expiredExpense = false;
  const showExpired = vi.fn(async () => "Показала снова");
  const groupRead = vi.fn(async () => group);
  const groupCreate = vi.fn(async (input: { skipDuplicates: boolean }) => {
    expect(input.skipDuplicates).toBe(true);
    const count = group ? 0 : 1;
    if (!group) group = { chatId: "-100", createdAt: new Date(now) };
    return { count };
  });
  const db = {
    settings: { findUnique: async () => ({ telegramDiscussionGroupId: null }) },
    assistantTelegramGroup: { findUnique: groupRead, createMany: groupCreate, deleteMany: async () => { group = null; return { count: 1 }; } },
    assistantAction: { findMany: async () => actions, count: async () => 0 },
  };
  const noop = async () => {};
  class ActionError extends Error {}
  const dependencies: Record<string, unknown> = {
    "../db.js": { prisma: db },
    // Сотрудники и права (10.11.2026): список имён — настоящий, код Google Authenticator — инертная заглушка.
    "../ai/assistant/tools/staffToolNames.js": { STAFF_TOOL_NAMES },
    "./assistantStepUp.js": { bundleNeedsStepUp: async () => false, bundleNeedsStepUpByIds: async () => false, cancelStepUpForBundle: async () => {} },
    "./api.js": { getBotUsername: async () => "fixture_bot", sendMessage: noop, editMessageText: noop, answerCallbackQuery: answer },
    // Константы модуля (потолок очереди помощницы) читаются при загрузке — общий пакет целиком.
    "@royal-home/shared": { ...shared, isReadOnlyRole: (role: string) => role === "SHAREHOLDER" },
    // Директор и админ без кода (23.11.2026): роль решает по настоящему правилу, здесь защита «как была».
    "../lib/stepUp.js": { stepUpExemptRole: () => false },
    "../auth/middleware.js": { loadAgentAccess: async (id: string) => ({ isActive: active, role: id === "test-director" ? "DIRECTOR" : "AGENT", permissions: new Set() }) },
    "../lib/telegramAgentLink.js": { findAgentByTelegramUserId: async (id: string) => ({ id: id === "10" ? "test-director" : id === "1" ? "test-author" : "test-other", fullName: "Fixture" }) },
    "../ai/assistant.js": { isAiAssistantEnabled: async () => enabled },
    "./assistantPropertyDraft.js": { handleTelegramPropertyDraftCallback: async () => false },
    // Кнопки «Предложить коллеге» (10.11.2026) — свой обработчик, к кнопкам связок не относится.
    "./assistantPropertyOffers.js": { handlePropertyOfferCallback: async () => false },
    // «🔕 Не присылать такое» (11.11.2026) — свои кнопки и фразы, к кнопкам связок не относятся.
    "./staffNotice.js": { handleStaffNoticeCallback: async () => false, handleNoticePreferenceText: async () => false },
    "./trashRestoreNotice.js": { handleTrashRestoreCallback: async () => false },
    // «Договорились о показе?» / «У вас был показ?» (22.11.2026) — свои кнопки sq:, к кнопкам связок не относятся.
    "./showingQuestionNotice.js": { handleShowingQuestionCallback: async () => false, showingQuestionContext: async () => "" },
    // Кнопки напоминаний об оплатах (11.11.2026) — свой обработчик.
    "../lib/paymentReminders.js": { handlePaymentReminderCallback: async () => false },
    // Кнопки озвучки (11.11.2026) — не наши, проходят дальше.
    "./assistantNarration.js": { handleNarrationCallback: async () => false },
    // «Озвучка готова» и кнопка «Перемонтаж» (28.12.2026): разбор нажатия и маршрут ролика в этом тесте не участвуют.
    "../lib/narrationReadyNotice.js": { NARRATION_REMAKE_CALLBACK: /^nrm:([\da-f-]{36})$/u, narrationRequesterId: () => null },
    "../lib/narrationClipRoute.js": { narrationClipRoute: async () => ({ kind: "NONE", code: "NO_CLIP" }) },
    // Клон голоса и язык по сообщению (29.11.2026): в этом тесте не участвуют.
    "./voiceCloneBot.js": { handleVoiceCloneMessage: async () => false, handleVoiceCloneCallback: async () => false },
    "./chatLanguage.js": { noteChatLang: async () => null },
    "./narrationPreviewBot.js": { handleNarrationPreviewCallback: async () => false },
    "./assistantFreeNarration.js": { handleFreeNarrationCallback: async () => false },
    "./staffClip.js": { handleStaffClipCallback: async () => false },
    // Пост без объекта от Шабнам (21.11.2026) — свои кнопки spub:, к кнопкам связок не относятся.
    "./staffSocialPost.js": { handleStaffSocialCallback: async () => false },
    "../ai/assistant/tools/expenseBatchTool.js": { ADD_EXPENSES_TOOL: "add_expenses" },
    "./assistantExpenseCard.js": { isExpiredExpenseBatch: () => expiredExpense, showExpiredExpenseCard: showExpired },
    "../lib/telegramModeration.js": { claimCallback: async () => true },
    "../lib/assistantActions.js": { AssistantActionError: ActionError, confirmAssistantAction: confirm, discardPendingAssistantAction: cancel },
    "./assistantReply.js": { sanitizeAssistantReply: (text: string) => text },
    "./assistantDelivery.js": { sendAssistantReply: async () => true },
    "./assistantConfirmationPhotos.js": { editTelegramConfirmationMessage: edit },
    // Вторая кнопка на необратимое (29.11.2026) — своя проверка в tests/assistant-second-confirm.test.ts; здесь действия обратимые.
    "./assistantSecondConfirm.js": { secondConfirmGate: async () => "pass" },
    "./assistantGroupParticipation.js": participation,
    "./assistantName.js": assistantName,
    // Кнопка «Подключиться» (этап 3): своё нажатие разбирает assistantGroupLink.ts, здесь мимо.
    "./assistantGroupLink.js": { handleGroupLinkCallback: async () => false },
    // «Вернувшийся не новенький» (16.12.2026): реплика в группе отмечает человека знакомым — здесь мимо.
    "./assistantGroupNewcomer.js": { markGroupPeopleKnown: async () => undefined },
    "../lib/shabnamRoles/promises.js": { notePromiseFromGroup: async () => null },
    "../lib/shabnamWords.js": { fixShabnamWords: async (text: string) => text },
    "../lib/shabnamWordLearning.js": { noteWordCorrectionFromGroup: async () => ({ kind: "none" }) },
    "../lib/shabnamRoles/stickers.js": { handleCelebrationSticker: async () => false },
    // Имя по смыслу и текст без признаков ИИ (28.11.2026): модель имени не зовётся — нажатия кнопок имени не содержат.
    "./assistantNameModel.js": { assistantNameNeedsModel: () => false, assistantNameFastOther: () => false, classifyAssistantNameByModel: async () => "address", stripAssistantName: (t: string) => t },
    "../lib/shabnamPacing.js": pacingStub(),
    "./assistantHumanText.js": { humanizeAssistantText: (t: string) => t, humanizeAssistantTextIfOn: async (t: string) => t },
    // Рубильник «отзывается на имя в любом месте фразы» (28.11.2026) читается на каждом сообщении группы.
    "../lib/automationSwitches.js": { automationSwitchOn: async () => true },
    "./assistantLimits.js": assistantLimits,
    "./assistantGroupPublicListing.js": publicListings,
    "./assistantPropertyPages.js": { propertyPageRequest: () => null, handlePropertyMoreCallback: async () => false },
    "./assistantGroupPhrases.js": { ASSISTANT_GROUP_GREETING: { ru: "Fixture greeting" } },
    "../ai/assistant/languageRouting.js": { assistantLanguage: () => "unknown" },
    "../lib/systemError.js": { logSystemError: noop },
    "../lib/describeError.js": { describeError: () => "fixture database failure" },
  };
  const source = readFileSync(new URL("../src/telegram/assistantBot.ts", import.meta.url), "utf8");
  const exports: Record<string, any> = {};
  runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS } }).outputText, { exports, require: (name: string) => dependencies[name] ?? unstubbedModule("assistant-group-callback-gate", name), Date, Map, Set, Promise, console });
  const query = (verb = "ok", userId = 1) => ({ id: "test-callback", data: `as:${verb}:11111111-1111-4111-8111-111111111111`,
    from: { id: userId }, message: { chat: { id: type === "private" ? 1 : -100, type }, message_id: 50 } });
  const toggle = async (on: boolean) => exports.handleAssistantGroupMessage({
    chat: { id: -100, type: "supergroup" }, from: { id: 10 }, message_id: 51,
    text: `/assistant_${on ? "on" : "off"}@fixture_bot`,
  });
  return { confirm, cancel, answer, edit, groupRead, groupCreate, actions, ActionError,
    press: (verb = "ok", userId = 1) => exports.handleAssistantCallback(query(verb, userId)), toggle,
    setNow: (time: number) => { now = time; }, setActive: (value: boolean) => { active = value; },
    setEnabled: (value: boolean) => { enabled = value; }, group: () => group,
    setExpiredExpense: (value: boolean) => { expiredExpense = value; }, showExpired };
}

describe("assistant Telegram group callback registration gate", () => {
  // Сборка 22.11.2026: «Показать снова» под истёкшей пачкой расходов заводит новую карточку —
  // в выключенной группе она не должна ожить, как и остальные кнопки.
  it("off group also blocks «show again» of an expired expense batch", async () => {
    const f = fixture("supergroup");
    f.setExpiredExpense(true);
    await f.toggle(false);
    await f.press();
    expect(f.showExpired).not.toHaveBeenCalled();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.answer).toHaveBeenLastCalledWith("test-callback", expect.stringContaining("отключена"));
  });

  it("private chat: expired expense batch is shown again", async () => {
    const f = fixture("private");
    f.setExpiredExpense(true);
    await f.press();
    expect(f.showExpired).toHaveBeenCalledOnce();
    expect(f.answer).toHaveBeenLastCalledWith("test-callback", "Показала снова");
  });

  it("keeps the confirmation and following actions available after a retryable database failure", async () => {
    const f = fixture("private");
    f.actions.push({ ...f.actions[0], id: "following-action" });
    const failure = Object.assign(new f.ActionError("Нажмите ещё раз"), { code: "CONFIRM_RETRY" });
    f.confirm.mockRejectedValueOnce(failure);
    await f.press();
    expect(f.answer).toHaveBeenLastCalledWith("test-callback", failure.message);
    expect(f.confirm).toHaveBeenCalledTimes(1);
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.edit).not.toHaveBeenCalled();

    await f.press();
    expect(f.confirm).toHaveBeenCalledTimes(3);
    expect(f.answer).toHaveBeenLastCalledWith("test-callback", "Готово");
    expect(f.edit).toHaveBeenCalledOnce();
  });

  it.each(["group", "supergroup"] as const)("%s off blocks both confirm and cancel before broker", async type => {
    const f = fixture(type);
    await f.toggle(false);
    await f.press();
    await f.press("no");
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.answer).toHaveBeenLastCalledWith("test-callback", expect.stringContaining("отключена"));
  });

  it("private callbacks do not require or read a group registration", async () => {
    const f = fixture("private");
    f.groupRead.mockRejectedValue(new Error("must not query group for private chat"));
    await f.press();
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.groupRead).not.toHaveBeenCalled();
  });

  it("a database read error fails closed before confirm/cancel", async () => {
    const f = fixture();
    f.groupRead.mockRejectedValue(new Error("fixture database failure"));
    await f.press();
    await f.press("no");
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
  });

  it("off then on rejects old cards and allows a newly created one", async () => {
    const f = fixture();
    await f.toggle(false);
    f.setNow(3000);
    await f.toggle(true);
    await f.press();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.answer).toHaveBeenLastCalledWith("test-callback", expect.stringContaining("заново"));
    f.actions[0]!.createdAt = new Date(4000);
    await f.press();
    expect(f.confirm).toHaveBeenCalledOnce();
  });

  it("same-timestamp cards fail closed across a registration boundary", async () => {
    const f = fixture();
    f.actions[0]!.createdAt = new Date(1000);
    await f.press();
    expect(f.confirm).not.toHaveBeenCalled();
  });

  it("the same request reusing an old pending row reports its remaining expiry after re-enable", async () => {
    const f = fixture();
    await f.toggle(false);
    f.setNow(3000);
    await f.toggle(true);
    // The broker's idempotency window can return the same row for a new card.
    f.actions[0]!.expiresAt = new Date(Date.now() + 125_000);
    await f.press();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.answer).toHaveBeenLastCalledWith("test-callback", expect.stringContaining("через 3 мин."));
    f.actions[0]!.createdAt = new Date(4000); // A genuinely fresh row is allowed.
    await f.press();
    expect(f.confirm).toHaveBeenCalledOnce();
  });

  it("an expired old row tells the author to retry without an unnecessary wait", async () => {
    const f = fixture();
    f.actions[0]!.createdAt = new Date(500);
    f.actions[0]!.expiresAt = new Date(Date.now() - 1000);
    await f.press();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.answer).toHaveBeenLastCalledWith("test-callback", "Группа подключена заново — повторите просьбу");
  });

  it("repeating on while enabled preserves the registration and valid cards", async () => {
    const f = fixture();
    f.setNow(5000);
    await f.toggle(true);
    expect(f.group()!.createdAt.getTime()).toBe(1000);
    await f.press();
    expect(f.confirm).toHaveBeenCalledOnce();
  });

  it("foreign author, inactive author and global disabled still cannot execute", async () => {
    const f = fixture();
    await f.press("ok", 2);
    f.setActive(false);
    await f.press();
    f.setActive(true);
    f.setEnabled(false);
    await f.press();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.groupRead).not.toHaveBeenCalled();
  });

  it.each(["ok", "no"])("a queued %s click rechecks registration after waiting for the running broker", async verb => {
    const f = fixture();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    f.confirm.mockImplementationOnce(async () => {
      await held;
      return { action: { preview: { title: "Fixture action" } }, replay: false };
    });
    const running = f.press();
    await vi.waitFor(() => expect(f.confirm).toHaveBeenCalledOnce());
    const queued = f.press(verb);
    // Drain asynchronous author/access lookups until the second click is queued.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await f.toggle(false);
    release();
    await Promise.all([running, queued]);
    expect(f.confirm).toHaveBeenCalledOnce(); // Already running operation may finish.
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.answer).toHaveBeenLastCalledWith("test-callback", expect.stringContaining("отключена"));
  });
});
