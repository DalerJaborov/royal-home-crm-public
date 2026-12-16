import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * МАСТЕР «ПОДКЛЮЧИТЬ META», шаг «Проверить» (16.12.2026): только чтение, ошибки Meta — понятными фразами,
 * ключи не попадают в ответ. Сети нет: все обращения к площадкам подменены.
 */
const fetchMock = vi.fn();
vi.mock("../src/messengers/meta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/messengers/meta.js")>()),
  loadCredentials: vi.fn(async () => ({ pageToken: "stand-page-token", pageId: "100200300" })),
  fetchWithRetry: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock("../src/lib/socialVideoChannels.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/socialVideoChannels.js")>()),
  loadChannelInfos: vi.fn(async () => [
    {
      channel: "INSTAGRAM",
      accounts: [
        { id: null, label: "Royal Home", username: null, isDefault: true, ready: true, problem: null },
        { id: "off", label: "Arvan", username: null, isDefault: false, ready: false, problem: "Не введён ключ аккаунта" },
      ],
    },
  ]),
  resolveInstagramTarget: vi.fn(async () => ({ key: "INSTAGRAM", token: "stand-ig-token", label: "основной" })),
}));
vi.mock("../src/lib/instagramPublisher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/instagramPublisher.js")>()),
  resolveInstagramPublisher: vi.fn(async () => ({ ok: true, route: "personal", igUserId: "1784", token: "stand-ig-token", personalToken: "stand-ig-token" })),
}));
vi.mock("../src/lib/socialPublish.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/socialPublish.js")>()),
  checkInstagramPublishingQuota: vi.fn(async () => ({ ok: true, remaining: 40, used: 10, total: 50 })),
}));
vi.mock("../src/lib/threadsAccounts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/threadsAccounts.js")>()),
  resolveThreadsTarget: vi.fn(async () => ({ key: "THREADS", userId: "1", accessToken: "stand-threads-token", label: "основной аккаунт" })),
}));
vi.mock("../src/db.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/db.js")>();
  return {
    ...real,
    prisma: {
      $disconnect: vi.fn(async () => undefined),
      threadsAccount: { findMany: vi.fn(async () => []) },
      settings: {
        findUnique: vi.fn(async () => ({ threadsUserId: "1", threadsAccessToken: "enc", threadsTokenExpiresAt: new Date(Date.now() + 40 * 86_400_000) })),
      },
    },
  };
});

import { plainMetaError, runMetaConnectCheck } from "../src/lib/metaConnectCheck.js";

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  fetchMock.mockReset();
});

describe("plainMetaError", () => {
  it("коды и тексты Meta переводит в понятные фразы", () => {
    expect(plainMetaError("x", 190)).toMatch(/Подключите аккаунт заново/);
    expect(plainMetaError("x", 368)).toMatch(/ограничила/);
    expect(plainMetaError("Missing permission")).toMatch(/прав/);
  });
  it("в незнакомой ошибке прячет ключ", () => {
    expect(plainMetaError("boom access_token=SECRET123")).not.toContain("SECRET123");
  });
});

describe("runMetaConnectCheck", () => {
  it("говорит по каждому аккаунту, можно ли публиковать, и не отдаёт ключи", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("graph.facebook.com") ? answer({ id: "100200300", name: "Royal Home" }) : answer({ id: "1", username: "royal" })
    );
    const res = await runMetaConnectCheck();
    const step = (id: string) => res.steps.find((s) => s.id === id)!;
    expect(step("instagram").items.map((i) => i.state)).toEqual(["ok", "fail"]);
    expect(step("facebook").state).toBe("ok");
    expect(step("threads").state).toBe("ok");
    expect(JSON.stringify(res)).not.toMatch(/stand-(ig|page|threads)-token/);
  });

  it("отозванный ключ Threads — понятная ошибка и подсказка, что сделать", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("graph.facebook.com") ? answer({ name: "p" }) : answer({ error: { message: "Invalid OAuth access token", code: 190 } }, 400)
    );
    const threads = (await runMetaConnectCheck()).steps.find((s) => s.id === "threads")!;
    expect(threads.state).toBe("fail");
    expect(threads.items[0].text).toMatch(/Подключите аккаунт заново/);
    expect(threads.fix).toBeTruthy();
  });
});
