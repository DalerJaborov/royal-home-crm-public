import { existsSync, readFileSync } from "node:fs";
import { STAFF_TOOL_NAMES } from "../../src/ai/assistant/tools/staffToolNames.js";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { z } from "zod";
import { expect, vi } from "vitest";
import * as shared from "@royal-home/shared";
import * as replies from "../../src/telegram/assistantReply.js";
import { maskAssistantContacts } from "../../src/lib/assistantContacts.js";
import * as participation from "../../src/telegram/assistantGroupParticipation.js";
import * as assistantLimits from "../../src/telegram/assistantLimits.js";
import * as assistantName from "../../src/telegram/assistantName.js";
import * as groupDmClaim from "../../src/telegram/assistantGroupDmClaim.js";
import * as groupPrivacy from "../../src/telegram/assistantGroupPrivacy.js";
import * as phoneTextMask from "../../src/lib/phoneTextMask.js";
import { applyWordFixes, BASE_WORD_FIXES } from "../../src/lib/shabnamWords.js";
import * as groupQuiet from "../../src/telegram/assistantGroupQuiet.js";
import * as nameModelModule from "../../src/telegram/assistantNameModel.js";
import { GROUP_VIDEO_TOO_BIG, groupVideoOf, groupVideoTooBig, liveMediaLabel } from "../../src/telegram/assistantGroupSenses.js";
import { humanizeAssistantText } from "../../src/telegram/assistantHumanText.js";
import { casualizeChatText } from "../../src/telegram/assistantCasualText.js";
import { matchPublicShellRequest } from "../../src/telegram/assistantPublicShellSearch.js";
import { assistantLanguage } from "../../src/ai/assistant/languageRouting.js";
import type { TelegramIncomingMessage } from "../../src/telegram/api.js";
import * as toolReplyModule from "../../src/ai/assistant/toolReply.js";
import * as deletionRefusalModule from "../../src/ai/assistant/deletionRefusal.js";
import { pacingSeriesStub, pacingStub, pacingTimerStub } from "./pacingStub.js";
import * as promiseGuard from "../../src/telegram/assistantPromiseGuard.js";

// Execute the actual adapter and delivery module; all external effects are inert.
const compiled = new Map<string, string>();
function load(name: string, dependencies: Record<string, unknown>) {
  if (!compiled.has(name)) compiled.set(name, ts.transpileModule(
    readFileSync(new URL(`../../src/telegram/${name}.ts`, import.meta.url), "utf8"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText);
  const exports: Record<string, any> = {};
  runInNewContext(compiled.get(name)!, { exports, require: (key: string) => dependencies[key] ?? {},
    Date, Map, Set, Promise, console, setInterval, clearInterval, setTimeout, clearTimeout });
  return exports;
}

export function assistantGroupFixture(options: { timerReactions?: boolean; liveSeries?: boolean } = {}) {
  let registered = true, enabled = true, active = true, role = "DIRECTOR", now = 1000, registeredAt = 0;
  let mutedUntil: Date | null = null, lastProactive: Date | null = null, lastWelcome: Date | null = null, contextEnabledAt: Date | null = null, groupLinked = true, discussionGroupId: string | null = null;
  // Рубильник «Шабнам отвечает в группах без обращения» и память, выключенная командой (24.11.2026).
  let unaddressedOn = true, contextOptOutAt: Date | null = null, byNameOn = true;
  let groupMode = "HELP";
  // Личка спросившего (28.11.2026, приватность группы): куда уходит номер телефона, спрошенный в группе.
  let privateChatId: string | null = "dm-1";
  let permissions = new Set<string>();
  // Рубильники этапа 1 «живой коллеги» (28.11.2026): по умолчанию ВКЛ, как в базе.
  const switchesOff = new Set<string>();
  const offer = vi.fn(async (_msg: unknown, _mode: string) => false);
  // Приветствие нового участника (26.11.2026): один раз на человека в группе — та же форма, что у AssistantGroupPerson.
  const welcomed = new Set<string>();
  const welcomeClaim = vi.fn(async (chatId: string, members: unknown) => {
    let fresh = 0;
    for (const m of Array.isArray(members) ? members : []) {
      if (!m || (m as { is_bot?: boolean }).is_bot || typeof (m as { id?: unknown }).id !== "number") continue;
      const key = `${chatId}:${(m as { id: number }).id}`;
      if (!welcomed.has(key)) { welcomed.add(key); fresh += 1; }
    }
    return fresh;
  });
  const welcome = vi.fn(async (_chatId: string) => true);
  const welcomeRelease = vi.fn(async (_chatId: string, _members: unknown, _now: Date) => {});
  const contextPurge = vi.fn(async (_args: unknown) => ({ count: 0 }));
  const findProperty = vi.fn(async () => ({ kind: "shortId", properties: [{ id: "fixture-property", shortId: 123, price: 630000, currency: "TJS", status: "AVAILABLE", instagramUrl: null as string | null }] }));
  const plain = vi.fn(async (..._args: unknown[]) => ({})), html = vi.fn(async (..._args: unknown[]) => ({}));
  const buttons = vi.fn((...args: unknown[]) => plain(...args));
  const confirm = vi.fn(async () => { throw new Error("Confirmation execution is outside this fixture"); });
  const voice = vi.fn(async (..._args: unknown[]) => true);
  const reaction = vi.fn(async (..._args: unknown[]) => "sent" as "sent" | "unavailable" | "uncertain");
  const indicator = vi.fn(async (..._args: unknown[]) => {});
  const liveChime = vi.fn(async (..._args: unknown[]) => {});
  // Этап 2 «слышит и видит» (28.11.2026): скачивание и модель видео подменены, разбор сообщения настоящий.
  const livePicture = vi.fn(async (_msg: unknown) => ({ mediaType: "image/jpeg", data: "AAAA" }) as { mediaType: string; data: string } | null);
  const describeVideo = vi.fn(async (_msg: unknown) => "Видео: двухкомнатная квартира, свежий ремонт, кухня-гостиная." as string | null);
  const conversationBlock = vi.fn(async (..._args: unknown[]) => "");
  // Имя по смыслу (28.11.2026, assistantNameModel.ts): подмена облегчённой модели. По умолчанию отвечает тем же
  // классом, что регулярки, — прежние ожидания тестов о классах A/B/C остаются в силе; свой ответ — mockResolvedValue.
  const nameModel = vi.fn(async (input: { text: string }) => {
    const verdict = assistantName.assistantNameAddress(input.text);
    return verdict?.kind === "mention" ? "mention" : verdict?.kind === "other" ? "other" : "address";
  });
  const run = vi.fn(async (_history: unknown, _actor: unknown, _options: unknown) => ({ ok: true, reply: "Готово." }));
  const media = vi.fn(async () => ({ extraction: { transcript: "Проверь, пожалуйста." } }));
  const context = vi.fn(async () => [{ occurredAt: new Date(0), text: "Просили обновить цену.", authorLabel: "Умед Примеров" }]);
  const retainTranscript = vi.fn(async (_message: TelegramIncomingMessage, _updateId: number, _agentId: string, _text: string) => {});
  const fast = vi.fn(async () => null as unknown);
  const workQueue = vi.fn(async (_actor: unknown, _scope: "queue") => ({
    scope: "COMPANY_QUEUE", total: 5, withEditor: 2, waitingForEditor: 1,
    items: [132, 194, 201, 210, 215].map(id => ({ code: shared.formatPropertyCode(id) })),
  }));
  const card = vi.fn(async () => true);
  const trashNote = vi.fn(async (_ref: string, _actor: unknown, _language: "ru" | "tg") => null as string | null);
  const publicCatalog = vi.fn(async () => [{ id: 801, crmShortId: 123, price: 630000 }] as
    { id: number; crmShortId: number | null; price: number }[] | null);
  const publicShellReply = vi.fn(async (_request: unknown, _lang: string) => "Квартира меҷӯед ё ҳавлӣ?");
  // Нажатия /start и «меню» (23.11.2026): та же форма, что у таблицы AssistantGroupStartPress.
  const presses: { chatId: string; telegramUserId: string; telegramName: string; pressedAt: Date }[] = [];
  const startPress = {
    upsert: async ({ create: row, update }: any) => {
      const found = presses.find(p => p.chatId === row.chatId && p.telegramUserId === row.telegramUserId);
      if (found) Object.assign(found, update); else presses.push({ ...row });
      return row;
    },
    deleteMany: async ({ where }: any) => {
      const before = presses.length;
      for (let i = presses.length - 1; i >= 0; i--) {
        const p = presses[i];
        if ((where.chatId === undefined || p.chatId === where.chatId)
            && (where.telegramUserId?.in === undefined || where.telegramUserId.in.includes(p.telegramUserId))
            && (where.pressedAt?.lt === undefined || p.pressedAt < where.pressedAt.lt)) presses.splice(i, 1);
      }
      return { count: before - presses.length };
    },
    findMany: async ({ where, take }: any) => presses
      .filter(p => p.chatId === where.chatId && p.pressedAt >= where.pressedAt.gte)
      .sort((a, b) => a.pressedAt.getTime() - b.pressedAt.getTime()).slice(0, take),
  };
  const create = vi.fn(async (input: { skipDuplicates: boolean }) => {
    expect(input.skipDuplicates).toBe(true);
    // Atomic winner, including overlapping async handler invocations.
    const count = registered ? 0 : 1;
    if (count) { registeredAt = now; mutedUntil = null; lastProactive = null; lastWelcome = null; }
    registered = true;
    return { count };
  });
  const dependencies: Record<string, unknown> = {
    "@royal-home/shared": shared,
    zod: { z },
    "./assistantReply.js": replies,
    "./assistantGroupParticipation.js": participation,
    "./assistantPublicShellSearch.js": {
      matchPublicShellRequest,
      replyPublicShellRequest: publicShellReply, readAssistantPublicSiteCatalog: publicCatalog,
    },
    "./assistantGroupContext.js": { loadAssistantTelegramContext: context, retainAssistantTelegramTranscript: retainTranscript },
    "../lib/propertyRefLookup.js": { findPropertiesByRef: findProperty },
    "../ai/assistant/tools/getPropertyWorkStatus.js": { getPropertyWorkList: workQueue },
    // timerReactions: настоящий таймер реакции 2–10 с (ревью 30.11.2026, B1: реакция не держит очередь группы).
    // liveSeries: темп доставки ВКЛ и настоящая очередь серий чата (N-B1: одиночный ответ не ждёт чужую серию).
    "../lib/shabnamPacing.js": (options.timerReactions ? pacingTimerStub : options.liveSeries ? pacingSeriesStub : pacingStub)((c: unknown, m: unknown, e: unknown) => reaction(c, m, e)),
    "./assistantVoice.js": { sendAssistantVoiceReply: voice },
    // Сотрудники и права (10.11.2026): список имён — настоящий, код Google Authenticator — инертная заглушка.
    "../ai/assistant/tools/staffToolNames.js": { STAFF_TOOL_NAMES },
    "./assistantStepUp.js": { bundleNeedsStepUp: async () => false, bundleNeedsStepUpByIds: async () => false, cancelStepUpForBundle: async () => {} },
    "./api.js": { getBotUsername: async () => "fixture_bot", sendMessage: plain, sendHtmlMessage: html,
      sendMessageWithButtons: buttons, sendChatAction: indicator, setMessageReaction: reaction },
    "../db.js": { prisma: { settings: { findUnique: async () => ({ telegramDiscussionGroupId: discussionGroupId, shabnamGroupByNameEnabled: byNameOn }) },
      agent: { findUnique: async () => ({ telegramChatId: privateChatId }), findFirst: async () => ({ id: "fixture-agent" }) },
      assistantGroupStartPress: startPress,
      assistantTelegramGroup: { createMany: create, upsert: async () => { registered = true; },
        findUnique: async ({ where }: { where: { chatId: string } }) => registered && where.chatId === "-100" ? { chatId: "-100", createdAt: new Date(registeredAt), proactiveMutedUntil: mutedUntil, lastProactiveReplyAt: lastProactive, lastJoinWelcomeAt: lastWelcome, contextEnabledAt, contextOptOutAt } : null,
        updateMany: async ({ where, data }: any) => {
          if (!registered || (where.createdAt && where.createdAt.getTime() !== registeredAt)) return { count: 0 };
          if ("contextEnabledAt" in data || "contextOptOutAt" in data) {
            if (where.contextEnabledAt === null && contextEnabledAt) return { count: 0 };
            if ("contextEnabledAt" in data) contextEnabledAt = data.contextEnabledAt;
            if ("contextOptOutAt" in data) contextOptOutAt = data.contextOptOutAt;
            return { count: 1 };
          }
          if ("lastProactiveReplyAt" in data) {
            if (mutedUntil && mutedUntil.getTime() > now || lastProactive && lastProactive.getTime() > now - participation.PROACTIVE_GROUP_INTERVAL_MS) return { count: 0 };
            lastProactive = data.lastProactiveReplyAt;
          } else if ("lastJoinWelcomeAt" in data) {
            if (mutedUntil && mutedUntil.getTime() > now || lastWelcome && lastWelcome.getTime() > now - participation.GROUP_WELCOME_INTERVAL_MS) return { count: 0 };
            lastWelcome = data.lastJoinWelcomeAt;
          } else mutedUntil = data.proactiveMutedUntil;
          return { count: 1 };
        },
        deleteMany: async () => { registered = false; return { count: 1 }; } },
      assistantTelegramContext: { deleteMany: contextPurge } } },
    // Клон голоса и язык по сообщению (29.11.2026): в этом тесте не участвуют.
    "./voiceCloneBot.js": { handleVoiceCloneMessage: async () => false, handleVoiceCloneCallback: async () => false },
    "./chatLanguage.js": { noteChatLang: async () => null, chatLang: async () => (globalThis as { __fixtureChatLang?: "ru" | "tg" }).__fixtureChatLang ?? "ru" },
    "./assistantGroupNewcomer.js": { offerTelegramLinkToNewcomer: offer, claimNewMemberWelcome: welcomeClaim, markGroupPeopleKnown: async () => undefined, releaseNewMemberWelcome: welcomeRelease, sendColleagueWelcome: welcome },
    "./assistantName.js": assistantName,
    // Кнопка «Подключиться» (этап 3): своё нажатие разбирает assistantGroupLink.ts, здесь мимо.
    "./assistantGroupLink.js": { handleGroupLinkCallback: async () => false },
    // Неделя Шабнам (06.12.2026): сверка обещаний настоящая; след карточки, «да» словами и день рождения требуют базы.
    "./assistantPromiseGuard.js": promiseGuard,
    "./assistantCardTrail.js": { rememberAssistantCard: async () => {} },
    "./assistantCardExpiry.js": { pressButtonReply: async () => null },
    "../lib/shabnamRoles/birthdayCheck.js": { handleBirthdayDenial: async () => false, handleBirthdayCheckCallback: async () => false },
    // Роли Шабнам (28.11.2026): запись обещаний из группы и стикеры поздравлений к проверкам группы не относятся.
    "../lib/shabnamRoles/promises.js": { notePromiseFromGroup: async () => null },
    "../lib/shabnamWordLearning.js": { noteWordCorrectionFromGroup: async () => ({ kind: "none" }) },
    "../lib/shabnamRoles/stickers.js": { handleCelebrationSticker: async () => false },
    // «Забудь про меня» (жизнь Шабнам, 29.11.2026): своя проверка в shabnam-life-owner-and-forget; здесь — не просьба.
    "../lib/shabnamLife/memory.js": { isForgetMeRequest: () => false, forgetPerson: async () => 0, FORGET_REPLY_RU: () => "", FORGET_REPLY_TG: () => "" },
    "./assistantGroupPrivacy.js": groupPrivacy,
    // Маска номера в доставке — настоящая (чистая функция). Право получателя в личке — то же правило, что
    // staffNotice.recipientSeesPhones: номер виден только при ОБОИХ правах (клиента и собственника).
    "../lib/phoneTextMask.js": phoneTextMask,
    "./staffNotice.js": { recipientSeesPhones: async () => permissions.has("clients.viewPhone") && permissions.has("properties.viewOwners") },
    "./assistantGroupQuiet.js": groupQuiet,
    "./assistantGroupDmClaim.js": groupDmClaim,
    "./assistantNameModel.js": { ...nameModelModule, classifyAssistantNameByModel: nameModel },
    "./assistantGroupSenses.js": { GROUP_VIDEO_TOO_BIG, groupVideoOf, groupVideoTooBig, liveMediaLabel, livePictureOf: livePicture, describeGroupVideo: describeVideo, groupConversationBlock: conversationBlock, privateDialogBlock: async () => "" },
    // Текст без признаков ИИ (28.11.2026): рубильник по умолчанию ВКЛ, как в базе.
    "./assistantHumanText.js": { humanizeAssistantText, humanizeAssistantTextIfOn: async (text: string) => switchesOff.has("shabnamHumanTextEnabled") ? text : humanizeAssistantText(text) },
    // Написание слов (22.12.2026): настоящая правка со вшитыми парами, без базы.
    "../lib/shabnamWords.js": { fixShabnamWords: async (text: string) => applyWordFixes(text, BASE_WORD_FIXES) },
    "./assistantCasualText.js": { casualizeChatTextIfOn: async (text: string, ctx: Parameters<typeof casualizeChatText>[1]) => switchesOff.has("shabnamCasualChatEnabled") ? text : casualizeChatText(text, ctx) },
    "../lib/automationSwitches.js": { automationSwitchOn: async (key: string) => switchesOff.has(key) ? false : key === "shabnamGroupLiveEnabled" ? false : key !== "shabnamGroupUnaddressedEnabled" || unaddressedOn },
    "../lib/telegramAgentLink.js": { findAgentByTelegramUserId: async (id: string) => groupLinked ? { id: `test-${id}`, fullName: "Fixture" } : null },
    "../auth/middleware.js": { loadAgentAccess: async () => ({ isActive: active, role, permissions: new Set(permissions) }) },
    "../ai/assistant.js": { isAiAssistantEnabled: async () => enabled, runAssistantDetailed: run, assistantErrorMessage: (code: string) => code },
    // Чистые правила без базы (29.11.2026): настоящие модули, а не заглушки — иначе {} отрезает их молча.
    "../ai/assistant/toolReply.js": toolReplyModule,
    "../ai/assistant/deletionRefusal.js": deletionRefusalModule,
    "../ai/assistant/tools/propertyPresenter.js": { trashedPropertyNoteFor: trashNote },
    "../ai/assistant/actor.js": { actorFromAccess: (id: string) => ({ id }) },
    "../ai/assistant/tools/index.js": { listAssistantToolPlugins: () => [
      { level: "C", name: "change_property_price" }, { level: "C", name: "send_to_remake" }, { level: "B", name: "add_client_note" },
    ] },
    "../ai/assistant/languageRouting.js": { assistantLanguage },
    "../ai/assistant/moneyBudget.js": { createAssistantMoneyWallet: () => ({}) },
    "../ai/assistantFastPath.js": { parseFastPathIntent: (text: string) => /ОБ-/i.test(text) ? { kind: "property-code" } : null,
      tryAssistantFastPath: fast },
    "../ai/untrustedContent.js": { wrapUntrusted: (_kind: string, text: string) => `<untrusted>${text}</untrusted>` },
    "../lib/assistantContacts.js": { maskAssistantContacts },
    "../lib/agentAiActionCap.js": { claimAgentAiAction: async () => ({ allowed: true }) },
    "../lib/assistantActions.js": { confirmAssistantAction: confirm },
    "../lib/aiAssistantAudit.js": {
      logAssistantToolCall: async () => {},
      logAssistantTurn: async () => {},
      logAssistantFastPathTurn: async () => {},
    },
    "./assistantReadResults.js": { sendTelegramPropertyCard: card },
    "./assistantMedia.js": { handleAssistantMedia: media },
    "../lib/systemError.js": { logSystemError: async () => {} },
    "../lib/describeError.js": { describeError: (err: unknown) => String(err) },
    // «Живая» беседа (25.11.2026) выключена: старые проверки группы её не касаются, свои тесты у assistant-group-live.
    "./assistantGroupLive.js": { resolveGroupMode: () => groupMode, parseGroupModeWord: () => null, GROUP_MODE_CONFIRMATION: {}, runLiveChime: liveChime },
    "./assistantLimits.js": assistantLimits,
    "../lib/shutdownState.js": { trackBackgroundTask: <T>(promise: Promise<T>) => promise },
    // Админ-класс скрыт на ходе с файлом (director-control, 29.11.2026): в адаптере группы — пустой список.
    "../lib/assistantAdminGuard.js": { ADMIN_TOOL_NAMES: [] },
    // Вторая кнопка на необратимое (29.11.2026): своя проверка в tests/assistant-second-confirm.test.ts.
    "./assistantSecondConfirm.js": { secondConfirmGate: async () => "pass" },
  };
  // This module is absent from the older comparison revision.
  if (existsSync(new URL("../../src/telegram/assistantGroupPhrases.ts", import.meta.url))) {
    dependencies["./assistantGroupPhrases.js"] = load("assistantGroupPhrases", dependencies);
  }
  dependencies["./assistantGroupPublicListing.js"] = load("assistantGroupPublicListing", dependencies);
  // Фото с обращением в группе (28.11.2026) идёт той же дверью приложенного файла, что и в личке.
  dependencies["./assistantAttachedRequest.js"] = load("assistantAttachedRequest", {
    ...dependencies, "../ai/assistant/tools/index.js": dependencies["../ai/assistant/tools/index.js"],
  });
  dependencies["./assistantDelivery.js"] = load("assistantDelivery", dependencies);
  dependencies["./assistantPropertyPages.js"] = load("assistantPropertyPages", dependencies);
  const adapter = load("assistantBot", dependencies);
  // Долгий ход помощницы уходит из очереди группы (runInAssistantLane); тест ждёт и его ответ.
  const sendAndWait = async (msg: Record<string, unknown>, updateId?: number) => {
    const handled = await adapter.handleAssistantGroupMessage(msg, updateId);
    await adapter.takeDeferredAssistantReply?.(msg);
    return handled;
  };
  adapter.setGroupClockForTests(() => now);
  const message = (text = "", extra: Partial<TelegramIncomingMessage> = {}) => ({
    chat: { id: -100, type: "supergroup" }, from: { id: 1 }, message_id: 10, text, ...extra,
  });
  return { adapter, presses, offer, welcome, welcomeClaim, contextPurge, nameModel, livePicture, describeVideo, conversationBlock,
    setUnaddressed: (value: boolean) => { unaddressedOn = value; },
    setByName: (value: boolean) => { byNameOn = value; },
    setPrivateChat: (value: string | null) => { privateChatId = value; },
    setPermissions: (value: string[]) => { permissions = new Set(value); },
    setSwitch: (key: string, value: boolean) => { if (value) switchesOff.delete(key); else switchesOff.add(key); },
    setGroupMode: (value: "LISTEN" | "HELP" | "LIVE") => { groupMode = value; },
    memory: () => ({ contextEnabledAt, contextOptOutAt }), plain, html, voice, reaction, indicator, buttons, confirm, run, liveChime, media, fast, workQueue, card, trashNote, create, findProperty, context, retainTranscript, publicCatalog, publicShellReply,
    setContext: (value: boolean) => { contextEnabledAt = value ? new Date(now) : null; },
    // Тишина, записанная в базу мимо этого процесса (другой процесс, инструмент модели): только поле, без stopPacedSeries.
    muteInDb: (milliseconds: number) => { mutedUntil = new Date(now + milliseconds); },
    setLinked: (value: boolean) => { groupLinked = value; },
    setDiscussion: (value: string) => { discussionGroupId = value; },
    message, send: (text = "", extra: Partial<TelegramIncomingMessage> = {}, updateId?: number) =>
      sendAndWait(message(text, extra), updateId),
    setRegistered: (value: boolean) => { registered = value; }, setEnabled: (value: boolean) => { enabled = value; },
    setRole: (value: string) => { role = value; }, setActive: (value: boolean) => { active = value; },
    advance: (milliseconds: number) => { now += milliseconds; } };
}
