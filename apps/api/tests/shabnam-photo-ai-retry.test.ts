import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * СБОЙ СВЕРКИ ФОТО НЕ ЕСТ СУТОЧНЫЙ БЮДЖЕТ (ревью ролей Шабнам 28.11.2026).
 *
 * Модель не ответила (пусто, мусор, нет фото) — пара помечается «сбой» и ждёт сутки. Раньше она оставалась
 * «не сверенной» и попадала в каждый прогон (раз в 6 часов), съедая место из 50 пар в сутки. Здесь — настоящая
 * база: фильтр «кого сверять» написан запросом Prisma, и проверять его надо запросом, а не копией условия.
 */
const { prisma } = await import("../src/db.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { runPhotoAiChecks, AI_ERROR, AI_ERROR_RETRY_HOURS, AI_RECHECK_DAYS, AI_FINAL_RECHECK_DAYS } = await import("../src/lib/market/photoAiCompare.js");

const runId = Date.now();
const photoUrl = `https://example.test/photo-ai-retry-${runId}.jpg`;
let agentId = "";
let districtId = "";
let propertyId = "";
let listingId = "";
let matchId = "";
let savedSwitch: boolean | null = null;

/** Подменная модель: помнит, сверяли ли именно нашу пару, и отвечает заданным вердиктом. */
function stubCompare(answer: { verdict: "same" | "different" | "unsure"; confidence: number } | null) {
  const calls: string[][] = [];
  const fn = (async (ours: string[]) => {
    calls.push(ours);
    return answer;
  }) as Parameters<typeof runPhotoAiChecks>[2];
  return { fn, ourCalls: () => calls.filter((c) => c.includes(photoUrl)).length };
}

beforeAll(async () => {
  agentId = await createTestAgent(`Агент сверки фото ${runId}`);
  districtId = (await prisma.district.create({ data: { name: `Район сверки ${runId}` } })).id;
  const p = await prisma.property.create({
    data: {
      title: `Сверка фото ${runId}`, type: "APARTMENT", rooms: 2, areaSqm: 60, floor: 4, totalFloors: 9, price: 700000, currency: "TJS",
      districtId, address: "Тестовая, 1", condition: "GOOD", status: "AVAILABLE", assignedAgentId: agentId,
      photos: { create: [{ url: photoUrl, thumbUrl: photoUrl, order: 0 }] },
    } as never,
  });
  propertyId = p.id;
  const l = await prisma.marketListing.create({
    data: {
      source: "somon.tj", sourceId: `photo-ai-retry-${runId}`, sourceUrl: `https://somon.tj/adv/${runId}_photo_ai/`,
      dealType: "SALE", propertyType: "APARTMENT", city: "Душанбе", districtName: "Тест", rooms: 2, areaSqm: 60,
      price: 700000, currency: "TJS", priceTjs: 700000, title: "2-комн., сверка фото", isActive: true, photoCount: 3, raw: {},
    } as never,
  });
  listingId = l.id;
  matchId = (await prisma.propertyMarketMatch.create({
    data: { propertyId, listingId, score: 60, reasons: [{ code: "rooms", label: "комнаты" }], foundAt: new Date(Date.now() + 86_400_000) },
  })).id;
  const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { shabnamPhotoAiEnabled: true } });
  savedSwitch = s.shabnamPhotoAiEnabled;
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamPhotoAiEnabled: true } });
});

afterAll(async () => {
  if (savedSwitch !== null) await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamPhotoAiEnabled: savedSwitch } });
  await prisma.propertyMarketMatch.deleteMany({ where: { id: matchId } });
  await prisma.marketListing.deleteMany({ where: { id: listingId } });
  await prisma.property.deleteMany({ where: { id: propertyId } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await deleteAgentsWithTraces([agentId]);
  await prisma.$disconnect();
});

describe("сверка фото: модель не ответила", () => {
  // Время прогонов — на сутки вперёд от настоящего, чтобы «сегодняшний» бюджет не делить с другими тестами базы.
  const t0 = new Date(Date.now() + 2 * 86_400_000);
  const isMaybe = () => true;

  it("пара помечается «сбой» и в следующий прогон (через 6 часов) не берётся", async () => {
    const first = stubCompare(null);
    await runPhotoAiChecks(isMaybe, t0, first.fn);
    expect(first.ourCalls()).toBe(1);
    const row = await prisma.propertyMarketMatch.findUniqueOrThrow({ where: { id: matchId } });
    expect(row.aiVerdict).toBe(AI_ERROR);
    expect(row.aiCheckedAt?.getTime()).toBe(t0.getTime());
    expect(row.aiConfidence).toBeNull();
    // Причины пары не тронуты: «сбой» ничего не добавляет и не убирает.
    expect(row.reasons).toEqual([{ code: "rooms", label: "комнаты" }]);

    const second = stubCompare(null);
    await runPhotoAiChecks(isMaybe, new Date(t0.getTime() + 6 * 3_600_000), second.fn);
    expect(second.ourCalls()).toBe(0);
  });

  it("через сутки пара сверяется снова, и ответ модели заменяет «сбой»", async () => {
    const later = new Date(t0.getTime() + (AI_ERROR_RETRY_HOURS + 1) * 3_600_000);
    const retry = stubCompare({ verdict: "different", confidence: 95 });
    await runPhotoAiChecks(isMaybe, later, retry.fn);
    expect(retry.ourCalls()).toBe(1);
    const row = await prisma.propertyMarketMatch.findUniqueOrThrow({ where: { id: matchId } });
    expect(row.aiVerdict).toBe("different");
    expect(row.aiConfidence).toBe(95);

    // Обычный вердикт живёт неделю: через сутки пару не трогаем.
    const next = stubCompare(null);
    await runPhotoAiChecks(isMaybe, new Date(later.getTime() + (AI_ERROR_RETRY_HOURS + 1) * 3_600_000), next.fn);
    expect(next.ourCalls()).toBe(0);

    // Уверенное «разные» (95%) не перепроверяется через неделю — те же фото дали бы тот же ответ
    // и те же деньги (17.12.2026) — а через месяц перепроверяется: объявление могло сменить фото.
    const week = stubCompare({ verdict: "different", confidence: 95 });
    await runPhotoAiChecks(isMaybe, new Date(later.getTime() + (AI_RECHECK_DAYS + 1) * 86_400_000), week.fn);
    expect(week.ourCalls()).toBe(0);
    const month = stubCompare({ verdict: "unsure", confidence: 40 });
    const monthAt = new Date(later.getTime() + (AI_FINAL_RECHECK_DAYS + 1) * 86_400_000);
    await runPhotoAiChecks(isMaybe, monthAt, month.fn);
    expect(month.ourCalls()).toBe(1);

    // «Не уверена» — как и раньше, через неделю снова.
    const unsureWeek = stubCompare({ verdict: "different", confidence: 50 });
    await runPhotoAiChecks(isMaybe, new Date(monthAt.getTime() + (AI_RECHECK_DAYS + 1) * 86_400_000), unsureWeek.fn);
    expect(unsureWeek.ourCalls()).toBe(1);
  });
});
