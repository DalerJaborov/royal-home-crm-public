/**
 * , п.6 (30.11.2026): своя отправка через дверь (sendStaffNotice с `deliver`) слала свой текст
 * мимо маски номеров — priceWatch, dailyRecap, agentSharePost, botSilenceWatch, assistantPropertyOffers.
 * Теперь дверь отдаёт в deliver маску по праву получателя, и каждый deliver обязан её звать.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { prisma } = await import("../src/db.js");
const { sendStaffNotice } = await import("../src/telegram/staffNotice.js");

const runId = String(Date.now()).slice(-7);
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const ids: string[] = [];

async function makeAgent(role: "AGENT" | "DIRECTOR", n: number) {
  const chat = String(860_000_000 + Number(runId) + n);
  const agent = await prisma.agent.create({ data: {
    fullName: `Маска двери ${runId}-${n}`, phone: `+99297${runId.slice(-5)}${String(n).padStart(2, "0")}`, role,
    passwordHash: await bcrypt.hash("testpass123", 4), telegramChatId: chat, telegramUserId: chat,
  } });
  ids.push(agent.id);
  return agent.id;
}

afterAll(async () => {
  await prisma.staffNotice.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.agent.deleteMany({ where: { id: { in: ids } } });
});

describe("sendStaffNotice с deliver: маска по праву получателя", () => {
  let agentId = "";
  let directorId = "";
  beforeAll(async () => {
    agentId = await makeAgent("AGENT", 1);
    directorId = await makeAgent("DIRECTOR", 2);
  });

  const text = "Цена не по рынку: ОБ-12, собственник 93 555 12 34, 5/9 этаж";

  it("агент без права видит не больше трёх цифр номера", async () => {
    let shown = "";
    const status = await sendStaffNotice({ agentId, kind: "shabnam_price_watch", deliver: async (_chat, _rows, mask) => { shown = mask(text); return { message_id: 1 }; } });
    expect(status).toBe("sent");
    expect(shown).not.toContain("93 555 12 34");
    expect(shown).toContain("5/9 этаж");
    expect(shown.split("собственник")[1].replace(/\D/g, "").length).toBeLessThanOrEqual(3 + 2); // хвост номера + «5/9»
  });

  it("директор (оба права) видит номер", async () => {
    let shown = "";
    await sendStaffNotice({ agentId: directorId, kind: "shabnam_price_watch", deliver: async (_chat, _rows, mask) => { shown = mask(text); return { message_id: 2 }; } });
    expect(shown).toBe(text);
  });
});

describe("сторож: каждый deliver у sendStaffNotice зовёт маску", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(".ts")) files.push(full);
    }
  };
  walk(SRC);
  it("deliver: (chatId, rows, mask) => …mask(…)", () => {
    const bad: string[] = [];
    let seen = 0;
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes("sendStaffNotice(")) continue;
      for (const m of text.matchAll(/deliver:\s*(?:async\s*)?\(([^)]*)\)\s*=>/g)) {
        seen++;
        const params = m[1].split(",").map((p) => p.trim().split(":")[0]);
        const body = text.slice(m.index!, m.index! + 900);
        if (params.length < 3 || !body.includes(`${params[2]}(`)) bad.push(`${path.relative(SRC, file)}: ${m[0]}`);
      }
    }
    expect(seen).toBeGreaterThanOrEqual(5);
    expect(bad).toEqual([]);
  });
});
