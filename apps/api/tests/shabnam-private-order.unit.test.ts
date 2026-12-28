// ПОРЯДОК ОБРАБОТЧИКОВ ЛИЧКИ (ревью 29.11.2026, заготовка ревьюера): сообщения владельца через настоящий
// handleAssistantPrivate. Стикер/гифка/запись/смайлик — по-человечески; отмена и смайлик НЕ съедают окна ожидания
// (правка озвучки): «не надо» уходит в окно. Сторож порядка: перенос перехвата выше ожиданий делает тест красным.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as shared from "@royal-home/shared";
import { beforeEach, expect, it, vi } from "vitest";
import * as reply from "../src/telegram/assistantReply.js";
import * as chatCommands from "../src/telegram/assistantChatCommands.js";
import * as privateHuman from "../src/telegram/assistantPrivateHuman.js";
import * as stickers from "../src/lib/shabnamRoles/stickers.js";
import * as deletionRefusal from "../src/ai/assistant/deletionRefusal.js";
import * as toolReply from "../src/ai/assistant/toolReply.js";
import * as dialogState from "../src/telegram/assistantDialogState.js";
import * as lifeMemory from "../src/lib/shabnamLife/memory.js";
import * as sentLog from "../src/telegram/sentMessageLog.js";
import * as videoExt from "../src/lib/videoFileExtension.js";
import * as untrusted from "../src/ai/untrustedContent.js";
import { STAFF_TOOL_NAMES } from "../src/ai/assistant/tools/staffToolNames.js";
import { unstubbedModule } from "./helpers/unstubbedModule.js";
import { pacingStub } from "./helpers/pacingStub.js";

const send = vi.fn(async () => ({}));
const react = vi.fn(async () => true);
const run = vi.fn(async () => { throw new Error("stop-after-model"); });
const narration = vi.fn(async (m: { text?: string }) => narrationOpen && Boolean(m.text));
const draft = vi.fn(async () => false);
const clip = vi.fn(async () => false);
// Медиа отвечает по виду: голосовое сотрудника — его слова, запись — разговор клиента.
const media = vi.fn(async (m: { voice?: unknown }) => ({ extraction: { transcript: m.voice ? "расшифруй" : "клиент: двушка в Сино, цена 500 тысяч" } }));
let narrationOpen = false;
const errLog = vi.fn();
const attached = vi.fn((..._a: unknown[]) => { throw new Error("REACHED-ATTACHED " + JSON.stringify(_a)); });

function load() {
  const code = ts.transpileModule(readFileSync(new URL("../src/telegram/assistantBot.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const adapter = {} as typeof import("../src/telegram/assistantBot.js");
  const deps: Record<string, unknown> = {
    "./assistantReply.js": reply, "@royal-home/shared": shared,
    "./assistantPropertyDraft.js": { handleTelegramPropertyDraft: draft, isPropertyDraftStartText: () => false },
    "./assistantNarration.js": { handleNarrationTextReply: narration },
    // «Озвучка готова» и кнопка «Перемонтаж» (28.12.2026): разбор нажатия и маршрут ролика в этом тесте не участвуют.
    "../lib/narrationReadyNotice.js": { NARRATION_REMAKE_CALLBACK: /^nrm:([\da-f-]{36})$/u, narrationRequesterId: () => null },
    "../lib/narrationClipRoute.js": { narrationClipRoute: async () => ({ kind: "NONE", code: "NO_CLIP" }) },
    "./assistantFreeNarration.js": { handleFreeNarrationMessage: async () => false, handleAdTextRequest: async () => false, offerNarrationButton: async () => false, showVoiceNarrationDraft: async () => undefined, parseFreeNarrationTrigger: () => null, narrationBodyAfterCue: (t: string) => t, looksLikeNarrationDictation: () => false, isBareNarrationAsk: () => false },
    "../ai/assistant/languageRouting.js": { assistantLanguage: () => "ru" },
    "./assistantChatCommands.js": chatCommands, "./assistantPrivateHuman.js": privateHuman, "../lib/shabnamRoles/stickers.js": stickers,
    "../ai/assistant/deletionRefusal.js": deletionRefusal, "../ai/assistant/toolReply.js": toolReply,
    // История диалога: чистые функции настоящие, запись в базу — пустышка.
    // «Забудь про меня» (жизнь Шабнам): разбор фразы настоящий.
    "../lib/shabnamLife/memory.js": lifeMemory,
    "../lib/shabnamWords.js": { fixShabnamWords: async (text: string) => text },
    "../lib/shabnamWordLearning.js": { noteWordCorrectionFromGroup: async () => ({ kind: "none" }) },
    "./assistantDialogState.js": { ...dialogState, mergeAssistantDialog: async () => undefined, clearAssistantDialog: async () => undefined, patchLiveAssistantDialog: async () => undefined },
    "./sentMessageLog.js": sentLog,
    "./staffClip.js": { handleStaffClipText: async () => false, handleStaffClipMessage: clip },
    // Тренировка стажёра (#559): ожидания нет — сообщение идёт дальше.
    "./traineeTraining.js": { handleTraineeTraining: async () => false },
    // Клон голоса (#560, рубильник ВЫКЛ) и язык чата: сообщение идёт дальше.
    "./voiceCloneBot.js": { handleVoiceCloneMessage: async () => false, handleVoiceCloneCallback: async () => false },
    "./chatLanguage.js": { noteChatLang: async () => null },
    "./staffSocialPost.js": { handleStaffSocialText: async () => false, handleStaffSocialPhoto: async () => false },
    "./bareVideoReply.js": { bareVideoReason: () => null, bareVideoReplyText: () => "" },
    "../lib/videoFileExtension.js": videoExt, "../ai/untrustedContent.js": untrusted, "./assistantAttachedRequest.js": { attachedRequest: attached },
    "./staffNotice.js": { handleNoticePreferenceText: async () => false },
    "../lib/describeError.js": { describeError: (e: unknown) => String(e) },
    "./assistantPropertyPages.js": { propertyPageRequest: () => null },
    "./assistantExpenseCard.js": { applyExpenseFixMessage: async () => false },
    "./assistantExpenseFollowup.js": { handleExpenseTextMessage: async () => false, handleExpenseFollowupText: async () => false, rememberExpensePhoto: async () => false },
    "./assistantExpenseReceipt.js": { handleTelegramExpenseReceipt: async () => false },
    "../ai/assistant/tools/staffToolNames.js": { STAFF_TOOL_NAMES },
    "./assistantStepUp.js": { bundleNeedsStepUp: async () => false, bundleNeedsStepUpByIds: async () => false, cancelStepUpForBundle: async () => {}, stepUpLanguageOf: async () => "ru" },
    "../lib/shabnamPacing.js": pacingStub((...a: unknown[]) => react(...(a as []))),
    "./api.js": { sendMessage: send, setMessageReaction: react, sendHtmlMessage: send },
    "../ai/assistant/moneyBudget.js": { createAssistantMoneyWallet: () => ({}) },
    "../ai/assistant.js": { isAiAssistantEnabled: async () => true, runAssistantDetailed: run },
    "../auth/middleware.js": { loadAgentAccess: async () => ({ isActive: true }) },
    "../lib/agentAiActionCap.js": { claimAgentAiAction: async () => ({ allowed: true }) },
    "./assistantMedia.js": { handleAssistantMedia: media },
    "../db.js": { prisma: { telegramDialogState: { findUnique: async () => null, upsert: async () => ({}), updateMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }) } } },
    "../lib/systemError.js": { logSystemError: errLog },
  };
  runInNewContext(code, { exports: adapter, console, setTimeout, clearTimeout, Date, require: (n: string) => deps[n] ?? unstubbedModule("owner-replay", n) });
  return adapter;
}
const bot = load();
const agent = { id: "rv-agent", fullName: "Владелец" };
let id = 100;
const m = (extra: Record<string, unknown>) => ({ chat: { id: 777, type: "private" }, from: { id: 777 }, message_id: ++id, date: 1, ...extra });
const sentTexts = () => send.mock.calls.map((c) => String((c as unknown[])[1]));

beforeEach(() => { send.mockClear(); react.mockClear(); run.mockClear(); narration.mockClear(); draft.mockClear(); clip.mockClear(); media.mockClear(); narrationOpen = false; privateHuman.resetPrivateHumanForTests(); });

it("стикер → реакция, без текста и модели", async () => {
  await bot.handleAssistantPrivate(m({ sticker: { file_id: "st1", emoji: "😂" } }) as never, agent);
  expect(react).toHaveBeenCalledTimes(1); expect(send).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
});
it("GIF (animation + document video/mp4) → реакция, не ролик", async () => {
  await bot.handleAssistantPrivate(m({ animation: { file_id: "g1", duration: 3, file_size: 400000 }, document: { file_id: "g1", mime_type: "video/mp4", file_name: "giphy.mp4" } }) as never, agent);
  expect(react).toHaveBeenCalledTimes(1); expect(clip).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
});
it("mp3 без слов → вопрос; «расшифруй» → модель с расшифровкой как данными; мастер объекта не стартует", async () => {
  await bot.handleAssistantPrivate(m({ audio: { file_id: "a1", file_name: "call-178-fragment-78-105.mp3", duration: 40 } }) as never, agent);
  expect(sentTexts().join()).toContain("call-178-fragment-78-105.mp3");
  // Мастер объекта видит запись раньше вопроса (порядок ожиданий), но голую запись не берёт: его заглушка здесь
  // отвечает false, настоящий отказ проверяет assistant-property-from-file.test.ts.
  expect(media).not.toHaveBeenCalled();
  await bot.handleAssistantPrivate(m({ text: "расшифруй" }) as never, agent);
  expect(media).toHaveBeenCalledTimes(1);
  expect(JSON.stringify([run.mock.calls, errLog.mock.calls, sentTexts()])).toContain("Расшифровка присланной записи");
  // Мастер видит запись раньше вопроса (порядок ожиданий), но подписи, кроме слов человека, у неё нет.
  expect(draft.mock.calls.every((c) => !(c as any)[0].audio || !(c as any)[0].caption || (c as any)[0].caption === "расшифруй")).toBe(true);
});
it("смайлик → реакция", async () => {
  await bot.handleAssistantPrivate(m({ text: "😂" }) as never, agent);
  expect(react).toHaveBeenCalledTimes(1); expect(run).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
});
it("«удали не надо» → отказ от удаления одной дверью #556, модель не зовём", async () => {
  await bot.handleAssistantPrivate(m({ text: "удали не надо" }) as never, agent);
  expect(sentTexts()[0]).toBe("Хорошо, не удаляю."); expect(sentTexts()).toHaveLength(1); expect(run).not.toHaveBeenCalled();
});
it("окно «Править текст» открыто: «не надо» и 😂 уходят в окно, общий перехват их не съедает", async () => {
  narrationOpen = true;
  await bot.handleAssistantPrivate(m({ text: "не надо" }) as never, agent);
  expect(narration).toHaveBeenCalledTimes(1); expect(sentTexts()).not.toContain("Хорошо, не удаляю.");
  await bot.handleAssistantPrivate(m({ text: "😂" }) as never, agent);
  expect(narration).toHaveBeenCalledTimes(2);
});
it("окно «Править текст» открыто: mp3 уходит в окно, а не в вопрос «что с записью»", async () => {
  narrationOpen = true;
  narration.mockImplementationOnce(async () => true);
  await bot.handleAssistantPrivate(m({ audio: { file_id: "a2", file_name: "new-text.mp3" } }) as never, agent);
  expect(narration).toHaveBeenCalledTimes(1);
  expect(sentTexts().join()).not.toContain("Что с ней сделать");
});
it("сообщение без слов и без номера — прежняя справка, а не тишина", async () => {
  await bot.handleAssistantPrivate({ chat: { id: 777, type: "private" }, from: { id: 777 }, date: 1, location: { latitude: 1, longitude: 1 } } as never, agent);
  expect(send).toHaveBeenCalled();
});

it("mp3 без слов → голосовое «расшифруй» → разбирается САМА запись, а не голосовое (третье ревью 29.11.2026)", async () => {
  await bot.handleAssistantPrivate(m({ audio: { file_id: "a3", file_name: "call-9.mp3", duration: 40 } }) as never, agent);
  await bot.handleAssistantPrivate(m({ voice: { file_id: "v3", duration: 2 } }) as never, agent);
  const seen = JSON.stringify([run.mock.calls, errLog.mock.calls]);
  expect(seen).toContain("клиент: двушка в Сино, цена 500 тысяч");
  expect(seen).not.toMatch(/Расшифровка присланной записи[^"]*?расшифруй\n</u);
  expect(media.mock.calls.some((c) => !(c as any)[0].voice && (c as any)[0].audio)).toBe(true);
});
