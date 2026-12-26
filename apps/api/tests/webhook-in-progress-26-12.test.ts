import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { isDuplicateDelivery, releaseProcessedMessage } from "../src/lib/webhookDedupe.js";

/**
 * ПОВТОР, ПОКА ПЕРВАЯ ДОСТАВКА ЕЩЁ ИДЁТ (26.12.2026). Сайт ждёт 5 с и повторяет заявку сам; повтор получал «принято»,
 * сайт закрывал заявку, а первая попытка падала — заявки не было нигде. Теперь 503, пока первая не доведена до конца.
 */
const runId = Date.now();
const API_KEY = `test-progress-${runId}`;
const phone = `+992882${String(runId).slice(-6)}`;
let clientId = "";
let saved: { workHoursStart: string; workHoursEnd: string; googleBudgetToken: string | null } | null = null;

beforeAll(async () => {
  process.env.WEBSITE_LEAD_API_KEY = API_KEY;
  const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  saved = { workHoursStart: s.workHoursStart, workHoursEnd: s.workHoursEnd, googleBudgetToken: s.googleBudgetToken };
  await prisma.settings.update({ where: { id: "singleton" }, data: { workHoursStart: "00:00", workHoursEnd: "24:00", googleBudgetToken: API_KEY } });
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  delete process.env.WEBSITE_LEAD_API_KEY;
  if (saved) await prisma.settings.update({ where: { id: "singleton" }, data: saved });
  await prisma.interaction.deleteMany({ where: { clientId } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.processedMessage.deleteMany({ where: { OR: [{ channel: "WEBSITE_LEAD" }, { messageId: { contains: String(runId) } }] } });
});

/** Первый вызов висит, пока не отпустим, и падает; остальные идут как обычно. */
function hangFirst<T extends object>(target: T, method: keyof T & string) {
  let fail: () => void = () => {};
  let entered: () => void = () => {};
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<never>((_, reject) => { fail = () => reject(new Error("соединение с базой потеряно")); });
  gate.catch(() => {});
  vi.spyOn(target, method as never).mockImplementationOnce((() => { entered(); return gate; }) as never);
  return { inside, fail };
}

describe("заявка с сайта", () => {
  const lead = (comment: string) => request(app).post("/api/v1/webhooks/website-lead").set("X-Api-Key", API_KEY)
    .send({ fullName: "Клиент повтора", phone, comment, districtName: "Нет такого района" });
  const notes = (text: string) => prisma.interaction.count({ where: { clientId, notes: { contains: text } } });

  it("первая висит → повтор 503; первая упала → повтор проходит; дальше 200 без второй записи", async () => {
    clientId = (await lead("Самая первая заявка")).body.clientId;
    expect(clientId).toBeTruthy();
    const hang = hangFirst(prisma.district, "findFirst");
    const first = lead("Вторая квартира").then((r) => r);
    await hang.inside;
    const during = await lead("Вторая квартира");
    expect(during.status).toBe(503);
    expect(during.body.clientId).toBeUndefined();
    hang.fail();
    expect((await first).status).toBe(500);

    const retry = await lead("Вторая квартира");
    expect([retry.status, retry.body.clientId]).toEqual([200, clientId]);
    const written = await notes("Вторая квартира");
    expect(written).toBeGreaterThan(0);
    expect((await lead("Вторая квартира")).status).toBe(200);
    expect(await notes("Вторая квартира")).toBe(written);
  });
});

describe("оповещение бюджета Google", () => {
  it("первая доставка висит → повтор 503, а не «принято»", async () => {
    const messageId = `budget-${runId}`;
    const push = () => request(app).post(`/api/v1/webhooks/google-budget?token=${API_KEY}`).send({ message: { messageId,
      data: Buffer.from(JSON.stringify({ costAmount: 1, budgetAmount: 10, alertThresholdExceeded: 0.1 })).toString("base64") } });
    const hang = hangFirst(prisma.agent, "findMany");
    const first = push().then((r) => r);
    await hang.inside;
    expect((await push()).status).toBe(503);
    hang.fail();
    expect((await first).status).toBe(500);
    // Доставка доведена до конца — повтор «принято», оповещение второй раз не уходит.
    await prisma.processedMessage.create({ data: { channel: "GOOGLE_BUDGET", messageId, completedAt: new Date() } });
    expect((await push()).body.duplicate).toBe(true);
  });
});

describe("снятие отметки", () => {
  it("отметку, перехваченную другим процессом, упавшая доставка не снимает; свою снимает", async () => {
    const id = `owner-${runId}`;
    expect(await isDuplicateDelivery("WEBSITE_LEAD", id)).toBe(false);
    await prisma.processedMessage.updateMany({ where: { messageId: id }, data: { claimedBy: randomUUID() } });
    await releaseProcessedMessage("WEBSITE_LEAD", id);
    expect(await prisma.processedMessage.count({ where: { messageId: id } })).toBe(1);
    await prisma.processedMessage.deleteMany({ where: { messageId: id } });
    expect(await isDuplicateDelivery("WEBSITE_LEAD", id)).toBe(false);
    await releaseProcessedMessage("WEBSITE_LEAD", id);
    expect(await prisma.processedMessage.count({ where: { messageId: id } })).toBe(0);
  });
});
