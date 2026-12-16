import { createHmac, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { encryptSecret } from "../src/crypto.js";
import { createCustomerRolloutFixture } from "./helpers/customerRolloutFixture.js";
import { verifySignature, resetMetaAccountCredsCache, callGraph, instagramApiUrl } from "../src/messengers/meta.js";
import { resetMetaEternalCache } from "../src/lib/metaEternalTokens.js";
import { registerAuthenticatedMetaCustomerRequest, inspectAuthenticatedCustomerInput, recoverCustomerPendingEnvelope,
  classifyRecoveredCustomerPendingInput } from "../src/lib/customerIngressAuthority.js";
import { persistVerifiedCustomerIngressBatch } from "../src/lib/customerIngressProducer.js";
import { recoverAndFinalizeCustomerInboxInput } from "../src/lib/customerIngressRecovery.js";
import { ensureScopedBotConversation } from "../src/lib/customerConversationScope.js";
import * as normalizer from "../src/lib/customerIngressNormalize.js";
import { reportUnansweredCustomerTurn } from "../src/lib/customerTurnSilence.js";

// Real HMAC + HTTP raw bytes + producer + PG + current canonical accept. The
// isolated HTTP adapter stops at the actual pre-ACK producer boundary, modelling
// process loss BEFORE live classification; it is not the whole webhooks router.
// Meta username GET is the only stubbed transport; no model/paid/physical OUT.
const ownedAccounts: string[] = [];
let a: { id: string; externalId: string; secret: string; token: string; username: string };
let settings: Awaited<ReturnType<typeof readSettings>>;
let rollout: Awaited<ReturnType<typeof createCustomerRolloutFixture>>;
function readSettings() { return prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { botEnabled: true, metaEnabled: true, botInstagramEnabled: true } }); }
async function account() {
  const id = randomUUID(), externalId = `synthetic-recovery-${id}`, secret = `synthetic-recovery-secret-${id}`, token = `synthetic-recovery-token-${id}`;
  const username = `own_${id.replace(/-/g, "").slice(0, 12)}`;
  await prisma.messengerAccount.create({ data: { id, externalId, channel: "INSTAGRAM", title: "Synthetic recovery", username,
    enabled: true, token: encryptSecret(token), appSecret: encryptSecret(secret) } });
  ownedAccounts.push(id); resetMetaAccountCredsCache(); return { id, externalId, secret, token, username };
}
const http = express();
http.use(express.raw({ type: "application/json", limit: "2mb" }));
http.post("/", async (req, res, next) => {
  try {
    if (!await verifySignature(req.body, req.get("x-hub-signature-256"))) { res.sendStatus(403); return; }
    const verified = Object.assign(req, { rawBody: req.body as Buffer });
    registerAuthenticatedMetaCustomerRequest(verified);
    const result = await persistVerifiedCustomerIngressBatch(verified);
    res.status(result.status === "persisted" ? 200 : result.status === "denied" ? 403 : 503).json(result);
  } catch (error) { next(error); }
});
function frame(text = "Нарх?", extra: Record<string, unknown> = {}, owner = a, peer = `synthetic-peer-${randomUUID()}`) {
  const eventId = `synthetic-mid-${randomUUID()}`;
  const body = { object: "instagram", entry: [{ id: owner.externalId, messaging: [{ sender: { id: peer }, recipient: { id: owner.externalId },
    timestamp: Date.now(), message: { mid: eventId, text, ...extra } }] }] };
  return { body, peer, eventId, owner };
}
async function send(f: ReturnType<typeof frame>, signingKey = f.owner.secret) {
  const raw = JSON.stringify(f.body), signature = createHmac("sha256", signingKey).update(raw).digest("hex");
  return request(http).post("/").set("Content-Type", "application/json").set("x-hub-signature-256", `sha256=${signature}`).send(raw);
}
async function pending(f: ReturnType<typeof frame>) {
  await rollout.allowDm({ peer: f.peer, accountId: f.owner.id, accountExternalId: f.owner.externalId });
  const response = await send(f); expect(response.status).toBe(200);
  const result = response.body; expect(result.status).toBe("persisted");
  const eventKey: string = result.tickets[0].eventKey;
  await prisma.backgroundJob.updateMany({ where: { dedupeKey: `customer-inbox-consume:${eventKey}` }, data: { runAt: new Date("2099-01-01") } });
  return prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey } });
}
let profileStatus = 200, profileUsername = "synthetic_customer";
let duringRead: (() => Promise<void>) | undefined;
const fakeGet = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  const target = new URL(String(url)), peer = decodeURIComponent(target.pathname.split("/").at(-1)!);
  if (target.origin !== "https://graph.instagram.com" || !target.pathname.startsWith("/v23.0/synthetic-peer-") ||
      target.search !== "?fields=username" || init?.method !== "GET" || (init.headers as Record<string, string>)?.Authorization !== `Bearer ${a.token}`) {
    throw new Error("Unexpected synthetic profile transport");
  }
  if (duringRead) await duringRead();
  return new Response(JSON.stringify({ id: peer, username: profileUsername }), { status: profileStatus });
});
async function childFinalize(eventKey: string, peer: string) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "rh-pending-final-recovery-"));
  try {
    const require = createRequire(import.meta.url), recovery = new URL("../src/lib/customerIngressRecovery.ts", import.meta.url).href;
    const authority = new URL("../src/lib/customerIngressAuthority.ts", import.meta.url).href, db = new URL("../src/db.ts", import.meta.url).href;
    const code = `let reads=0;globalThis.fetch=async(url,init)=>{
      const u=new URL(String(url));if(u.origin!=='https://graph.instagram.com'||u.pathname!==${JSON.stringify(`/v23.0/${peer}`)}||u.search!=='?fields=username'||init.method!=='GET'||init.headers.Authorization!==${JSON.stringify(`Bearer ${a.token}`)})throw new Error('unexpected synthetic I/O');
      reads++;return new Response(JSON.stringify({id:${JSON.stringify(peer)},username:'synthetic_customer'}));};
      const r=await import(${JSON.stringify(recovery)}),a=await import(${JSON.stringify(authority)}),d=await import(${JSON.stringify(db)});
      try{const value=await r.recoverAndFinalizeCustomerInboxInput(${JSON.stringify(eventKey)});
        const e=value.status==='finalized'?a.inspectAuthenticatedCustomerInput(value.input):null;
        console.log(JSON.stringify({status:value.status,reason:value.reason,reads,brand:!!e,order:value.ticket?.order,issuedAt:e?.issuedAt,assurance:e?.assurance}));}
      finally{await d.prisma.$disconnect();}`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--max-old-space-size=384", "--import", pathToFileURL(require.resolve("tsx")).href,
      "--input-type=module", "--eval", code], { cwd: directory, timeout: 30_000, maxBuffer: 32_000, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP,
        NODE_ENV: "test", TEST_ENV_PIN: "1", DATABASE_URL: process.env.DATABASE_URL, SETTINGS_ENCRYPTION_KEY: "1".repeat(64),
        IG_PROXY_URL: "", GEMINI_PROXY_URL: "", JWT_ACCESS_SECRET: "synthetic-recovery-child-access-secret-32characters",
        JWT_REFRESH_SECRET: "synthetic-recovery-child-refresh-secret-32characters" } });
    return JSON.parse(stdout.trim());
  } finally { await rm(directory, { recursive: true, force: true }); }
}
beforeAll(async () => {
  // The restarted child has an explicit synthetic key. Seed the parent with
  // the same key; never depend on a developer/stand encryption environment.
  vi.stubEnv("SETTINGS_ENCRYPTION_KEY", "1".repeat(64));
  settings = await readSettings();
  rollout = await createCustomerRolloutFixture();
  await prisma.settings.update({ where: { id: "singleton" }, data: { botEnabled: true, metaEnabled: true, botInstagramEnabled: true } });
  a = await account();
});
beforeEach(() => {
  vi.stubEnv("SETTINGS_ENCRYPTION_KEY", "1".repeat(64));
  profileStatus = 200; profileUsername = "synthetic_customer"; duringRead = undefined; fakeGet.mockClear();
  vi.stubGlobal("fetch", fakeGet); vi.stubEnv("IG_PROXY_URL", ""); vi.stubEnv("GEMINI_PROXY_URL", "");
  vi.stubEnv("BOT_PROPERTY_CONTEXT_ENABLED", "0");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(async () => {
  try {
    if (!ownedAccounts.length) return;
    const scopes = await prisma.customerEndpointScope.findMany({ where: { messengerAccountId: { in: ownedAccounts } }, select: { id: true } });
    const scopeIds = scopes.map(row => row.id);
    const tickets = await prisma.customerPropertyIngressTicket.findMany({ where: { endpointScopeId: { in: scopeIds } }, select: { eventKey: true } });
    await prisma.backgroundJob.deleteMany({ where: { dedupeKey: { in: tickets.map(row => `customer-inbox-consume:${row.eventKey}`) } } });
    await prisma.customerPropertyIngressTicket.deleteMany({ where: { endpointScopeId: { in: scopeIds } } });
    await prisma.customerInquiry.deleteMany({ where: { endpointScopeId: { in: scopeIds } } });
    await prisma.botConversation.deleteMany({ where: { accountId: { in: ownedAccounts } } });
    await prisma.customerEndpointScope.deleteMany({ where: { id: { in: scopeIds } } });
    await prisma.messengerAccount.deleteMany({ where: { id: { in: ownedAccounts } } });
  } finally {
    if (settings) await prisma.settings.update({ where: { id: "singleton" }, data: settings });
    if (rollout) await rollout.restore();
    resetMetaAccountCredsCache();
  }
});

describe("genuine pending → FINAL across process loss", () => {
  it("keeps a real signed campaign keyword in its job context, without a property lead or inferred HR verdict", async () => {
    const key = `synthetic-${randomUUID()}`, word = `контент${randomUUID().replaceAll("-", "")}`;
    await prisma.recruitmentPosition.create({ data: { key, titleRu: "SMM-менеджер / видеограф", titleTg: "Менеҷери SMM / видеограф", isOpen: true,
      keywords: { create: { word } } } });
    try {
      const f = frame(`🔥 ${word.toLocaleUpperCase()}!!!`), row = await pending(f);
      const first = await recoverAndFinalizeCustomerInboxInput(row.eventKey);
      expect(first.status).toBe("finalized"); if (first.status !== "finalized") throw Error("Actual signed FINAL required");
      let inquiry = await prisma.customerInquiry.findUniqueOrThrow({ where: { conversationId: first.ticket.conversationId } });
      expect(inquiry.publicState).toMatchObject({ topic: "job", jobPositionKey: key });
      expect(await prisma.customerAction.count({ where: { inquiryId: inquiry.id } })).toBe(0);
      const followup = await pending(frame("Опыт съёмки два года", {}, a, f.peer));
      expect((await recoverAndFinalizeCustomerInboxInput(followup.eventKey)).status).toBe("finalized");
      inquiry = await prisma.customerInquiry.findUniqueOrThrow({ where: { id: inquiry.id } });
      expect(inquiry.publicState).toMatchObject({ topic: "job", jobPositionKey: key });
      const changed = await pending(frame("Теперь хочу купить квартиру", {}, a, f.peer));
      expect((await recoverAndFinalizeCustomerInboxInput(changed.eventKey)).status).toBe("finalized");
      const state = (await prisma.customerInquiry.findUniqueOrThrow({ where: { id: inquiry.id } })).publicState;
      expect(state).toMatchObject({ topic: "buyer" }); expect(state).not.toHaveProperty("jobPositionKey");
    } finally { await prisma.recruitmentPosition.delete({ where: { key } }); }
  });
  it("recognizes a mapped forwarded vacancy even when the advertising question has no job words", async () => {
    const key = `synthetic-${randomUUID()}`, code = `Synthetic${randomUUID().replaceAll("-", "")}`;
    await prisma.recruitmentPosition.create({ data: { key, titleRu: "Тестовая вакансия", titleTg: "Вазифаи санҷишӣ", isOpen: true,
      publications: { create: { code } } } });
    try {
      const f = frame("Можно подробнее?", { attachments: [{ type: "share", payload: { url: `https://www.instagram.com/reel/${code}/` } }] });
      const row = await pending(f), result = await recoverAndFinalizeCustomerInboxInput(row.eventKey);
      expect(result.status).toBe("finalized"); if (result.status !== "finalized") throw Error("Actual signed share required");
      expect((await prisma.customerInquiry.findUniqueOrThrow({ where: { conversationId: result.ticket.conversationId } })).publicState)
        .toMatchObject({ topic: "job", jobPositionKey: key });
    } finally { await prisma.recruitmentPosition.delete({ where: { key } }); }
  });
  it("rejects actual invalid HTTP signature and another own-key target without any observation/grant", async () => {
    const f = frame(); expect((await send(f, "synthetic-wrong-key")).status).toBe(403);
    const b = await account(), other = frame("Нарх?", {}, b);
    expect((await send(other, a.secret)).status).toBe(403);
    expect(await prisma.customerPropertyIngressTicket.count({ where: { endpointScope: { messengerAccountId: b.id } } })).toBe(0);
    expect(fakeGet).not.toHaveBeenCalled();
  });
  it("fresh child can classify pending by real bounded GET and commit SAME order/age/assurance FINAL", async () => {
    const f = frame(), row = await pending(f);
    expect(row).toMatchObject({ conversationId: null, originalConversationId: null, originCiphertext: null });
    expect(await childFinalize(row.eventKey, f.peer)).toEqual({ status: "finalized", reads: 1, brand: true,
      order: row.order.toString(), issuedAt: row.receivedAt.getTime(), assurance: "protected_namespace" });
    const final = await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } });
    expect(final.order).toBe(row.order); expect(final.receivedAt).toEqual(row.receivedAt); expect(final.originCapturedAt).toEqual(row.receivedAt);
    expect(final.senderObservationVersion).toBe(1); expect(final.senderObservationCiphertext).not.toContain("synthetic_customer");
    expect(final.originalConversationId).toBeTruthy(); expect(final.originalConversationId).toBe(final.conversationId);
    expect(await childFinalize(row.eventKey, f.peer)).toMatchObject({ status: "finalized", reads: 0, brand: true, order: row.order.toString() });
  });
  it("profile unavailable is held without a native, FINAL, model or artificial not-own flag", async () => {
    const f = frame(), row = await pending(f); profileStatus = 404;
    expect(await recoverAndFinalizeCustomerInboxInput(row.eventKey)).toMatchObject({ status: "held" });
    expect(await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } })).toMatchObject({ conversationId: null, originCiphertext: null, senderObservationCiphertext: null });
    expect(fakeGet).toHaveBeenCalledTimes(1);
  });
  it("a second fresh process can use the persisted attestation after crash BEFORE FINAL, with no new GET/age", async () => {
    const f = frame(), row = await pending(f), recovered = await recoverCustomerPendingEnvelope(row.eventKey);
    expect(recovered.status).toBe("pending"); if (recovered.status !== "pending") throw new Error("Actual pending proof required");
    const classified = await classifyRecoveredCustomerPendingInput(recovered.envelope);
    expect(classified.status).toBe("classified"); if (classified.status !== "classified") throw new Error("Actual classifier required");
    expect(inspectAuthenticatedCustomerInput(classified.input)?.acceptedFence).toBeUndefined();
    const before = await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } });
    expect(before).toMatchObject({ conversationId: null, originCiphertext: null, senderObservationVersion: 1 });
    expect(await childFinalize(row.eventKey, f.peer)).toMatchObject({ status: "finalized", reads: 0, brand: true,
      order: row.order.toString(), issuedAt: row.receivedAt.getTime() });
    const after = await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } });
    expect(after.senderObservationCiphertext).toBe(before.senderObservationCiphertext); expect(after.senderObservedAt).toEqual(before.senderObservedAt);
  });
  it("attested own Instagram username is ignored, not silently promoted", async () => {
    const row = await pending(frame()); profileUsername = a.username;
    expect(await recoverAndFinalizeCustomerInboxInput(row.eventKey)).toEqual({ status: "ignored", reason: "own_account" });
    expect(await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } })).toMatchObject({ conversationId: null, originCiphertext: null });
  });
  it("actual raw template attachment is captured and ignored without GET", async () => {
    const row = await pending(frame("", { attachments: [{ type: "template", payload: {} }] }));
    expect(await recoverAndFinalizeCustomerInboxInput(row.eventKey)).toEqual({ status: "ignored", reason: "bare_template" }); expect(fakeGet).not.toHaveBeenCalled();
  });
  it("known exact scoped assistant MID stays outgoing without profile I/O", async () => {
    const f = frame(), row = await pending(f);
    const native = await prisma.$transaction(tx => ensureScopedBotConversation(tx, { channel: "INSTAGRAM", subscriberId: f.peer, accountExternalId: a.externalId }));
    await prisma.botConversation.update({ where: { id: native.id }, data: { messages: [{ role: "assistant", by: { kind: "agent" }, content: "Synthetic staff OUT", mid: f.eventId, at: new Date(row.receivedAt.getTime() - 1000).toISOString() }] } });
    expect(await recoverAndFinalizeCustomerInboxInput(row.eventKey)).toEqual({ status: "ignored", reason: "outgoing_mid" }); expect(fakeGet).not.toHaveBeenCalled();
    expect((await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } })).originCiphertext).toBeNull();
  });
  it("credential rotation DURING actual GET cannot mint FINAL or store a refreshed observation", async () => {
    const row = await pending(frame());
    const before = await prisma.messengerAccount.findUniqueOrThrow({ where: { id: a.id }, select: { appSecret: true } });
    duringRead = async () => { await prisma.messengerAccount.update({ where: { id: a.id }, data: { appSecret: encryptSecret("synthetic-rotation-during-get") } }); };
    try {
      expect(await recoverAndFinalizeCustomerInboxInput(row.eventKey)).toMatchObject({ status: "held" });
      expect(await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } })).toMatchObject({ conversationId: null, originCiphertext: null, senderObservationCiphertext: null });
    } finally { await prisma.messengerAccount.update({ where: { id: a.id }, data: before }); resetMetaAccountCredsCache(); }
  });
  it("old metadata-free immutable payload redelivers normally but is never silently upgraded", async () => {
    const f = frame(), actualNormalize = normalizer.normalizeAuthenticatedCustomerIngress;
    const spy = vi.spyOn(normalizer, "normalizeAuthenticatedCustomerIngress").mockImplementation(input => {
      const result = actualNormalize(input);
      for (const entry of result.entries) delete entry.observations.classifier; // actual older-version producer shape
      return result;
    });
    let first: Awaited<ReturnType<typeof pending>>;
    try { first = await pending(f); } finally { spy.mockRestore(); }
    const second = await pending(f);
    expect(second.order).toBe(first.order); expect(second.receivedAt).toEqual(first.receivedAt);
    expect(second.payloadCiphertext).toBe(first.payloadCiphertext); expect(second.payloadHash).toBe(first.payloadHash);
    expect(await recoverAndFinalizeCustomerInboxInput(first.eventKey)).toEqual({ status: "held", reason: "old_classification_unavailable" });
    expect(fakeGet).not.toHaveBeenCalled();
  });
  it("original proof expires without a GET, native creation or renewed issue time", async () => {
    const row = await pending(frame()), clock = vi.spyOn(Date, "now").mockReturnValue(row.receivedAt.getTime() + 15 * 60_000 + 1);
    try { expect(await recoverAndFinalizeCustomerInboxInput(row.eventKey)).toMatchObject({ status: "held" }); }
    finally { clock.mockRestore(); }
    expect(fakeGet).not.toHaveBeenCalled();
    expect(await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } })).toMatchObject({ conversationId: null, originCiphertext: null, senderObservedAt: null });
  });
  it("late original A cannot adopt newer accepted B after its real profile read was paused", async () => {
    const fA = frame(), rowA = await pending(fA);
    let entered!: () => void, release!: () => void, firstRead = true;
    const inside = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    duringRead = async () => { if (firstRead) { firstRead = false; entered(); await gate; } };
    const completingA = recoverAndFinalizeCustomerInboxInput(rowA.eventKey);
    let barrierTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([inside, completingA.then(result => {
        throw new Error(`Actual profile barrier not reached: ${result.status}${"reason" in result ? `/${result.reason}` : ""}`);
      }), new Promise<never>((_resolve, reject) => {
        barrierTimer = setTimeout(() => reject(new Error("Actual profile barrier did not start within 5s")), 5000);
      })]);
      clearTimeout(barrierTimer);
      const fB = frame("Адрес?", {}, a, fA.peer), rowB = await pending(fB), resultB = await recoverAndFinalizeCustomerInboxInput(rowB.eventKey);
      expect(resultB.status).toBe("finalized"); if (resultB.status !== "finalized") throw new Error("Actual newer FINAL required");
      const before = await prisma.customerInquiry.findUniqueOrThrow({ where: { conversationId: resultB.ticket.conversationId } });
      release(); expect(await completingA).toMatchObject({ status: "held" });
      const after = await prisma.customerInquiry.findUniqueOrThrow({ where: { id: before.id } });
      expect(after.lastAcceptedEventKey).toBe(rowB.eventKey); expect(after.lastAcceptedOrder).toBe(rowB.order);
      expect(after.stateRevision).toBe(before.stateRevision); expect(after.ownershipEpoch).toBe(before.ownershipEpoch);
      expect((await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: rowA.eventKey } })).originCiphertext).toBeNull();
    } finally { clearTimeout(barrierTimer); release(); await completingA; }
  });
  it("a forged JSON pending object cannot become an input brand", async () => {
    const f = frame(), row = await pending(f), pendingProof = await recoverCustomerPendingEnvelope(row.eventKey);
    expect(pendingProof.status).toBe("pending");
    expect(await classifyRecoveredCustomerPendingInput({} as Parameters<typeof classifyRecoveredCustomerPendingInput>[0])).toMatchObject({ status: "held" });
    expect(fakeGet).not.toHaveBeenCalled();
  });
  it("deleted original native/tombstone cannot be recreated by pending recovery", async () => {
    const f = frame(), row = await pending(f), first = await recoverAndFinalizeCustomerInboxInput(row.eventKey);
    expect(first.status).toBe("finalized"); if (first.status !== "finalized") throw new Error("Genuine fixture FINAL required");
    expect(inspectAuthenticatedCustomerInput(first.input)?.issuedAt).toBe(row.receivedAt.getTime());
    await prisma.botConversation.delete({ where: { id: first.ticket.conversationId } }); fakeGet.mockClear();
    expect(await recoverAndFinalizeCustomerInboxInput(row.eventKey)).toMatchObject({ status: "held" });
    expect(await prisma.botConversation.count({ where: { accountId: a.id, subscriberId: f.peer } })).toBe(0); expect(fakeGet).not.toHaveBeenCalled();
  });
});

/**
 * 16.12.2026, prod: @royal.home.tj passed a Meta checkpoint, the password changed, the account's personal key answers
 * 401/190 while the company key's Page route is alive. Every Instagram DM was HELD `sender_read_unavailable`: the sender
 * username was read with the personal key only. Through the Page the profile GET needs the person's consent (403/230),
 * the Page conversation list filtered by the sender does not. Same signed intake, same bounded read, real PG.
 */
describe("personal key dead, Page route alive (password change / Meta checkpoint)", () => {
  const SYSTEM = `synthetic-system-${randomUUID()}`, PAGE_TOKEN = `synthetic-page-${randomUUID()}`, PAGE_ID = `8${Date.now().toString().slice(-10)}`;
  let paged: typeof a;
  let saved: { metaIgManageToken: string | null; instagramCompanyKeyEnabled: boolean } | null = null;
  const sends: Array<{ url: string; auth: string }> = [];
  const meta = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
    if (url.startsWith("https://graph.instagram.com/")) return new Response(JSON.stringify({ error: { code: 190, type: "OAuthException",
      message: "Error validating access token: This Instagram account needs to complete a checkpoint before it can access this app." } }), { status: 401 });
    if (url === "https://graph.facebook.com/v23.0/me/permissions" && auth === `Bearer ${SYSTEM}`) {
      return new Response(JSON.stringify({ data: ["instagram_basic", "instagram_manage_messages", "pages_manage_metadata"].map(permission => ({ permission, status: "granted" })) }));
    }
    if (url.startsWith(`https://graph.facebook.com/v23.0/${PAGE_ID}?fields=access_token`) && auth === `Bearer ${SYSTEM}`) {
      return new Response(JSON.stringify({ id: PAGE_ID, access_token: PAGE_TOKEN, instagram_business_account: { id: paged.externalId } }));
    }
    const conversations = `https://graph.facebook.com/v23.0/${PAGE_ID}/conversations?platform=instagram&user_id=`;
    if (url.startsWith(conversations) && auth === `Bearer ${PAGE_TOKEN}` && init?.method === "GET") {
      const peer = decodeURIComponent(url.slice(conversations.length).split("&")[0]);
      return new Response(JSON.stringify({ data: [{ id: "synthetic-conversation", participants: { data: [{ id: paged.externalId, username: paged.username }, { id: peer, username: "synthetic_customer" }] } }] }));
    }
    if (url === `https://graph.facebook.com/v23.0/${PAGE_ID}/messages` && init?.method === "POST") {
      sends.push({ url, auth });
      return new Response(JSON.stringify({ recipient_id: "synthetic", message_id: `synthetic-page-mid-${randomUUID()}` }));
    }
    throw new Error("Unexpected synthetic Meta I/O");
  });
  beforeAll(async () => {
    paged = await account();
    await prisma.messengerAccount.update({ where: { id: paged.id }, data: { pageId: PAGE_ID } });
    saved = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { metaIgManageToken: true, instagramCompanyKeyEnabled: true } });
  });
  beforeEach(async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { metaIgManageToken: encryptSecret(SYSTEM), instagramCompanyKeyEnabled: true } });
    resetMetaEternalCache(); resetMetaAccountCredsCache(); sends.length = 0; meta.mockClear();
  });
  // The company key only for this test's lifetime: files running in parallel on this DB must not get a Page route.
  afterEach(async () => { if (saved) await prisma.settings.update({ where: { id: "singleton" }, data: saved }); resetMetaEternalCache(); });

  it("the DM is classified FINAL by the Page conversation, and the reply leaves through the Page", async () => {
    const f = frame("Нарх?", {}, paged), row = await pending(f);
    vi.stubGlobal("fetch", meta);
    const result = await recoverAndFinalizeCustomerInboxInput(row.eventKey);
    expect(result).toMatchObject({ status: "finalized" });
    const final = await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } });
    expect(final.senderObservationVersion).toBe(1); expect(final.conversationId).toBeTruthy();
    // The personal key was never needed for the sender name.
    expect(meta.mock.calls.filter(([u]) => String(u).startsWith("https://graph.instagram.com/"))).toHaveLength(0);
    // The answer: the existing Send door routes the dead personal key's /me/messages to the Page with the Page token.
    const sent = await callGraph<{ message_id?: string }>(instagramApiUrl("/v23.0/me/messages"), paged.token,
      { recipient: { id: f.peer }, message: { text: "Здравствуйте!" } });
    expect(sent?.message_id).toMatch(/^synthetic-page-mid-/);
    expect(sends).toEqual([{ url: `https://graph.facebook.com/v23.0/${PAGE_ID}/messages`, auth: `Bearer ${PAGE_TOKEN}` }]);
  });

  it("the Page does not name this sender and the personal key is dead — held, never a guessed not-own", async () => {
    const f = frame("Нарх?", {}, paged), row = await pending(f);
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => String(input).includes("/conversations?")
      ? new Response(JSON.stringify({ data: [] })) : meta(input, init)));
    expect(await recoverAndFinalizeCustomerInboxInput(row.eventKey)).toMatchObject({ status: "held" });
    expect(await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: row.eventKey } }))
      .toMatchObject({ conversationId: null, originCiphertext: null, senderObservationCiphertext: null });
  });

  // Тот же удержанный директ обязан лежать в CRM → Чаты, а не только в Instagram (16.12.2026).
  it("the held DM is put into the CRM chat for staff, once, without a bot answer", async () => {
    const f = frame("Нарх? Дар чат бошад", {}, paged), row = await pending(f);
    await prisma.$executeRaw`UPDATE "CustomerPropertyIngressTicket" SET "processingState"='HELD',"errorCode"='sender_read_unavailable' WHERE "eventKey"=${row.eventKey}`;
    await reportUnansweredCustomerTurn(row.eventKey, "sender_read_unavailable");
    await reportUnansweredCustomerTurn(row.eventKey, "sender_read_unavailable");
    const chats = await prisma.botConversation.findMany({ where: { channel: "INSTAGRAM", subscriberId: f.peer } });
    expect(chats).toHaveLength(1);
    expect(chats[0].messages).toEqual([expect.objectContaining({ role: "user", content: "Нарх? Дар чат бошад", mid: f.eventId, heldRouting: true })]);
  });

  it("a message whose sender is one of our own accounts is never turned into a customer chat", async () => {
    const f = frame("Нарх?", {}, paged, a.externalId), row = await pending(f);
    await prisma.$executeRaw`UPDATE "CustomerPropertyIngressTicket" SET "processingState"='HELD',"errorCode"='sender_read_unavailable' WHERE "eventKey"=${row.eventKey}`;
    await reportUnansweredCustomerTurn(row.eventKey, "sender_read_unavailable");
    expect(await prisma.botConversation.count({ where: { channel: "INSTAGRAM", subscriberId: a.externalId, accountId: paged.id } })).toBe(0);
  });
});

/**
 * 13.11.2026: 29 of 30 live click-to-chat conversations had no ad on the native, and a candidate from a
 * vacancy ad was asked "which object?". The CORE acceptance now carries the ad's topic and the native
 * keeps the first-touch attribution, through the same signed intake as every real message.
 */
describe("first-touch ad attribution in the new core", () => {
  const ads: string[] = [], properties: string[] = [];
  const adId = () => { const id = `synthetic-ad-${randomUUID()}`; ads.push(id); return id; };
  const fromAd = (id: string, ref?: string) => ({ referral: { source: "ADS", type: "OPEN_THREAD", ad_id: id, ...(ref ? { ref } : {}) } });
  afterAll(async () => {
    await prisma.ad.deleteMany({ where: { platform: "META", externalId: { in: ads } } });
    await prisma.property.deleteMany({ where: { id: { in: properties } } });
  });
  it("a vacancy ad makes the inquiry a job one and the native remembers the ad, once", async () => {
    const vacancy = adId();
    await prisma.ad.create({ data: { platform: "META", externalId: vacancy, name: "Вакансия: менеджер по продажам недвижимости" } });
    const f = frame("Здравствуйте, можно подробнее?", fromAd(vacancy)), row = await pending(f);
    const result = await recoverAndFinalizeCustomerInboxInput(row.eventKey);
    expect(result.status).toBe("finalized"); if (result.status !== "finalized") throw new Error("Actual signed ad FINAL required");
    expect((await prisma.customerInquiry.findUniqueOrThrow({ where: { conversationId: result.ticket.conversationId } })).publicState)
      .toMatchObject({ topic: "job" });
    const native = () => prisma.botConversation.findUniqueOrThrow({ where: { id: result.ticket.conversationId },
      select: { adExternalId: true, adTopic: true, adPropertyId: true } });
    expect(await native()).toEqual({ adExternalId: vacancy, adTopic: "job", adPropertyId: null });
    // The same event again (redelivery/second worker) and a later click on another ad change nothing.
    expect((await recoverAndFinalizeCustomerInboxInput(row.eventKey)).status).toBe("finalized");
    const other = adId();
    await prisma.ad.create({ data: { platform: "META", externalId: other, name: "Квартира в Сино" } });
    const later = await pending(frame("А квартиры есть?", fromAd(other), a, f.peer));
    expect((await recoverAndFinalizeCustomerInboxInput(later.eventKey)).status).toBe("finalized");
    expect(await native()).toEqual({ adExternalId: vacancy, adTopic: "job", adPropertyId: null });
  });
  it("the ad text alone is enough to recognise a vacancy when our Ad table does not know the ad", async () => {
    const unknown = adId();
    await prisma.ad.create({ data: { platform: "META", externalId: unknown, name: "Продвижение публикации" } });
    const row = await pending(frame("Салом", fromAd(unknown, "vacancy_manager")));
    const result = await recoverAndFinalizeCustomerInboxInput(row.eventKey);
    expect(result.status).toBe("finalized"); if (result.status !== "finalized") throw new Error("Actual signed ad FINAL required");
    expect((await prisma.customerInquiry.findUniqueOrThrow({ where: { conversationId: result.ticket.conversationId } })).publicState)
      .toMatchObject({ topic: "job" });
  });
  it("an ad of one object puts that object on the native for the lead's assignment", async () => {
    const property = await prisma.property.create({ data: { title: `synthetic-ad-object-${randomUUID()}`, type: "APARTMENT", areaSqm: 60,
      price: 960000, currency: "TJS", condition: "GOOD", status: "AVAILABLE", publishedOnSite: true, address: "Synthetic private address" } });
    properties.push(property.id);
    const objectAd = adId();
    await prisma.ad.create({ data: { platform: "META", externalId: objectAd, name: "Квартира 2 комнаты", propertyId: property.id } });
    const row = await pending(frame("Здравствуйте, сколько стоит?", fromAd(objectAd)));
    const result = await recoverAndFinalizeCustomerInboxInput(row.eventKey);
    expect(result.status).toBe("finalized"); if (result.status !== "finalized") throw new Error("Actual signed ad FINAL required");
    expect(await prisma.botConversation.findUniqueOrThrow({ where: { id: result.ticket.conversationId },
      select: { adExternalId: true, adTopic: true, adPropertyId: true } })).toEqual({ adExternalId: objectAd, adTopic: "property", adPropertyId: property.id });
    expect((await prisma.customerInquiry.findUniqueOrThrow({ where: { conversationId: result.ticket.conversationId } })).publicState)
      .not.toMatchObject({ topic: "job" });
  });
});
