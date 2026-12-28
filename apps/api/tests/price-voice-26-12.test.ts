import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { PermissionId } from "@royal-home/shared";

/**
 * «ПОМЕНЯЙ ЦЕНУ, ОЗВУЧЬ, ВЫЛОЖИ» ЧЕРЕЗ ШАБНАМ (26.12.2026). Настоящая просьба: «279-а 1 миллиону 290 ҳазор озвучка кунед,
 * пост кунед». Было: голос с 1 290 000 заказан, карточка осталась на 1 292 000, ролик вышел с двумя разными ценами.
 *
 * База настоящая (стенд). Telegram, push, соцсети, сайт и голос подменены: наружу не уходит ничего (fetch падает).
 */
const out = vi.hoisted(() => ({ push: vi.fn(async () => 1), pushMany: vi.fn(async (_ids: string[], _message: unknown) => 0), captions: vi.fn(async () => ({ caption: "", updated: [], failed: [], manual: [] })), sendBack: vi.fn(async () => ({ ok: true as const, queued: false })) }));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendMessage: vi.fn(async () => ({ message_id: 1 })), sendDocumentFile: vi.fn(async () => ({ message_id: 2 })), isTelegramEnabled: () => false,
}));
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()), sendPushToAgent: out.push, sendPushToAgents: out.pushMany,
}));
vi.mock("../src/lib/publishedVideoFix.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/publishedVideoFix.js")>()), refreshPublishedCaptions: out.captions, sendBackToMontajer: out.sendBack,
}));
vi.mock("../src/lib/siteSync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/siteSync.js")>()),
  resyncPhotosIfPublished: vi.fn(async () => {}), syncPropertiesToSite: vi.fn(async () => ({ ok: true, results: [] })),
}));
vi.mock("../src/lib/localVideoStorage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/localVideoStorage.js")>()), localVideoFilePath: (key: string) => `/stand/${key}`,
}));

const { prisma } = await import("../src/db.js");
await import("../src/ai/assistant/tools/index.js");
const flow = await import("../src/lib/narrationAutoFlow.js");
const { narrationFacts, narrationHash, narrationVoicePriceBlock } = await import("../src/lib/propertyNarration.js");
const { narrationClipRoute } = await import("../src/lib/narrationClipRoute.js");
const { narrationForecast } = await import("../src/lib/narrationForecast.js");
const { clipVoicePriceProblem } = await import("../src/lib/clipVoicePrice.js");
const { narrationSpokenPrice } = await import("@royal-home/shared");
const { createPendingAssistantAction, confirmAssistantAction, AssistantActionError } = await import("../src/lib/assistantActions.js");
const { publishApprovedPost } = await import("../src/lib/socialPublish.js");
const { publishPropertyInstagramStories } = await import("../src/lib/instagramStories.js");
const { publishHandoffNow, blockWrongVoicePriceBeforePublish } = await import("../src/lib/videoHandoff.js");
const { videoHandoffDir } = await import("../src/upload.js");
const { narrationRenewal } = await import("../src/lib/narrationPlan.js");
const { clipVoicePriceAlarmJob } = await import("../src/jobs/clipVoicePriceAlarm.js");
const { cleanupAssistantActionAgents } = await import("./helpers/assistantActionFixture.js");

const runId = Date.now();
const tail = runId.toString().slice(-6);
const TEMPLATES = [{ id: "ru-test-31", name: "С ценой", lang: "ru" as const, text: "В продаже {вид}. Площадь {площадь} метров. Цена {цена}." }];
const CONFIG = { modelId: "eleven_v4", voices: [{ id: "voiceA", name: "Алина" }], templates: TEMPLATES, autoGenerate: true, ownMusicRemix: true, ownMusicRemixSince: "2020-01-01T00:00:00.000Z" };
const PERMS: PermissionId[] = ["properties.requestChange"];
/** Тексты с ценой 1 290 000 — как их присылали: таджикский цифрами со словами, словами, русский. */
const VOICE_1290 = [
  "Хонаи дуҳуҷрагӣ дар фурӯш. Масоҳаташ 64 метр. Нархаш 1 миллиону 290 ҳазор сомонӣ. Занг занед.",
  "Хонаи дуҳуҷрагӣ дар фурӯш. Нархаш як миллиону дусаду навад ҳазор сомонӣ. Занг занед.",
  "В продаже двухкомнатная квартира. Цена один миллион двести девяносто тысяч сомони. Звоните.",
  "В продаже двухкомнатная квартира. Цена 1 290 000 сомони. Звоните.",
];
let districtId = "", agentId = "", trackId = "";
const propertyIds: string[] = [];
let settingsBefore: { propertyNarrationConfig: unknown; autoPublishEnabled: boolean } | null = null;
const envBefore = { mode: process.env.CRM_NARRATION_EXECUTION_MODE, key: process.env.ELEVENLABS_API_KEY };
const act = { get agentId() { return agentId; }, channel: "telegram" as const, telegramPrivate: true, can: (p: PermissionId) => PERMS.includes(p) };

const setConfig = (extra: Record<string, unknown> = {}) => prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", propertyNarrationConfig: { ...CONFIG, ...extra } }, update: { propertyNarrationConfig: { ...CONFIG, ...extra } } });

/** Объект агента с вышедшим роликом; файл ролика на диске. */
async function seedProperty(data: Record<string, unknown> = {}) {
  const name = `${randomUUID()}.mp4`;
  await fs.mkdir(videoHandoffDir, { recursive: true });
  await fs.writeFile(path.join(videoHandoffDir, name), "clip");
  const p = await prisma.property.create({ data: { title: `Цена и голос-${runId}`, type: "APARTMENT", rooms: 2, areaSqm: 64, floor: 3, totalFloors: 9, price: 1292000, currency: "TJS", districtId, address: `Сино, ${propertyIds.length + 1}`,
    condition: "GOOD", status: "AVAILABLE", assignedAgentId: agentId, createdById: agentId, publishedOnSite: true, publishedChannels: ["FACEBOOK", "TELEGRAM", "INSTAGRAM", "TIKTOK"], videoHandoffStatus: "RECEIVED",
    videoHandoffReceivedAt: new Date(), videoHandoffFinalPath: `/uploads/handoff/${name}`, videoHandoffLastFactsText: "Район: Сино", ...data } as never, include: { district: true } });
  propertyIds.push(p.id);
  return p;
}
async function seedVersion(propertyId: string, script: string, extra: Record<string, unknown> = {}) {
  const p = await prisma.property.findUniqueOrThrow({ where: { id: propertyId }, include: { district: true } });
  const facts = narrationFacts(p);
  const latest = await prisma.propertyNarrationVersion.findFirst({ where: { propertyId }, orderBy: { revision: "desc" } });
  return prisma.propertyNarrationVersion.create({ data: { propertyId, revision: (latest?.revision ?? 0) + 1, script, factsSnapshot: facts, factsHash: narrationHash(facts), voiceId: "voiceA", modelId: "eleven_v4", status: "READY",
    storageKey: `${propertyId}/${randomUUID()}.mp3`, createdById: agentId, requestKey: randomUUID(), source: "AGENT", templateId: "ru-test-31", language: "ru", ...extra } });
}
const deliver = (propertyId: string, versionId: string) => prisma.propertyNarrationDelivery.create({ data: { propertyId, versionId, editorId: null, mode: "AUDIO_ONLY", status: "SENT", requestKey: randomUUID(), createdById: agentId,
  plan: { factsHash: "x", recipientHash: "y", files: [], sourcesHash: "z" }, executionMode: "LIVE", deliveredAt: new Date() } });
const approve = (v: { id: string; propertyId: string; revision: number }, extra: Record<string, unknown> = { releaseAsked: true }) =>
  flow.approveNarrationVersion({ propertyId: v.propertyId, versionId: v.id, expectedRevision: v.revision, actorId: agentId, isManager: false, actorRole: "AGENT", ...extra });
const text = (v: unknown) => JSON.stringify(v);

beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("в тестах наружу нельзя"); }));
  districtId = (await prisma.district.create({ data: { name: `Цена и голос ${runId}` } })).id;
  agentId = (await prisma.agent.create({ data: { fullName: "Агент Цены", phone: `+99294${tail}7`, role: "AGENT", passwordHash: await bcrypt.hash("testpass123", 4) } })).id;
  settingsBefore = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { propertyNarrationConfig: true, autoPublishEnabled: true } });
  trackId = (await prisma.narrationMusicTrack.create({ data: { title: "Трек", storageKey: `music/${randomUUID()}.mp3`, format: "mp3", durationSec: 60, sizeBytes: 1, createdById: agentId } as never })).id;
  process.env.CRM_NARRATION_EXECUTION_MODE = "LIVE";
  process.env.ELEVENLABS_API_KEY = "test-key-not-real";
});
beforeEach(async () => { vi.clearAllMocks(); await setConfig(); await prisma.settings.update({ where: { id: "singleton" }, data: { autoPublishEnabled: true } }); });
afterAll(async () => {
  process.env.CRM_NARRATION_EXECUTION_MODE = envBefore.mode;
  if (envBefore.key === undefined) delete process.env.ELEVENLABS_API_KEY; else process.env.ELEVENLABS_API_KEY = envBefore.key;
  if (envBefore.mode === undefined) delete process.env.CRM_NARRATION_EXECUTION_MODE;
  vi.unstubAllGlobals();
  await prisma.settings.update({ where: { id: "singleton" }, data: { propertyNarrationConfig: (settingsBefore?.propertyNarrationConfig ?? {}) as object, autoPublishEnabled: settingsBefore?.autoPublishEnabled ?? false } }).catch(() => {});
  for (const p of await prisma.property.findMany({ where: { id: { in: propertyIds } }, select: { videoHandoffFinalPath: true } })) if (p.videoHandoffFinalPath) await fs.rm(path.join(videoHandoffDir, path.basename(p.videoHandoffFinalPath)), { force: true });
  await prisma.narrationMusicTrack.deleteMany({ where: { id: trackId } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await cleanupAssistantActionAgents([agentId]);
  await prisma.district.deleteMany({ where: { id: districtId } });
});

describe("цена в голосе = цена карточки", () => {
  it.each(VOICE_1290)("request_narration с новой ценой при карточке 1 292 000 — отказ с подсказкой, ничего не заказано: %s", async (script) => {
    const p = await seedProperty();
    const error = await createPendingAssistantAction(act, "request_narration", { ref: String(p.shortId), script }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AssistantActionError);
    expect(error).toMatchObject({ status: 409, code: "PRICE_MISMATCH" });
    expect((error as Error).message).toMatch(/1 290 000/u);
    expect((error as Error).message).toMatch(/1 292 000/u);
    expect((error as Error).message).toContain("change_property_price");
    // Общая дверь отказывает и в обход инструмента: «Править текст» в Telegram, экран, мастер.
    expect(await flow.requestAutoNarration({ propertyId: p.id, actorId: agentId, source: "AGENT", script })).toMatchObject({ status: "INVALID", error: expect.stringMatching(/1 290 000/u) });
    expect(await prisma.propertyNarrationVersion.count({ where: { propertyId: p.id } })).toBe(0);
  });
  it.each(VOICE_1290)("та же цена в карточке — озвучка заказывается: %s", async (script) => {
    const p = await seedProperty({ price: 1290000 });
    expect(await flow.requestAutoNarration({ propertyId: p.id, actorId: agentId, source: "AGENT", script })).toMatchObject({ status: "QUEUED" });
  });
  it("мастер нового объекта: свой текст с чужой ценой не принимается", async () => {
    expect(await flow.wizardNarrationTextRejection({ script: VOICE_1290[0] }, { price: 1292000, currency: "TJS" })).toMatch(/1 290 000/u);
    expect(await flow.wizardNarrationTextRejection({ script: VOICE_1290[0] }, { price: 1290000, currency: "TJS" })).toBeNull();
  });
  it("уже готовую озвучку с чужой ценой нельзя одобрить и нельзя свести, даже если она одобрена до выкатки", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id, VOICE_1290[1]!);
    expect(await approve(v)).toBe("PRICE_MISMATCH");
    await prisma.propertyNarrationVersion.update({ where: { id: v.id }, data: { approvedAt: new Date(), approvedById: agentId, releaseAskedAt: new Date() } });
    expect(await flow.afterNarrationApproved(p.id, v.id)).not.toBe("CRM_REMIX");
    expect(await flow.remixFromMaster(p.id)).toBe("SKIPPED");
  });
  it("сомнительная сумма не держит, но видна человеку на карточке подтверждения", async () => {
    const p = await seedProperty();
    const script = "В продаже двухкомнатная квартира. Рядом школа, ремонт на 120 тысяч сомони уже сделан. Звоните.";
    expect(narrationSpokenPrice(script, { price: 1292000, currency: "TJS" }).status).toBe("UNSURE");
    const pending = await createPendingAssistantAction(act, "request_narration", { ref: String(p.shortId), script });
    expect(text(pending.preview)).toMatch(/120 000/u);
    expect(text(pending.preview)).toMatch(/1 292 000/u);
  });
  it("другие факты против карточки — предупреждение на карточке подтверждения", async () => {
    const p = await seedProperty();
    const pending = await createPendingAssistantAction(act, "request_narration", { ref: String(p.shortId), script: "В продаже трёхкомнатная квартира на пятом этаже, площадь 80 метров. Цена 1 292 000 сомони." });
    expect(text(pending.preview)).toMatch(/комнат/u);
    expect(text(pending.preview)).toMatch(/этаж/u);
    expect(text(pending.preview)).toMatch(/площадь/u);
  });
});

describe("последняя дверь перед сетью: ролик с чужой ценой не выходит ни одним путём", () => {
  it.each(["наложила CRM", "вклеил монтажёр"])("голос 1 290 000 (%s), карточка 1 292 000", async (how) => {
    const p = await seedProperty({ price: 1290000 });
    const v = await seedVersion(p.id, VOICE_1290[2]!, { approvedAt: new Date(), approvedById: agentId });
    if (how === "наложила CRM") await prisma.property.update({ where: { id: p.id }, data: { videoMasterNarrationVersionId: v.id } });
    else await deliver(p.id, v.id);
    expect(await clipVoicePriceProblem(p.id)).toBeNull();
    await prisma.property.update({ where: { id: p.id }, data: { price: 1292000 } });
    expect(await clipVoicePriceProblem(p.id)).toMatch(/1 290 000.*1 292 000/u);
    const results = await publishApprovedPost({ propertyId: p.id, localVideoPath: "/нет/такого.mp4", caption: "x" } as never);
    expect(results.length).toBeGreaterThan(3);
    for (const r of results) expect(r).toMatchObject({ ok: false, error: expect.stringContaining("1 290 000") });
    expect(await publishHandoffNow(p.id)).toMatchObject({ ok: false, error: expect.stringContaining("1 290 000") });
    expect(await publishPropertyInstagramStories(p.id, "/нет/такого.mp4", { force: true })).toMatchObject({ publishedParts: 0, error: expect.stringContaining("1 290 000") });
    expect(await blockWrongVoicePriceBeforePublish(p.id, p.shortId)).toBe(true);
    expect((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).scheduledPublishReason).toContain("1 290 000");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("ролик без голоса и голос без цены проходят", async () => {
    const p = await seedProperty();
    expect(await clipVoicePriceProblem(p.id)).toBeNull();
    const v = await seedVersion(p.id, "В продаже двухкомнатная квартира. Звоните.");
    await prisma.property.update({ where: { id: p.id }, data: { videoMasterNarrationVersionId: v.id } });
    expect(await clipVoicePriceProblem(p.id)).toBeNull();
  });
});

describe("«279-а 1 миллиону 290 ҳазор озвучка кунед, пост кунед»: одна карточка, честный ответ", () => {
  it("цена меняется первой, озвучка собирается с ней, площадки названы по именам, ролик без голоса выйдет после одобрения", async () => {
    const p = await seedProperty();
    const pending = await createPendingAssistantAction(act, "change_property_price", { ref: String(p.shortId), newPrice: 1290000, renewVoice: true });
    const card = text(pending.preview);
    for (const word of ["сайт", "Facebook", "Telegram", "Instagram", "TikTok", "со старой ценой", "прослушать и одобрить"]) expect(card).toContain(word);
    expect(await prisma.propertyNarrationVersion.count({ where: { propertyId: p.id } })).toBe(0);

    const { action } = await confirmAssistantAction(pending.id, act);
    expect(action.status).toBe("EXECUTED");
    const after = await prisma.property.findUniqueOrThrow({ where: { id: p.id } });
    expect(Number(after.price)).toBe(1290000);
    const answer = text(action.result);
    expect(answer).not.toContain("Есть площадки, где нужна ручная правка");
    for (const word of ["Instagram", "TikTok", "Facebook", "осталась со старой ценой"]) expect(answer).toContain(word);
    // Первая озвучка собрана CRM из карточки: цена в ней та же.
    const v = await prisma.propertyNarrationVersion.findFirstOrThrow({ where: { propertyId: p.id } });
    expect(narrationSpokenPrice(v.script, { price: "1290000", currency: "TJS" }).status).toBe("MATCH");
    expect(narrationVoicePriceBlock(v, after)).toBeNull();
    // Одобрение не проставлено заранее: ролик без нашего голоса выпускает только человек, послушав.
    expect(v.approvedAt).toBeNull();
    expect(v.releaseAskedAt).toBeNull();

    // Голос готов — человек одобряет — ролик уходит на наложение.
    await prisma.propertyNarrationVersion.update({ where: { id: v.id }, data: { status: "READY", storageKey: `${p.id}/v.mp3` } });
    expect(await approve({ ...v, propertyId: p.id })).toBe("AUDIO_APPROVED");
    expect(await flow.afterNarrationApproved(p.id, v.id)).toBe("CRM_REMIX");
    expect(out.sendBack).not.toHaveBeenCalled();
  });
  it("без просьбы озвучить: озвучки CRM не было — ответ прямо говорит, что ролик останется прежним и что делать", async () => {
    const p = await seedProperty();
    const pending = await createPendingAssistantAction(act, "change_property_price", { ref: String(p.shortId), newPrice: 1290000 });
    expect(text(pending.preview)).toMatch(/останется прежним/u);
    const { action } = await confirmAssistantAction(pending.id, act);
    expect(text(action.result)).toMatch(/останется прежним/u);
    expect(await prisma.propertyNarrationVersion.count({ where: { propertyId: p.id } })).toBe(0);
  });
  it("забронированный объект (заявка руководителю): сразу ничего не меняется, и про озвучку сказано прямо", async () => {
    const p = await seedProperty({ status: "RESERVED" });
    const pending = await createPendingAssistantAction(act, "change_property_price", { ref: String(p.shortId), newPrice: 1290000, renewVoice: true });
    expect(text(pending.preview)).toMatch(/Озвучка и ролик сейчас не заказываются/u);
    expect(Number((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).price)).toBe(1292000);
  });
  it("описание своего объекта меняется через Шабнам; про сайт и посты сказано честно", async () => {
    const p = await seedProperty();
    const pending = await createPendingAssistantAction(act, "request_property_change", { ref: String(p.shortId), kind: "CARD_DATA", patch: { description: "Тёплая квартира, рядом школа и рынок." } });
    expect(text(pending.preview)).toContain("рядом школа и рынок");
    const { action } = await confirmAssistantAction(pending.id, act);
    expect((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).description).toBe("Тёплая квартира, рядом школа и рынок.");
    expect(text(action.result)).toMatch(/На сайте обновится/u);
    expect(text(action.result)).toMatch(/посты остались прежними/u);
    expect(out.captions).not.toHaveBeenCalled();
  });
});

describe("ролик без голоса CRM: только по просьбе человека, не волной", () => {
  const GOOD = "В продаже двухкомнатная квартира. Цена 1 292 000 сомони. Звоните.";
  it("одобренная раньше озвучка (как 184, 192, 197) сама не выходит; новое «Одобрить» человека выпускает", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id, GOOD, { approvedAt: new Date(), approvedById: agentId });
    expect(await flow.afterNarrationApproved(p.id, v.id)).toBe("NOT_RELEASED");
    expect(await flow.narrationRemixPending(p.id)).toBe(false);
    const fresh = await prisma.propertyNarrationVersion.findUniqueOrThrow({ where: { id: v.id } });
    expect(await flow.narrationAwaitsHuman(p.id, p, fresh)).toBe(true);
    expect(await approve(v)).toBe("AUDIO_APPROVED");
    expect(await flow.narrationRemixPending(p.id)).toBe(true);
  });
  it("одобрение заранее (approveAsId) и проход BACKFILL отметку выпуска не ставят", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id, GOOD);
    expect(await approve(v, {})).toBe("AUDIO_APPROVED");
    expect(await flow.narrationRemixPending(p.id)).toBe(false);
    const q = await seedProperty();
    const b = await seedVersion(q.id, GOOD, { source: "BACKFILL" });
    expect(await approve(b, { releaseAsked: true, actorRole: "DIRECTOR", isManager: true })).toBe("AUDIO_APPROVED");
    expect(await flow.narrationRemixPending(q.id)).toBe(false);
  });
  it.each([
    ["рубильник выключен", { voicelessRemix: false }, {}, "VOICELESS_OFF"],
    ["своя музыка выключена", { ownMusicRemix: false }, {}, "MUSIC_OFF"],
    ["файла ролика нет", {}, { videoHandoffFinalPath: "/uploads/handoff/нет-файла.mp4" }, "FILE_MISSING"],
    // Цена на картинке — по проверенным кадрам ролика (28.12.2026), а не по строке «Цена:» в задании монтажёру.
    ["в кадре старая цена", {}, { clipFramePriceStatus: "PRICE", clipFramePriceAmount: 1_300_000, clipFramePriceCurrency: "TJS" }, "PICTURE_OLD_PRICE"],
  ] as const)("%s — честный отказ с причиной, старый пост на месте", async (_n, config, data, code) => {
    await setConfig(config);
    const p = await seedProperty(data);
    if ("clipFramePriceStatus" in data) await prisma.property.update({ where: { id: p.id }, data: { clipFramePriceFor: p.videoHandoffFinalPath } });
    expect(await narrationClipRoute(p.id)).toMatchObject({ kind: "NONE", code });
    const f = await narrationForecast(p.id);
    expect(f).toMatchObject({ releases: false, code });
    expect(f.ru.length).toBeGreaterThan(30);
    const v = await seedVersion(p.id, GOOD);
    await approve(v);
    expect(await flow.afterNarrationApproved(p.id, v.id)).toBe("NOT_RELEASED");
    expect(await flow.remixFromMaster(p.id)).toBe("SKIPPED");
    expect((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).publishedChannels).toEqual(p.publishedChannels);
  });
  it("бронь и выключенная автопубликация: время выхода не обещаем", async () => {
    const p = await seedProperty({ status: "RESERVED" });
    expect(await narrationForecast(p.id)).toMatchObject({ releases: false, code: "STATUS", publishAt: null, voiceless: true });
    const q = await seedProperty();
    await prisma.settings.update({ where: { id: "singleton" }, data: { autoPublishEnabled: false } });
    expect(await narrationForecast(q.id)).toMatchObject({ releases: false, code: "AUTOPUBLISH_OFF", publishAt: null });
    await prisma.settings.update({ where: { id: "singleton" }, data: { autoPublishEnabled: true } });
    expect(await narrationForecast(q.id)).toMatchObject({ releases: true, voiceless: true });
  });
  it("что в кадре, узнать нельзя — человек предупреждён до подтверждения", async () => {
    const p = await seedProperty({ videoHandoffLastFactsText: null });
    const pending = await createPendingAssistantAction(act, "request_narration", { ref: String(p.shortId), release: true });
    expect(text(pending.preview)).toMatch(/картинк|кадр/u);
    expect(text(pending.preview)).toMatch(/После одобрения/u);
  });
});

describe("ревью 9a3d70f98: чужая цена рядом с ремонтом, прежняя озвучка в работе, та же цена, пуш не вовремя", () => {
  const OLD_TEXT = "Хонаи дуҳуҷрагӣ бо таъмири хуб, нархаш 1 миллиону 290 ҳазор сомонӣ. Ипотека ҳаст.";
  it("«бо таъмири хуб, нархаш 1 миллиону 290 ҳазор» не проходит ни заказ, ни одобрение, ни последнюю дверь", async () => {
    const p = await seedProperty();
    expect(await flow.requestAutoNarration({ propertyId: p.id, actorId: agentId, source: "AGENT", script: OLD_TEXT })).toMatchObject({ status: "INVALID", error: expect.stringContaining("1 290 000") });
    const v = await seedVersion(p.id, OLD_TEXT);
    expect(await approve(v)).toBe("PRICE_MISMATCH");
    await prisma.property.update({ where: { id: p.id }, data: { videoMasterNarrationVersionId: v.id } });
    expect(await clipVoicePriceProblem(p.id)).toMatch(/1 290 000.*1 292 000/u);
  });
  it("прежняя цена карточки из снимка версии держит и там, где сама сумма сомнительна", async () => {
    const p = await seedProperty({ price: 400000 });
    const v = await seedVersion(p.id, "В продаже квартира. Взнос 400 000 сомони. Звоните.");
    expect(narrationVoicePriceBlock(v, { price: 1292000, currency: "TJS" })?.code).toBe("PRICE_MISMATCH");
    expect(narrationVoicePriceBlock({ script: v.script }, { price: 1292000, currency: "TJS" })).toBeNull();
  });

  it("цену сменили, пока прежний голос готовится: новая версия стоит сразу, обещание честное", async () => {
    const p = await seedProperty();
    const running = await seedVersion(p.id, "В продаже квартира. Цена 1 292 000 сомони.", { status: "GENERATING", storageKey: null, generationStartedAt: new Date() });
    const pending = await createPendingAssistantAction(act, "change_property_price", { ref: String(p.shortId), newPrice: 1290000, renewVoice: true });
    expect(text(pending.preview)).toMatch(/ещё готовится прежняя/u);
    await confirmAssistantAction(pending.id, act);
    const next = await prisma.propertyNarrationVersion.findFirstOrThrow({ where: { propertyId: p.id }, orderBy: { revision: "desc" } });
    expect(next).toMatchObject({ revision: running.revision + 1, status: "DRAFT", source: "AUTO" });
    expect(next.script).toMatch(/миллион двести девяносто тысяч/u);
    // Не раньше, чем освободится сервис: иначе очередь получила бы отказ и ждала десять минут.
    expect(next.generateAfter!.getTime()).toBeGreaterThanOrEqual(running.generationStartedAt!.getTime() + 60_000);
    expect(await narrationRenewal(p.id)).toBe("PREPARING");
  });
  it.each([["UNKNOWN", {}], ["GENERATING", { generationStartedAt: new Date(Date.now() - 10 * 60_000) }]] as const)("прежний голос завис (%s): не обещаем, а говорим, кто и где это снимет", async (status, extra) => {
    const p = await seedProperty();
    const stuck = await seedVersion(p.id, "В продаже квартира. Цена 1 292 000 сомони.", { status, storageKey: null, ...extra });
    const pending = await createPendingAssistantAction(act, "change_property_price", { ref: String(p.shortId), newPrice: 1290000, renewVoice: true });
    for (const card of [text(pending.preview), text((await confirmAssistantAction(pending.id, act)).action.result)]) {
      expect(card).toMatch(/зависла/u);
      expect(card).toMatch(/Проверка неизвестного результата/u);
      expect(card).not.toMatch(/соберётся сама/u);
    }
    expect(Number((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).price)).toBe(1290000);
    await expect(createPendingAssistantAction(act, "request_narration", { ref: String(p.shortId), release: true })).rejects.toMatchObject({ code: "BUSY", message: expect.stringMatching(/зависла/u) });
    // Руководство сверило — обещание сбывается: обход ставит версию с новой ценой.
    await prisma.propertyNarrationVersion.update({ where: { id: stuck.id }, data: { status: "FAILED", errorCode: "MANUALLY_RECONCILED" } });
    expect(await flow.requestNarrationAfterEdit(p.id)).toMatchObject({ status: "QUEUED" });
  });

  it("цена уже такая: «поставь 1 290 000, озвучь и выложи» сразу предлагает озвучку, цену не трогает", async () => {
    const p = await seedProperty({ price: 1290000 });
    const pending = await createPendingAssistantAction(act, "change_property_price", { ref: String(p.shortId), newPrice: 1290000, renewVoice: true });
    expect(text(pending.preview)).toMatch(/уже 1.290.000/u);
    expect(text(pending.preview)).toMatch(/После одобрения/u);
    const { action } = await confirmAssistantAction(pending.id, act);
    expect(text(action.result)).toMatch(/Заказала новую озвучку/u);
    const v = await prisma.propertyNarrationVersion.findFirstOrThrow({ where: { propertyId: p.id } });
    expect(narrationSpokenPrice(v.script, { price: "1290000", currency: "TJS" }).status).toBe("MATCH");
    expect(await prisma.propertyChangeRequest.count({ where: { propertyId: p.id } })).toBe(0);
    // Без просьбы озвучить — прежний ответ; готовый голос с этой ценой второй раз не продаём.
    await expect(createPendingAssistantAction(act, "change_property_price", { ref: String(p.shortId), newPrice: 1290000 })).rejects.toThrow(/совпадает/u);
    await prisma.propertyNarrationVersion.update({ where: { id: v.id }, data: { status: "READY", storageKey: `${p.id}/v.mp3` } });
    await expect(createPendingAssistantAction(act, "change_property_price", { ref: String(p.shortId), newPrice: 1290000, renewVoice: true })).rejects.toThrow(/одобрить/u);
  });

  describe("публикация между сменой цены и новым голосом", () => {
    const critical = () => out.pushMany.mock.calls.filter(([, m]) => (m as { tag?: string }).tag?.startsWith("clip-voice-price"));
    async function caught(extra: Record<string, unknown> = {}) {
      const p = await seedProperty({ price: 1290000 });
      const v = await seedVersion(p.id, VOICE_1290[2]!, { approvedAt: new Date(), approvedById: agentId });
      await prisma.property.update({ where: { id: p.id }, data: { videoMasterNarrationVersionId: v.id, price: 1292000, ...extra } });
      return p;
    }
    it("CRM собирает новый голос: ролик задержан без срочного пуша, проверка поставлена; не собрала — пуш", async () => {
      const p = await caught();
      expect(await flow.requestNarrationAfterEdit(p.id, new Date(), agentId)).toMatchObject({ status: "QUEUED" });
      expect(await blockWrongVoicePriceBeforePublish(p.id, p.shortId)).toBe(true);
      expect(critical()).toHaveLength(0);
      expect((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).scheduledPublishReason).toMatch(/CRM уже готовит/u);
      const job = await prisma.backgroundJob.findFirstOrThrow({ where: { dedupeKey: `clip-voice-price-alarm:${p.id}` } });
      expect(job.runAt.getTime()).toBeGreaterThan(Date.now() + 5 * 60_000);
      await prisma.backgroundJob.deleteMany({ where: { id: job.id } });
      await expect(clipVoicePriceAlarmJob.run({ propertyId: p.id }, { attempt: 1 })).rejects.toThrow(/собирается/u);
      expect(critical()).toHaveLength(0);
      const latest = await prisma.propertyNarrationVersion.findFirstOrThrow({ where: { propertyId: p.id }, orderBy: { revision: "desc" } });
      // Собрана и ждёт одобрения — человека уже попросили карточкой.
      await prisma.propertyNarrationVersion.update({ where: { id: latest.id }, data: { status: "READY", storageKey: `${p.id}/n.mp3` } });
      await clipVoicePriceAlarmJob.run({ propertyId: p.id }, { attempt: 1 });
      expect(critical()).toHaveLength(0);
      await prisma.propertyNarrationVersion.update({ where: { id: latest.id }, data: { status: "FAILED", storageKey: null, errorCode: "PROVIDER_HTTP_500" } });
      await clipVoicePriceAlarmJob.run({ propertyId: p.id }, { attempt: 2 });
      expect(critical()).toHaveLength(1);
      expect(critical()[0]![1]).toMatchObject({ level: "CRITICAL" });
    });
    it("сама не соберёт (автоозвучка выключена) — срочный пуш сразу, как раньше", async () => {
      await setConfig({ autoGenerate: false });
      const p = await caught();
      expect(await blockWrongVoicePriceBeforePublish(p.id, p.shortId)).toBe(true);
      expect(critical()).toHaveLength(1);
      expect(await prisma.backgroundJob.count({ where: { dedupeKey: `clip-voice-price-alarm:${p.id}` } })).toBe(0);
    });
    it("последняя проверка не ждёт бесконечно: голос так и не собрался — пуш", async () => {
      const p = await caught();
      await flow.requestNarrationAfterEdit(p.id, new Date(), agentId);
      await clipVoicePriceAlarmJob.run({ propertyId: p.id }, { attempt: 4 });
      expect(critical()).toHaveLength(1);
    });
  });
});
