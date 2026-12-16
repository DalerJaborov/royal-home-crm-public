import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "./helpers/waitFor.js";

/**
 * Личный ключ Instagram мёртв, путь Страницы жив (16.12.2026). Живой случай: @royal.home.tj прошёл проверку Meta
 * (checkpoint), пароль сменили, личный ключ отвечает 401/190, а ключ компании (системный пользователь → маркер
 * Страницы) жив. Входящие личные вставали в HELD `sender_read_unavailable`: имя собеседника читалось только
 * личным ключом. Через Страницу профиль без согласия человека Meta не отдаёт (403/230), а список переписок
 * Страницы с фильтром по собеседнику — отдаёт участников с именами. Здесь — весь класс «приём и ответ ходят
 * мимо пути»: имя для классификатора, имя для чата, медиа и публикации по `/me`, ответ/скрытие комментария.
 */
const { prisma } = await import("../src/db.js");
const { encryptSecret } = await import("../src/crypto.js");
const eternal = await import("../src/lib/metaEternalTokens.js");
const { GRAPH_VERSION, instagramApiUrl, fetchInstagramProfile, resetInstagramProfileCache } = await import("../src/messengers/meta.js");
const { readRecoveryInstagramUsername } = await import("../src/lib/customerInstagramSenderRead.js");
const { postCommentReply, setCommentHidden, isCommentGone } = await import("../src/messengers/commentGraphActions.js");
const { commentStillExists } = await import("../src/messengers/comments.js");
const { callGraph } = await import("../src/messengers/meta.js");
const { managedCommentApi } = await import("../src/messengers/commentGraphActions.js");
const keyState = await import("../src/lib/instagramKeyState.js");

const run = randomUUID().slice(0, 8);
const stamp = Date.now().toString().slice(-9);
const PAGE_ID = `7${stamp}3`;
const IG_ID = `178417${stamp}`;
const PERSONAL = `stand-ig-dead-${run}`;
const SYSTEM = `stand-system-dead-${run}`;
const PAGE_TOKEN = `stand-page-dead-${run}`;
const PEER = `${stamp}${stamp}`.slice(0, 16);
const COMMENT = `1790${stamp}`;
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const SCOPES = ["instagram_basic", "instagram_manage_messages", "pages_manage_metadata", "instagram_manage_comments", "pages_read_engagement"];
const DEAD = { error: { message: "Error validating access token: This Instagram account needs to complete a checkpoint before it can access this app.", type: "OAuthException", code: 190 } };
const CONSENT_SEND = { error: { message: "(#230) Requires instagram_manage_messages permission to manage the object", type: "OAuthException", code: 230 } };
const CONSENT = { error: { message: "(#230) User consent is required to access user profile", type: "OAuthException", code: 230 } };

let accountId = "";
let before: Record<string, unknown> | null = null;
const fetchMock = vi.fn();
const authOf = (init?: RequestInit) => (init?.headers as Record<string, string> | undefined)?.Authorization;
const calls = (pred: (url: string, init?: RequestInit) => boolean) => fetchMock.mock.calls.filter(([u, i]) => pred(String(u), i as RequestInit));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
/** Что Страница отдаёт списком переписок с этим собеседником. */
let participants: Array<{ id: string; username?: string }> = [];
/** Ответ Страницы на запись по комментарию и на отправку личного (по умолчанию — успех). */
let pageCommentWrite: () => Response = () => json({ id: `reply-${run}` });
let pageCommentRead: () => Response = () => json({ id: COMMENT });
let personalProfile: Record<string, unknown> | null = null;
let personalAlive = false;
const MISSING = { error: { message: "Unsupported get request. Object with ID 'x' does not exist, cannot be loaded due to missing permissions, or does not support this operation", type: "GraphMethodException", code: 100, error_subcode: 33 } };

beforeAll(async () => {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
  before = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { metaIgManageToken: true, instagramCompanyKeyEnabled: true } });
  accountId = (await prisma.messengerAccount.create({
    data: { channel: "INSTAGRAM", externalId: IG_ID, title: `Мёртвый ключ ${run}`, token: encryptSecret(PERSONAL), username: `dead_${run}`, pageId: PAGE_ID },
  })).id;
});

afterAll(async () => {
  await prisma.pendingDirectorAlert.deleteMany({ where: { OR: [{ tag: { in: [`ig-backup-key-dead:${accountId}`, `ig-both-routes-failed:${accountId}`] } },
    { tag: { startsWith: `ig-account-locked:${accountId}` } }] } });
  await prisma.messengerAccount.deleteMany({ where: { id: accountId } });
  if (before) await prisma.settings.update({ where: { id: "singleton" }, data: before });
  eternal.resetMetaEternalCache();
});

beforeEach(async () => {
  participants = [{ id: IG_ID, username: `dead_${run}` }, { id: PEER, username: "real_customer" }];
  pageCommentWrite = () => json({ id: `reply-${run}` });
  pageCommentRead = () => json({ id: COMMENT });
  personalProfile = null;
  personalAlive = false;
  keyState.resetInstagramKeyStateCache();
  await prisma.messengerAccount.update({ where: { id: accountId }, data: { accessLostAt: null, accessLostReason: null } });
  await prisma.settings.update({ where: { id: "singleton" }, data: { metaIgManageToken: encryptSecret(SYSTEM), instagramCompanyKeyEnabled: true } });
  eternal.resetMetaEternalCache();
  resetInstagramProfileCache();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
    const url = String(input), auth = authOf(init) ?? "";
    // Маркер через прокси уходит параметром строки — чей ключ, смотрим и там.
    const personal = auth === `Bearer ${PERSONAL}` || url.includes(`access_token=${PERSONAL}`);
    if (url === `${GRAPH}/me/permissions`) return json({ data: SCOPES.map((permission) => ({ permission, status: "granted" })) });
    if (url.startsWith(`${GRAPH}/${PAGE_ID}?fields=access_token`)) {
      return auth === `Bearer ${SYSTEM}` ? json({ id: PAGE_ID, access_token: PAGE_TOKEN, instagram_business_account: { id: IG_ID } }) : json(DEAD, 400);
    }
    if (personal && personalProfile && url.includes(`/${PEER}?fields=`)) return json(personalProfile);
    if (personal && personalAlive && url.includes("/me?fields=id")) return json({ id: IG_ID });
    if (personal) return json(DEAD, 401); // личный ключ мёртв на ЛЮБОМ адресе Instagram
    if (auth !== `Bearer ${PAGE_TOKEN}`) return json({ error: { message: `unexpected ${url}` } }, 404);
    if (url.startsWith(`${GRAPH}/${COMMENT}/insights?`)) return json({ data: [{ values: [{ value: 42 }] }] });
    if (url.startsWith(`${GRAPH}/${IG_ID}/insights?`)) return json({ data: [] });
    if (url === `${GRAPH}/${PAGE_ID}/conversations?platform=instagram&user_id=${PEER}&fields=participants`) {
      return json({ data: [{ id: "conv-1", participants: { data: participants } }] });
    }
    if (url.startsWith(`${GRAPH}/${PEER}?fields=`)) return json(CONSENT, 403);
    if (url === `${GRAPH}/${COMMENT}/replies` && init?.method === "POST") return pageCommentWrite();
    if (url === `${GRAPH}/${COMMENT}?fields=id`) return pageCommentRead();
    if (url === `${GRAPH}/${PAGE_ID}/messages` && init?.method === "POST") return json(CONSENT_SEND, 403);
    if (url === `${GRAPH}/${COMMENT}` && init?.method === "POST") return json({ success: true });
    return json({ error: { message: `unexpected ${url}` } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (before) await prisma.settings.update({ where: { id: "singleton" }, data: before });
  eternal.resetMetaEternalCache();
});

describe("имя собеседника через Страницу", () => {
  it("классификатор входящего: личный ключ мёртв, Страница жива — имя из списка переписок, личный ключ даже не нужен", async () => {
    expect(await readRecoveryInstagramUsername(PEER, PERSONAL, Date.now())).toBe("real_customer");
    expect(calls((u) => u.startsWith(`${GRAPH}/${PAGE_ID}/conversations`))).toHaveLength(1);
    expect(calls((u, i) => authOf(i) === `Bearer ${PERSONAL}` || u.includes(PERSONAL))).toHaveLength(0);
  });

  it("в ответе Страницы нет ровно этого собеседника — «не узнали» (null), а не «не наш аккаунт»", async () => {
    participants = [{ id: IG_ID, username: `dead_${run}` }, { id: `${PEER}0`, username: "someone_else" }];
    expect(await readRecoveryInstagramUsername(PEER, PERSONAL, Date.now())).toBeNull();
    // Второй путь — прежний личный GET — тоже спрошен (он мог бы ответить, будь ключ жив).
    expect(calls((u) => u.startsWith(instagramApiUrl(`/${GRAPH_VERSION}/${PEER}?fields=username`)))).toHaveLength(1);
  });

  it("два разных имени у одного id — null", () => {
    const body = { data: [{ participants: { data: [{ id: PEER, username: "a_one" }] } }, { participants: { data: [{ id: PEER, username: "b_two" }] } }] };
    expect(eternal.instagramUsernameFromPageConversation(body, PEER)).toBeNull();
    expect(eternal.instagramUsernameFromPageConversation({ data: [{ participants: { data: [{ id: PEER, username: "bad name!" }] } }] }, PEER)).toBeNull();
  });

  it("рубильник «Instagram через постоянный ключ Meta» выключен — Страницу не спрашиваем", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { instagramCompanyKeyEnabled: false } });
    eternal.resetMetaEternalCache();
    expect(await eternal.instagramPageConversationRequest(PEER, PERSONAL)).toBeNull();
    expect(await readRecoveryInstagramUsername(PEER, PERSONAL, Date.now())).toBeNull();
    expect(calls((u) => u.includes("/conversations"))).toHaveLength(0);
  });

  it("имя в чате: профиль через Страницу 403/230, личный ключ мёртв — имя из списка переписок, без исключения", async () => {
    expect(await fetchInstagramProfile(PEER, PERSONAL)).toEqual({ username: "real_customer" });
    expect(calls((u) => u.startsWith(`${GRAPH}/${PEER}?fields=`))).toHaveLength(1);
  });
});

describe("чтение объектов Instagram через Страницу", () => {
  it("`/me/media` через Страницу — это `/{ig-id}/media`, а не сама Страница", async () => {
    expect(await eternal.instagramReadRequest(`/${GRAPH_VERSION}/me/media?fields=id&limit=100`, PERSONAL))
      .toEqual({ url: `${GRAPH}/${IG_ID}/media?fields=id&limit=100`, headers: { Authorization: `Bearer ${PAGE_TOKEN}` } });
    expect((await eternal.instagramReadRequest(`/${GRAPH_VERSION}/${COMMENT}?fields=id,permalink`, PERSONAL)).url)
      .toBe(`${GRAPH}/${COMMENT}?fields=id,permalink`);
  });
});

describe("запись по комментарию: личный ключ не принят — один повтор через Страницу", () => {
  it("ответ на комментарий уходит маркером Страницы после 401 личного ключа, ровно один раз", async () => {
    expect(await postCommentReply({ channel: "INSTAGRAM", commentId: COMMENT, parentId: null }, "Здравствуйте!", PERSONAL)).toBe(`reply-${run}`);
    const page = calls((u, i) => u === `${GRAPH}/${COMMENT}/replies` && authOf(i) === `Bearer ${PAGE_TOKEN}`);
    expect(page).toHaveLength(1);
    // Отказ личного ключа у аккаунта с путём Страницы — «запасной ключ не работает», а не «доступ закрыт».
    await waitFor(() => prisma.pendingDirectorAlert.findFirst({ where: { tag: `ig-backup-key-dead:${accountId}` } }));
    expect((await prisma.messengerAccount.findUniqueOrThrow({ where: { id: accountId } })).accessLostAt).toBeNull();
  });

  it("скрытие комментария — так же", async () => {
    await setCommentHidden("INSTAGRAM", COMMENT, true, PERSONAL);
    expect(calls((u, i) => u === `${GRAPH}/${COMMENT}` && authOf(i) === `Bearer ${PAGE_TOKEN}`)).toHaveLength(1);
    await waitFor(() => prisma.pendingDirectorAlert.findFirst({ where: { tag: `ig-backup-key-dead:${accountId}` } }));
  });

  it("без пути Страницы повторять нечем — прежняя ошибка, второго запроса нет", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { instagramCompanyKeyEnabled: false } });
    eternal.resetMetaEternalCache();
    await expect(postCommentReply({ channel: "INSTAGRAM", commentId: COMMENT, parentId: null }, "Здравствуйте!", PERSONAL)).rejects.toThrow(/401/);
    expect(calls((u) => u.startsWith(GRAPH) && u.includes(COMMENT))).toHaveLength(0);
    // Без пути Страницы это единственный ключ: аккаунт честно метится «ключ не принят» (дождаться записи, чтобы не утекла).
    await waitFor(async () => (await prisma.messengerAccount.findUniqueOrThrow({ where: { id: accountId } })).accessLostAt);
  });
});

describe("ревью 16.12: пауза отправки не запирает чтение, неудачный повтор не хоронит живой комментарий", () => {
  it("отказ отправки через Страницу (403/230) ставит паузу — а медиа и «комментарий жив» всё равно читаются Страницей", async () => {
    await expect(callGraph(instagramApiUrl(`/${GRAPH_VERSION}/me/messages`), PERSONAL, { recipient: { id: PEER }, message: { text: "x" } })).rejects.toThrow();
    // Пауза отправки на месте: следующая отправка сразу личным ключом, Страницу не спрашивает.
    const pageSends = () => calls((u) => u === `${GRAPH}/${PAGE_ID}/messages`).length;
    const sendsAfterFirst = pageSends();
    expect(sendsAfterFirst).toBe(1);
    await expect(callGraph(instagramApiUrl(`/${GRAPH_VERSION}/me/messages`), PERSONAL, { recipient: { id: PEER }, message: { text: "x" } })).rejects.toThrow();
    expect(pageSends()).toBe(1);
    // Чтение — через Страницу, несмотря на паузу.
    expect((await eternal.instagramReadRequest(`/${GRAPH_VERSION}/me/media?fields=id`, PERSONAL)).url).toBe(`${GRAPH}/${IG_ID}/media?fields=id`);
    expect(await commentStillExists({ channel: "INSTAGRAM", commentId: COMMENT }, PERSONAL)).toBe(true);
    expect(calls((u, i) => u === `${GRAPH}/${COMMENT}?fields=id` && authOf(i) === `Bearer ${PAGE_TOKEN}`)).toHaveLength(1);
  });

  it("повтор через Страницу ответил 100/33 — наружу прежний отказ личного ключа, и это не «комментарий удалён»", async () => {
    pageCommentWrite = () => json(MISSING, 400);
    const err = await postCommentReply({ channel: "INSTAGRAM", commentId: COMMENT, parentId: null }, "Здравствуйте!", PERSONAL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).not.toMatch(/does not exist/);
    expect(isCommentGone(err)).toBe(false);
  });

  it("«комментарий жив?»: мёртвый ключ (401) — не знаем, значит жив; только «объекта нет» от площадки — удалён", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { instagramCompanyKeyEnabled: false } });
    eternal.resetMetaEternalCache();
    expect(await commentStillExists({ channel: "INSTAGRAM", commentId: COMMENT }, PERSONAL)).toBe(true);
    await prisma.settings.update({ where: { id: "singleton" }, data: { instagramCompanyKeyEnabled: true } });
    eternal.resetMetaEternalCache();
    pageCommentRead = () => json(MISSING, 400);
    expect(await commentStillExists({ channel: "INSTAGRAM", commentId: COMMENT }, PERSONAL)).toBe(false);
  });

  it("запасной личный профиль после 403/230 отдаёт только имя — «подписан ли» остаётся неизвестным, как на main", async () => {
    // Личный ключ на этот раз жив для профиля: в ответе имя И подписка.
    personalProfile = { id: PEER, username: "real_customer", name: "Клиент", is_user_follow_business: false };
    const profile = await fetchInstagramProfile(`${PEER}`, PERSONAL);
    expect(profile).toEqual({ username: "real_customer", name: "Клиент" });
    expect(profile.isUserFollowBusiness).toBeUndefined();
  });
});

describe("то, что ещё ходило личным ключом (16.12.2026, «навсегда»)", () => {
  it("статистика и «подписчики онлайн» читаются Страницей, личный ключ не нужен", async () => {
    expect((await keyState.fetchInstagramRead(`/${GRAPH_VERSION}/${COMMENT}/insights?metric=views`, PERSONAL)).ok).toBe(true);
    expect((await keyState.fetchInstagramRead(`/${GRAPH_VERSION}/me/insights?metric=online_followers&period=lifetime`, PERSONAL)).ok).toBe(true);
    expect(calls((u) => u.startsWith(`${GRAPH}/${IG_ID}/insights?metric=online_followers`))).toHaveLength(1);
    // Личным ключом идёт только проба «принят ли он», не чтения.
    expect(calls((u, i) => (authOf(i) === `Bearer ${PERSONAL}` || u.includes(PERSONAL)) && !u.includes("/me?fields=id"))).toHaveLength(0);
  });

  it("управляемая запись (одна попытка): личный ключ не принят — сразу адрес Страницы; жив — прежний", async () => {
    const path = `/${COMMENT}/replies`;
    expect(await managedCommentApi("INSTAGRAM", path, PERSONAL)).toEqual({ url: `${GRAPH}${path}`, token: PAGE_TOKEN });
    keyState.resetInstagramKeyStateCache();
    personalAlive = true;
    expect(await managedCommentApi("INSTAGRAM", path, PERSONAL)).toEqual({ url: instagramApiUrl(`/${GRAPH_VERSION}${path}`), token: PERSONAL });
  });

  it("без пути Страницы пробы нет: прежний адрес и ни одного запроса; Настройки говорят «молчит»", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { instagramCompanyKeyEnabled: false } });
    eternal.resetMetaEternalCache();
    expect((await managedCommentApi("INSTAGRAM", `/${COMMENT}`, PERSONAL)).token).toBe(PERSONAL);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await keyState.instagramRefusedPersonalKeys()).get(accountId)).toBe("silent");
  });

  it("Настройки: ключ не принят, но путь Страницы есть — «page»; живой ключ не помечается", async () => {
    expect((await keyState.instagramRefusedPersonalKeys()).get(accountId)).toBe("page");
    keyState.resetInstagramKeyStateCache();
    personalAlive = true;
    expect((await keyState.instagramRefusedPersonalKeys()).has(accountId)).toBe(false);
  });
});
