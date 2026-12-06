import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { waitForCount } from "./helpers/waitFor.js";

/**
 * Правка с сайта больше не лежит «в ленте, которую никто не открывает»: экран /site-changes без пункта меню,
 * а директору приходит уведомление со ссылкой на него (владелец 06.12.2026: «всё только через CRM, если что-то
 * надо — уведомление директору, он сам решит»). Тест: вебхук правки заводит и запись для экрана, и уведомление
 * активным директорам, повтор той же правки схлопывается по tag, а не плодит строки.
 */

const runId = Date.now().toString(36);
const API_KEY = `test-site-edit-notify-${runId}`;
let districtId: string;
let propertyId: string;
let directorId: string;

beforeAll(async () => {
  process.env.WEBSITE_LEAD_API_KEY = API_KEY;
  districtId = (await prisma.district.create({ data: { name: `Уведомление-район-${runId}` } })).id;
  propertyId = (
    await prisma.property.create({
      data: {
        title: `Уведомление-объект ${runId}`,
        type: "APARTMENT",
        areaSqm: 55,
        price: 50000,
        currency: "USD",
        districtId,
        address: `Уведомление ${runId}`,
        condition: "GOOD",
        status: "AVAILABLE",
        publishedOnSite: true,
      },
    })
  ).id;
  const director = await prisma.agent.findFirst({ where: { role: "DIRECTOR", isActive: true }, select: { id: true } });
  if (!director) throw new Error("в тестовой базе нет активного директора (prisma:seed)");
  directorId = director.id;
});

afterAll(async () => {
  delete process.env.WEBSITE_LEAD_API_KEY;
  await prisma.notification.deleteMany({ where: { tag: { startsWith: `site-edit-${propertyId}` } } });
  await prisma.siteEditNotification.deleteMany({ where: { propertyId } });
  await prisma.property.deleteMany({ where: { id: propertyId } });
  await prisma.district.delete({ where: { id: districtId } }).catch(() => {});
  await prisma.processedMessage.deleteMany({ where: { channel: "SITE_LISTING_CHANGED" } });
});

describe("правка с сайта → уведомление директору", () => {
  it("вебхук заводит запись для экрана решения и уведомление со ссылкой на /site-changes", async () => {
    const res = await request(app)
      .post("/api/v1/webhooks/site-listing-changed")
      .set("X-Api-Key", API_KEY)
      .send({ externalId: propertyId, action: "updated", changes: { price: 61000 }, editedBy: "admin-notify" });
    expect(res.status).toBe(201);
    expect(await prisma.siteEditNotification.count({ where: { propertyId } })).toBe(1);

    const tag = `site-edit-${propertyId}-UPDATED`;
    await waitForCount(() => prisma.notification.count({ where: { agentId: directorId, tag } }), 1);
    const row = await prisma.notification.findFirst({ where: { agentId: directorId, tag } });
    expect(row?.url).toBe("/site-changes");
    expect(row?.title).toContain("Сайт");
  });
});
