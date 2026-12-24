import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { resetAccountsCache, saveAccount } from "../src/messengers/accounts.js";
import {
  checkInstagramSubscriptions,
  ensureInstagramSubscription,
  findSilentInstagramAccounts,
  parseSubscribedAppIds,
  parseSubscribedFields,
  OPTIONAL_INSTAGRAM_FIELDS,
  REQUIRED_INSTAGRAM_FIELDS,
  runInstagramSubscriptionWatch,
} from "../src/lib/instagramWebhookSubscription.js";

/**
 * Подписка аккаунтов Instagram на наши уведомления (02.10.2026).
 *
 * С 21.09 Meta перестала присылать события Royal Home Info — ни писем, ни
 * комментариев, — и в «Диалогах» под этим аккаунтом последней осталась
 * переписка 21 сентября. CRM подписку не проверяла вовсе; теперь проверяет,
 * восстанавливает и замечает замолчавший аккаунт.
 */

const IG_A = "17841400000301";
const IG_B = "17841400000302";

async function clear() {
  await prisma.errorLog.deleteMany({ where: { source: "meta", dedupKey: "ig-subscription-app-mismatch", message: { contains: "app-aaa" } } });
  await prisma.botConversation.deleteMany({ where: { subscriberId: { startsWith: "test-igsub-" } } });
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { startsWith: "ig-account-silent:" } } });
  await prisma.messengerAccount.deleteMany({ where: { externalId: { in: [IG_A, IG_B] } } });
  resetAccountsCache();
}

/** Выключатель правок (ревью #651): в этом файле ВКЛ, как прежде; выключенный — отдельный тест ниже. */
let editsSwitchBefore: boolean | null = null;
const editsSwitch = (on: boolean) => prisma.settings.update({ where: { id: "singleton" }, data: { clientMessageEditsEnabled: on } });
beforeAll(async () => {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
  editsSwitchBefore = (await prisma.settings.findUnique({ where: { id: "singleton" }, select: { clientMessageEditsEnabled: true } }))?.clientMessageEditsEnabled ?? null;
  await editsSwitch(true);
});
beforeEach(clear);
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await clear();
  if (editsSwitchBefore !== null) await editsSwitch(editsSwitchBefore);
});

describe("ответ Meta о подписке", () => {
  it("собирает поля и строками, и объектами", () => {
    expect(
      parseSubscribedFields({ data: [{ subscribed_fields: ["messages", { name: "comments" }] }, { subscribed_fields: ["messages"] }] })
    ).toEqual(["messages", "comments"]);
    expect(parseSubscribedFields({ data: [] })).toEqual([]);
    expect(parseSubscribedFields("мусор")).toEqual([]);
  });

  it("достаёт, на какие приложения подписан аккаунт", () => {
    expect(parseSubscribedAppIds({ data: [{ id: "18085797515299054", subscribed_fields: ["messages"] }] })).toEqual([
      "18085797515299054",
    ]);
    expect(parseSubscribedAppIds({ data: [{ subscribed_fields: ["messages"] }] })).toEqual([]);
  });
});

describe("проверка и починка подписки", () => {
  function stub(getBody: unknown, postBody: unknown = { success: true }, getStatus = 200) {
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string }) => {
        const method = init?.method ?? "GET";
        calls.push({ url: decodeURIComponent(String(url)), method });
        if (method === "POST") return new Response(JSON.stringify(postBody), { status: 200 });
        return new Response(JSON.stringify(getBody), { status: getStatus });
      })
    );
    return calls;
  }

  it("всё на месте — ничего не трогает", async () => {
    const calls = stub({ data: [{ subscribed_fields: [...REQUIRED_INSTAGRAM_FIELDS, ...OPTIONAL_INSTAGRAM_FIELDS, "message_reactions"] }] });
    const outcome = await ensureInstagramSubscription("tok");
    expect(outcome.status).toBe("ok");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("подписка слетела — подписывает заново, не теряя прежних полей", async () => {
    const calls = stub({ data: [{ subscribed_fields: ["message_reactions"] }] });
    const outcome = await ensureInstagramSubscription("tok");
    expect(outcome.status).toBe("restored");
    if (outcome.status !== "restored") return;
    expect(outcome.missing).toEqual([...REQUIRED_INSTAGRAM_FIELDS]);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toContain("/me/subscribed_apps?subscribed_fields=");
    for (const f of [...REQUIRED_INSTAGRAM_FIELDS, "message_reactions"]) expect(post?.url).toContain(f);
  });

  // Правка сообщения клиентом (24.12.2026): желательное поле — отдельным запросом. Отказ Meta на него не портит
  // обязательные и не повторяется каждый обход (сутки).
  it("нет только желательного поля — просит его отдельно; отказ не ломает «всё на месте»", async () => {
    const calls = stub({ data: [{ subscribed_fields: [...REQUIRED_INSTAGRAM_FIELDS] }] }, { success: false });
    const outcome = await ensureInstagramSubscription("tok-optional-refused");
    expect(outcome.status).toBe("ok");
    if (outcome.status === "ok") expect(outcome.fields).not.toContain("message_edit");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(calls.find((c) => c.method === "POST")?.url).toContain("message_edit");
    await ensureInstagramSubscription("tok-optional-refused");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("выключатель правок выключен — подписку у Meta не трогаем: обязательные на месте, message_edit не просим", async () => {
    await editsSwitch(false);
    try {
      const calls = stub({ data: [{ subscribed_fields: [...REQUIRED_INSTAGRAM_FIELDS] }] });
      const outcome = await ensureInstagramSubscription("tok-switch-off");
      expect(outcome.status).toBe("ok");
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    } finally {
      await editsSwitch(true);
    }
  });

  it("обязательные слетели, а желательное Meta не даёт — обязательные всё равно восстановлены", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
      const u = decodeURIComponent(String(url));
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ data: [] }), { status: 200 });
      calls.push(u);
      return u.includes("message_edit")
        ? new Response(JSON.stringify({ error: { message: "Invalid field" } }), { status: 400 })
        : new Response(JSON.stringify({ success: true }), { status: 200 });
    }));
    const outcome = await ensureInstagramSubscription("tok-required-then-optional");
    expect(outcome.status).toBe("restored");
    expect(calls[0]).not.toContain("message_edit");
    for (const f of REQUIRED_INSTAGRAM_FIELDS) expect(calls[0]).toContain(f);
    expect(calls[1]).toContain("message_edit");
  });

  it("пустой ответ (аккаунт не подписан вовсе) — тоже восстанавливает", async () => {
    stub({ data: [] });
    expect((await ensureInstagramSubscription("tok")).status).toBe("restored");
  });

  it.each([400, 401])("отказ Meta %s — честный «не смог», без подписки вслепую", async (status) => {
    const calls = stub({ error: { message: "Invalid OAuth access token" } }, { success: true }, status);
    const outcome = await ensureInstagramSubscription("tok");
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") expect(outcome.error).toContain("Invalid OAuth access token");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("Meta не приняла подписку — тоже «не смог»", async () => {
    stub({ data: [] }, { success: false });
    expect((await ensureInstagramSubscription("tok")).status).toBe("failed");
  });

  it("сеть упала — «не смог», без исключения наружу", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("fetch failed");
      })
    );
    expect((await ensureInstagramSubscription("tok")).status).toBe("failed");
  });
});

describe("разные идентификаторы подписок", () => {
  it("сохраняет диагностику обоих аккаунтов без недоказанного вывода о потере сообщений", async () => {
    await saveAccount({ channel: "INSTAGRAM", externalId: IG_A, title: "Тест А", token: "t-app-a", isDefault: true });
    await saveAccount({ channel: "INSTAGRAM", externalId: IG_B, title: "Тест Б", token: "t-app-b" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        const sent = `${decodeURIComponent(String(url))} ${init?.headers?.Authorization ?? ""}`;
        const app = sent.includes("t-app-b") ? "app-bbb" : "app-aaa";
        return new Response(JSON.stringify({ data: [{ id: app, subscribed_fields: [...REQUIRED_INSTAGRAM_FIELDS] }] }), {
          status: 200,
        });
      })
    );
    await checkInstagramSubscriptions();
    const row = await prisma.errorLog.findFirst({
      where: { source: "meta", dedupKey: "ig-subscription-app-mismatch", message: { contains: "app-aaa" } },
      orderBy: { createdAt: "desc" },
    });
    expect(row?.message).toContain("«Тест А» — app-aaa");
    expect(row?.message).toContain("«Тест Б» — app-bbb");
    expect(row?.message).toContain("разные идентификаторы подписок");
    expect(row?.message).toContain("само по себе не доказывает");
    expect(row?.message).not.toContain("Письма аккаунта, подписанного не на наше приложение, в CRM не приходят");
    expect(row?.message).not.toContain("подключите его заново");
  });

  // 25.11.2026: отказ ключа (401) — отметка «доступ потерян» через общую дверь (lib/instagramAccountAccess.ts), своей
  // строки «не удалось проверить подписку» нет, следующий обход аккаунт не дёргает. Отказ не про ключ — строка как раньше.
  it("отказ авторизации Meta — отметка через дверь, без своей строки; следующий обход аккаунт не трогает", async () => {
    const id = await saveAccount({ channel: "INSTAGRAM", externalId: IG_A, title: "Тест А", token: "test-denied", isDefault: true });
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: "Invalid OAuth access token" } }), { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    expect(await checkInstagramSubscriptions()).toEqual({ ok: 0, restored: 0, failed: 1 });
    expect((await prisma.messengerAccount.findUnique({ where: { id }, select: { accessLostAt: true } }))?.accessLostAt).not.toBeNull();
    expect(await prisma.errorLog.count({ where: { dedupKey: `ig-subscription-failed:${id}` } })).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    await checkInstagramSubscriptions();
    expect(fetch).toHaveBeenCalledTimes(1);
    await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { startsWith: `ig-account-locked:${id}` } } });
  });

  it("отказ не про ключ — строка «не удалось проверить подписку», отметки нет", async () => {
    const id = await saveAccount({ channel: "INSTAGRAM", externalId: IG_A, title: "Тест А", token: "test-other-fail", isDefault: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "An unknown error occurred", code: 1 } }), { status: 400 })));
    expect(await checkInstagramSubscriptions()).toEqual({ ok: 0, restored: 0, failed: 1 });
    expect((await prisma.messengerAccount.findUnique({ where: { id }, select: { accessLostAt: true } }))?.accessLostAt).toBeNull();
    const row = await prisma.errorLog.findFirst({ where: { dedupKey: `ig-subscription-failed:${id}` } });
    expect(row?.message).toContain("не удалось проверить подписку");
  });

  it("сохраняет восстановление отсутствующих полей и его предупреждение", async () => {
    const id = await saveAccount({ channel: "INSTAGRAM", externalId: IG_A, title: "Тест А", token: "test-missing-fields", isDefault: true });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { method?: string }) => new Response(JSON.stringify(
      init?.method === "POST" ? { success: true } : { data: [{ id: "app-aaa", subscribed_fields: ["message_reactions"] }] }
    ), { status: 200 })));
    expect(await checkInstagramSubscriptions()).toEqual({ ok: 0, restored: 1, failed: 0 });
    const row = await prisma.errorLog.findFirst({ where: { dedupKey: `ig-subscription-restored:${id}` } });
    expect(row?.message).toContain("подписка на уведомления дополнена");
    for (const field of REQUIRED_INSTAGRAM_FIELDS) expect(row?.message).toContain(field);
  });
});

describe("сторож тишины", () => {
  async function seed(accountId: string, prefix: string, count: number, at: Date) {
    await prisma.botConversation.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        channel: "INSTAGRAM",
        subscriberId: `test-igsub-${prefix}-${i}`,
        accountId,
        lastMessageAt: at,
      })),
    });
  }

  async function accounts() {
    const a = await saveAccount({ channel: "INSTAGRAM", externalId: IG_A, title: "Тест А", token: "t-a", isDefault: true });
    const b = await saveAccount({ channel: "INSTAGRAM", externalId: IG_B, title: "Тест Б", token: "t-b" });
    return { a, b };
  }

  const now = new Date();
  const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60 * 1000);

  it("замечает аккаунт, который молчит, пока соседний получает письма", async () => {
    const { a, b } = await accounts();
    await seed(a, "a", 3, daysAgo(0.5));
    await seed(b, "b", 12, daysAgo(11));
    const silent = (await findSilentInstagramAccounts(now)).filter((s) => [a, b].includes(s.id));
    expect(silent.map((s) => s.title)).toEqual(["Тест Б"]);
  });

  it("предупреждает о паузе в диалогах, не выдавая её за доказанный отказ Meta", async () => {
    const { a, b } = await accounts();
    await seed(a, "active", 3, daysAgo(0.5));
    await seed(b, "silent", 12, daysAgo(11));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "same-subscription", subscribed_fields: [...REQUIRED_INSTAGRAM_FIELDS] }] }), { status: 200 })));
    expect((await runInstagramSubscriptionWatch()).silent).toBe(1);
    const row = await prisma.errorLog.findFirst({ where: { dedupKey: `ig-account-silent:${b}` } });
    expect(row?.message).toContain("диалоги в CRM не обновлялись");
    expect(row?.message).toContain("Причина паузы неизвестна");
    expect(row?.message).not.toContain("Meta перестала присылать");
  });

  it("21.11: тишина — ещё и тревога руководству (РОП тоже), «к сведению», одна на эпизод", async () => {
    const { a, b } = await accounts();
    await seed(a, "active", 3, daysAgo(0.5));
    await seed(b, "silent", 12, daysAgo(11));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "same-subscription", subscribed_fields: [...REQUIRED_INSTAGRAM_FIELDS] }] }), { status: 200 })));
    await runInstagramSubscriptionWatch();
    await runInstagramSubscriptionWatch();
    const alerts = await prisma.pendingDirectorAlert.findMany({ where: { tag: { startsWith: `ig-account-silent:${b}:` } } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].recipientRoles.slice().sort()).toEqual(["ADMIN", "DIRECTOR", "HEAD_OF_SALES"]);
    expect(alerts[0].body).toContain("Подписка на Webhooks");
  });

  it("21.11: живой аккаунт (10+ переписок за неделю) замолчал на сутки с лишним — уже тишина (Arvan: ждали трое суток)", async () => {
    const { a, b } = await accounts();
    await seed(a, "active", 3, daysAgo(0.2));
    await seed(b, "busy", 12, daysAgo(1.5));
    const silent = (await findSilentInstagramAccounts(now)).filter((s) => [a, b].includes(s.id));
    expect(silent.map((s) => s.title)).toEqual(["Тест Б"]);
  });

  it("21.11: тот же перерыв у тихого аккаунта (меньше 10 за неделю) — ещё не тишина", async () => {
    const { a, b } = await accounts();
    await seed(a, "active", 3, daysAgo(0.2));
    await seed(b, "calm", 9, daysAgo(1.5));
    await seed(b, "calm-old", 3, daysAgo(20));
    const silent = (await findSilentInstagramAccounts(now)).filter((s) => [a, b].includes(s.id));
    expect(silent).toEqual([]);
  });

  it("21.11: аккаунт, к которому Meta закрыла доступ, — не «молчит» и подписку не дёргаем", async () => {
    const { a, b } = await accounts();
    await seed(a, "active", 3, daysAgo(0.5));
    await seed(b, "locked", 12, daysAgo(11));
    await prisma.messengerAccount.update({ where: { id: b }, data: { accessLostAt: new Date(), accessLostReason: "HTTP 401" } });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "same-subscription", subscribed_fields: [...REQUIRED_INSTAGRAM_FIELDS] }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const silent = (await findSilentInstagramAccounts(now)).filter((s) => [a, b].includes(s.id));
    expect(silent).toEqual([]);
    expect(await checkInstagramSubscriptions()).toMatchObject({ failed: 0 });
    // Маркер закрытого аккаунта («t-b») в запросах не встречается вовсе.
    expect(JSON.stringify(fetchMock.mock.calls)).not.toMatch(/Bearer t-b"|access_token=t-b/);
    expect(JSON.stringify(fetchMock.mock.calls)).toMatch(/t-a/);
  });

  it("тихо у всех — не тревога (выходные, а не поломка)", async () => {
    const { a, b } = await accounts();
    await seed(a, "a", 12, daysAgo(5));
    await seed(b, "b", 12, daysAgo(6));
    const silent = (await findSilentInstagramAccounts(now)).filter((s) => [a, b].includes(s.id));
    expect(silent).toEqual([]);
  });

  it("у аккаунта почти нет истории — по паузе не судим", async () => {
    const { a, b } = await accounts();
    await seed(a, "a", 3, daysAgo(0.5));
    await seed(b, "b", 2, daysAgo(11));
    const silent = (await findSilentInstagramAccounts(now)).filter((s) => [a, b].includes(s.id));
    expect(silent).toEqual([]);
  });
});
