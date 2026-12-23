import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { claimProviderRefusedLine, releaseProviderRefusedLine } from "../src/lib/customerProviderRefused.js";

/** Ревью 23.12, М1: два почти одновременных сообщения при отказе Google — одна фраза. Отметка атомарна и ставится ДО плана. */
const ids: string[] = [];
afterAll(async () => {
  await prisma.processedMessage.deleteMany({ where: { channel: "customer-provider-refused-line", messageId: { in: ids } } });
  await prisma.$disconnect();
});

describe("фраза «ИИ-сервис не работает» — одна на переписку", () => {
  it("две одновременные попытки: фразу получает только одна; снятая отметка снова доступна", async () => {
    const id = randomUUID(); ids.push(id);
    const [a, b] = await Promise.all([claimProviderRefusedLine(id), claimProviderRefusedLine(id)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await claimProviderRefusedLine(id)).toBe(false);
    await releaseProviderRefusedLine(id);
    expect(await claimProviderRefusedLine(id)).toBe(true);
  });
});
