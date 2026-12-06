import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { cleanStoredCaptionPhones } from "../src/lib/captionPhoneCleanup.js";
import { buildContactFooter } from "../src/lib/reelsCaptionTemplate.js";

/**
 * Ревью 7: разовая чистка сохранённых подписей. По умолчанию — только счёт (dry-run), с apply — запись
 * условным update и version +1; повторный прогон ничего не меняет; концовка с номером агента цела.
 */
const runId = String(Date.now()).slice(-6);
const AGENT = { fullName: "Зарина Тестова", phone: `+99293${runId}0` };
let propertyId = "";
let cleanId = "";
let shortId = 0;
let districtId = "";
let agentId = "";

const dirty = [
  "🏛 Продаётся квартира:",
  "✅Адрес: Рудаки 45, хозяин 019.13.05.43",
  "✅Цена: 350 000 сомони",
  buildContactFooter(AGENT),
  "Объект №1",
].join("\n");

beforeAll(async () => {
  districtId = (await prisma.district.create({ data: { name: `Тест-район-чистка-${runId}` } })).id;
  agentId = (await prisma.agent.create({ data: { fullName: AGENT.fullName, phone: AGENT.phone, role: "AGENT", passwordHash: "x" } })).id;
  const base = { type: "APARTMENT" as const, areaSqm: 50, price: 40000, currency: "USD" as const, districtId, condition: "GOOD" as const, assignedAgentId: agentId };
  const p = await prisma.property.create({ data: { ...base, title: `Чистка-${runId}`, address: "Рудаки 45", ownerContact: "+992 019 13 05 43", reelsCaption: dirty } });
  propertyId = p.id;
  shortId = p.shortId;
  cleanId = (await prisma.property.create({ data: { ...base, title: `Чистка-чистая-${runId}`, address: "Айни 1", reelsCaption: "✅Цена: 350 000 сомони\nОбъект №2" } })).id;
});

afterAll(async () => {
  await prisma.property.deleteMany({ where: { id: { in: [propertyId, cleanId] } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.district.deleteMany({ where: { id: districtId } });
});

describe("ревью 7: чистка сохранённых подписей", () => {
  it("по умолчанию — dry-run: объект в отчёте, база не тронута, в отчёте нет текста подписи", async () => {
    const before = await prisma.property.findUniqueOrThrow({ where: { id: propertyId } });
    const report = await cleanStoredCaptionPhones();
    expect(report.mode).toBe("dry-run");
    const row = report.rows.find((r) => r.shortId === shortId);
    expect(row).toBeDefined();
    expect(row?.written).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("019");
    const after = await prisma.property.findUniqueOrThrow({ where: { id: propertyId } });
    expect(after.reelsCaption).toBe(dirty);
    expect(after.version).toBe(before.version);
  });

  it("apply: номер вырезан, концовка агента цела, version +1; повтор ничего не меняет", async () => {
    const before = await prisma.property.findUniqueOrThrow({ where: { id: propertyId } });
    const report = await cleanStoredCaptionPhones({ apply: true });
    expect(report.rows.find((r) => r.shortId === shortId)?.written).toBe(true);
    const after = await prisma.property.findUniqueOrThrow({ where: { id: propertyId } });
    expect((after.reelsCaption ?? "").replace(/\D/gu, "")).not.toContain("019130543");
    expect(after.reelsCaption).toContain(buildContactFooter(AGENT));
    expect(after.reelsCaption).toContain("Рудаки 45");
    expect(after.version).toBe(before.version + 1);
    const clean = await prisma.property.findUniqueOrThrow({ where: { id: cleanId } });
    expect(clean.reelsCaption).toBe("✅Цена: 350 000 сомони\nОбъект №2");

    const again = await cleanStoredCaptionPhones({ apply: true });
    expect(again.rows.find((r) => r.shortId === shortId)).toBeUndefined();
  });
});
