import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { appendFreeExtraPhones, findPhoneOwners } from "../src/lib/clientPhones.js";
import { createLeadFromChannel } from "../src/services/leads/intake.js";
import { holdRows, waitBlocked } from "./helpers/heldRows.js";

/**
 * ОДИН НОМЕР НЕ ЗАПИСЫВАЕТСЯ ДВУМ КЛИЕНТАМ ОДНОВРЕМЕННО (26.12.2026). «Номер свободен» проверялось до транзакции, а
 * замки строк у разных карточек разные: оба запроса проходили, и звонок с этого номера агенту уже не переводился.
 */
const RUN = `${Date.now()}`.slice(-5);
let directorId = "";
let token = "";
const clientIds: string[] = [];
let next = 0;
const freshPhone = () => `+99290${String(next++).padStart(2, "0")}${RUN}`;

async function makeClient() {
  const c = await prisma.client.create({ data: { fullName: `Замок номера ${RUN}-${clientIds.length}`, phone: freshPhone(), source: "PHONE_CALL", kind: "BUYER", assignedAgentId: directorId, acceptedAt: new Date() } });
  clientIds.push(c.id);
  return c.id;
}
const patch = (id: string, body: object) => request(app).patch(`/api/v1/clients/${id}`).set("Authorization", `Bearer ${token}`).send(body).then((r) => r);

beforeAll(async () => {
  directorId = (await prisma.agent.create({ data: { fullName: `Директор номера ${RUN}`, phone: `+9929199${RUN}`, role: "DIRECTOR", passwordHash: "x" } })).id;
  token = signAccessToken({ sub: directorId, role: "DIRECTOR" });
});
afterAll(async () => {
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: directorId } });
});

describe("одновременная запись одного номера", () => {
  it("две правки разных карточек: одна сохраняется, вторая получает 409", async () => {
    const [a, b] = [await makeClient(), await makeClient()];
    const extra = freshPhone();
    const held = await holdRows("Client", [a, b]);
    // Записан по-разному: сравнение по последним девяти цифрам.
    const pending = [patch(a, { extraPhones: [extra] }), patch(b, { extraPhones: [extra.replace("+992", "")] })];
    expect(await waitBlocked(2)).toBeGreaterThanOrEqual(2);
    await held.release();
    expect((await Promise.all(pending)).map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await findPhoneOwners([extra])).toHaveLength(1);
  });

  it("создание карточки и правка другой с тем же номером: хозяин один", async () => {
    const a = await makeClient();
    const extra = freshPhone();
    const held = await holdRows("Client", [a]);
    const edited = patch(a, { extraPhones: [extra] });
    await waitBlocked(1);
    const created = request(app).post("/api/v1/clients").set("Authorization", `Bearer ${token}`)
      .send({ fullName: `Новая ${RUN}`, phone: freshPhone(), extraPhones: [extra], source: "WALK_IN", kind: "BUYER", assignedAgentId: directorId }).then((r) => r);
    await waitBlocked(2);
    await held.release();
    const [first, second] = await Promise.all([edited, created]);
    if (second.body?.id) clientIds.push(second.body.id);
    expect([first.status, second.status]).toEqual([200, 409]);
    expect(await findPhoneOwners([extra])).toHaveLength(1);
  });

  it("автоматика: один номер дописывается двум карточкам сразу — достаётся одной, второй молча нет", async () => {
    const [a, b] = [await makeClient(), await makeClient()];
    const extra = freshPhone();
    const added = await Promise.all([appendFreeExtraPhones(a, [extra]), appendFreeExtraPhones(b, [extra])]);
    expect(added.flat()).toEqual([extra]);
    expect(await findPhoneOwners([extra])).toHaveLength(1);
  });

  it("заявка из канала с номером, который сейчас пишут другой карточке: заявка не теряется, номер — у одного", async () => {
    const a = await makeClient();
    const extra = freshPhone();
    const held = await holdRows("Client", [a]);
    const edited = patch(a, { extraPhones: [extra] });
    await waitBlocked(1);
    const lead = createLeadFromChannel({ fullName: `Заявка ${RUN}`, phone: freshPhone(), extraPhones: [extra], source: "WEBSITE", kind: "OTHER" });
    await waitBlocked(2);
    await held.release();
    const [saved, result] = await Promise.all([edited, lead]);
    clientIds.push(result.clientId);
    expect([saved.status, result.created]).toEqual([200, true]);
    expect((await findPhoneOwners([extra])).map((o) => o.id)).toEqual([a]);
  });
});

describe("сторож: номер в карточку пишут только под замком", () => {
  it("каждый файл, который пишет extraPhones, берёт замок номера или зовёт дверь", () => {
    const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
    // Слияние переносит номера от дубля к основной карточке: хозяин у номера уже есть, вторым он не становится.
    // Учебная карточка живым номером не владеет: там поле только очищается.
    const allowed = new Set(["lib/clientMerge.ts", "lib/trainee/trainingScope.ts"]);
    const offenders: string[] = [];
    let writers = 0;
    for (const file of fs.readdirSync(src, { recursive: true, encoding: "utf8" })) {
      const rel = file.replace(/\\/g, "/");
      if (!rel.endsWith(".ts") || rel.startsWith("generated/")) continue;
      const text = fs.readFileSync(path.join(src, file), "utf8");
      if (!/data: ?\{[^}]*extraPhones: ?(\{|\[)|extraPhones: extraOwnerPhones/.test(text)) continue;
      writers += 1;
      if (!allowed.has(rel) && !text.includes("lockClientPhones(")) offenders.push(rel);
    }
    expect(writers).toBeGreaterThanOrEqual(5);
    expect(offenders, "запись номера мимо lib/clientPhones.ts (lockClientPhones / appendFreeExtraPhones)").toEqual([]);
  });
});
