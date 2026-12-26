import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import ts from "typescript";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { appendFreeExtraPhones, findPhoneOwners, withClientPhones } from "../src/lib/clientPhones.js";
import { linkConversationClient } from "../src/lib/conversationClientLink.js";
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

  it("чат WhatsApp привязывают к одной карточке, пока его номер пишут другой: чат привязан, номер у одного", async () => {
    const [linked, other] = [await makeClient(), await makeClient()];
    const phone = freshPhone();
    const chat = await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: phone.slice(1), messages: [] } });
    let commit!: () => void;
    const gate = new Promise<void>((resolve) => { commit = resolve; });
    const writing = withClientPhones([phone], async (tx) => {
      await tx.client.update({ where: { id: other }, data: { extraPhones: [phone] } });
      await gate;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const linking = linkConversationClient(chat.id, { clientId: linked, confirmSamePerson: true }, directorId);
    expect(await waitBlocked(1)).toBeGreaterThanOrEqual(1);
    commit();
    await writing;
    expect(await linking).toMatchObject({ ok: true, clientId: linked });
    expect((await findPhoneOwners([phone])).map((o) => o.id)).toEqual([other]);
    await prisma.botConversation.delete({ where: { id: chat.id } });
    await prisma.auditLog.deleteMany({ where: { agentId: directorId } });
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

/** Запись номера вне двери — только здесь и только с причиной. */
const PHONE_OUTSIDE_DOOR: Record<string, string> = {
  "lib/clientMerge.ts": "номера переезжают от дубля к основной карточке: хозяин у них уже есть, вторым он не становится",
  "lib/clientPhones.ts": "addFreeExtraPhones: помощник, его зовут внутри withClientPhones",
  "lib/propertyOwnerRelink.ts": "applySellerPhoneFix: его зовёт правка объекта внутри withClientPhones",
};
/** Набор полей собран выше по файлу (`...data`): номера в нём нет или он уже под замком. */
const OPAQUE_OUTSIDE_DOOR: Record<string, string> = {
  "ai/assistant/tools/createClientTool.ts": "транзакцию открывает подтверждение действия (lib/assistantActions.ts), замок — lockClientPhones",
  "lib/cardSuggestions.ts": "запрос покупателя из разговора: бюджет, район, комнаты, заметки",
  "lib/changeClientAgent.ts": "смена ответственного: даты, статусы, счётчики",
  "lib/duplicateReview.ts": "снятие отметки о похожей карточке",
  "lib/manualDataCorrection.ts": "только имя и фамилия (CLIENT_LABELS)",
  "lib/sellerCardState.ts": "часы молчания и статус",
  "lib/telephony/autoLeadFromCall.ts": "возврат в работу",
  "messengers/conversation.ts": "бюджет, комнаты и тип из реплики",
  "routes/clients/intents.ts": "пожелания покупателя, схема без номеров",
  "routes/import.ts": "разовый перенос списка: повторы отсекает сама загрузка, замок на каждый номер держал бы всех",
  "services/leads/intake.ts": "способы связи без номеров; новая карточка ядра — под LOCK TABLE \"Client\"",
};
const PHONE_FIELDS = new Set(["phone", "whatsappPhone", "extraPhones"]);
const WRITES = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert"]);

/** Имена полей записи; то, что собрано не на месте (`...data`, `data: enrich`), — как "...". */
function fieldsOf(node: ts.Expression, out = new Set<string>()): Set<string> {
  if (ts.isObjectLiteralExpression(node)) {
    for (const p of node.properties) {
      if (ts.isSpreadAssignment(p)) fieldsOf(p.expression, out);
      else if (p.name) out.add(p.name.getText());
    }
  } else if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach((n) => fieldsOf(n, out));
  else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) fieldsOf(node.expression, out);
  else out.add("...");
  return out;
}

describe("сторож: номер в карточку пишут только через withClientPhones", () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const phoneOutside = new Set<string>();
  const opaqueOutside = new Set<string>();
  const lockOutside = new Set<string>();
  let inDoor = 0;
  beforeAll(() => {
    for (const file of fs.readdirSync(src, { recursive: true, encoding: "utf8" })) {
      const rel = file.replace(/\\/g, "/");
      if (!rel.endsWith(".ts") || rel.startsWith("generated/")) continue;
      const text = fs.readFileSync(path.join(src, file), "utf8");
      if (rel !== "lib/clientPhones.ts" && text.includes("lockClientPhones(")) lockOutside.add(rel);
      if (!/\bclient\s*\.\s*(create|update|upsert)/.test(text)) continue;
      const visit = (node: ts.Node, door: boolean): void => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          if (ts.isIdentifier(callee) && callee.text === "withClientPhones") door = true;
          if (ts.isPropertyAccessExpression(callee) && WRITES.has(callee.name.text) && ts.isPropertyAccessExpression(callee.expression) && callee.expression.name.text === "client") {
            const arg = node.arguments[0];
            const fields = new Set<string>();
            for (const p of arg && ts.isObjectLiteralExpression(arg) ? arg.properties : []) {
              if (ts.isPropertyAssignment(p) && ["data", "create", "update"].includes(p.name.getText())) fieldsOf(p.initializer, fields);
              else if (ts.isShorthandPropertyAssignment(p) && p.name.text === "data") fields.add("...");
            }
            const phone = [...fields].some((f) => PHONE_FIELDS.has(f));
            if (door && (phone || fields.has("..."))) inDoor += 1;
            else if (phone) phoneOutside.add(rel);
            else if (fields.has("...")) opaqueOutside.add(rel);
          }
        }
        ts.forEachChild(node, (child) => visit(child, door));
      };
      visit(ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true), false);
    }
  });

  it("поля номера пишет только дверь или место из списка с причиной", () => {
    expect(inDoor).toBeGreaterThanOrEqual(15);
    expect([...phoneOutside].sort(), "номер записан мимо withClientPhones (lib/clientPhones.ts)").toEqual(Object.keys(PHONE_OUTSIDE_DOOR).sort());
    expect([...opaqueOutside].sort(), "набор полей не виден: есть номер — в withClientPhones, нет — в список с причиной").toEqual(Object.keys(OPAQUE_OUTSIDE_DOOR).sort());
  });

  it("сам замок вне двери берёт только подтверждение помощника", () => {
    expect([...lockOutside]).toEqual(["ai/assistant/tools/createClientTool.ts"]);
  });

  it("номер не подмешивают в набор полей приёма заявки отдельной строкой", () => {
    const intake = fs.readFileSync(path.join(src, "services/leads/intake.ts"), "utf8");
    expect(intake).not.toMatch(/enrich\.(phone|whatsappPhone|extraPhones)\s*=/);
  });
});
