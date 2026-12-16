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
const { postCommentReply, setCommentHidden } = await import("../src/messengers/commentGraphActions.js");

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
const CONSENT = { error: { message: "(#230) User consent is required to access user profile", type: "OAuthException", code: 230 } };

let accountId = "";
let before: Record<string, unknown> | null = null;
const fetchMock = vi.fn();
const authOf = (init?: RequestInit) => (init?.headers as Record<string, string> | undefined)?.Authorization;
const calls = (pred: (url: string, init?: RequestInit) => boolean) => fetchMock.mock.calls.filter(([u, i]) => pred(String(u), i as RequestInit));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
/** Что Страница отдаёт списком переписок с этим собеседником. */
let participants: Array<{ id: string; username?: string }> = [];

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
    if (personal) return json(DEAD, 401); // личный ключ мёртв на ЛЮБОМ адресе Instagram
    if (auth !== `Bearer ${PAGE_TOKEN}`) return json({ error: { message: `unexpected ${url}` } }, 404);
    if (url === `${GRAPH}/${PAGE_ID}/conversations?platform=instagram&user_id=${PEER}&fields=participants`) {
      return json({ data: [{ id: "conv-1", participants: { data: participants } }] });
    }
    if (url.startsWith(`${GRAPH}/${PEER}?fields=`)) return json(CONSENT, 403);
    if (url === `${GRAPH}/${COMMENT}/replies` && init?.method === "POST") return json({ id: `reply-${run}` });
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
