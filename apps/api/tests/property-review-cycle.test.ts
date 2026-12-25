import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { waitFor, waitForSettled } from "./helpers/waitFor.js";
import bcrypt from "bcrypt";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { DEFAULT_EVENT_POINTS } from "../src/lib/scoreJournal.js";
import { revertToReviewAfterVideoUpload } from "../src/lib/propertyPipeline.js";

/**
 * Цикл проверки материалов объекта (спецификация, Этап 6): «Одобрить фото» /
 * «Запросить новые» — кнопки вместо выпадающего списка статусов. Раздельно по
 * фото и видео; когда одобрены оба — объект уходит в монтаж (EDITING).
 */

const runId = Date.now();
const password = "testpass123";

// Минимальный валидный PNG 1×1 — sharp должен суметь его обработать без
// настоящего файла-фикстуры.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

let districtId: string;
let marketingId: string;
let marketingToken: string;
let agentId: string;
const propertyIds: string[] = [];

async function login(phone: string) {
  const res = await request(app).post("/api/v1/auth/login").send({ phone, password });
  expect(res.status).toBe(200);
  return res.body.accessToken as string;
}

async function makeProperty(withPhoto: boolean, withVideo: boolean) {
  const p = await prisma.property.create({
    data: {
      title: `Объект проверки ${runId}-${propertyIds.length}`,
      type: "APARTMENT",
      areaSqm: 50,
      price: 40000,
      currency: "TJS",
      districtId,
      address: "Тестовая, 1",
      condition: "GOOD",
      status: "PENDING_REVIEW",
      intakeAgentId: agentId,
      createdById: agentId,
    },
  });
  propertyIds.push(p.id);
  /**
   * «Видео есть» на проверке — это СЫРЫЕ РОЛИКИ агента, а не ссылка на Reels
   * (владелец 17.08.2026): ссылку вставляет монтажёр уже после одобрения. Раньше
   * здесь заполнялся instagramUrl, и тесты закрепляли вывернутый порядок этапов.
   */
  if (withVideo) {
    await prisma.propertyVideo.create({
      data: {
        propertyId: p.id,
        storageKey: `test/${p.id}.mp4`,
        filename: "obzor.mp4",
        sizeBytes: 1024,
        uploadedById: agentId,
      },
    });
  }
  if (withPhoto) {
    // Владелец 05.08.2026: минимум 6 фото обязателен, чтобы объект прошёл проверку.
    await prisma.propertyPhoto.createMany({
      data: Array.from({ length: 6 }, (_, i) => ({
        propertyId: p.id,
        url: `/uploads/x${i}.webp`,
        thumbUrl: `/uploads/thumbs/x${i}.webp`,
        order: i,
      })),
    });
  }
  return p;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(password, 10);
  districtId = (await prisma.district.create({ data: { name: `Тест-район-проверка-${runId}` } })).id;
  // Снова MARKETING: properties.moderate вернули маркетингу 04.09.2026 вместе
  // с удалением автомонтажа — см. packages/shared/permissions.ts.
  marketingId = (
    await prisma.agent.create({
      data: { fullName: "Модератор проверки", phone: `+992950${String(runId).slice(-6)}`, role: "MARKETING", passwordHash },
    })
  ).id;
  agentId = (
    await prisma.agent.create({
      data: { fullName: "Агент проверки", phone: `+992951${String(runId).slice(-6)}`, role: "AGENT", passwordHash },
    })
  ).id;
  marketingToken = await login(`+992950${String(runId).slice(-6)}`);
});

afterAll(async () => {
  await prisma.royalScoreEvent.deleteMany({ where: { agentId } });
  await prisma.propertyVideo.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.propertyPhoto.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.agent.deleteMany({ where: { id: { in: [marketingId, agentId] } } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.$disconnect();
});

/** Строки журнала по возврату на доработку: с 16.11.2026 их нет вовсе — штраф
 *  property_reworked и его возврат property_rework_fixed сняты владельцем. */
async function reworkEvents(propertyId: string): Promise<number> {
  return waitForSettled(() => prisma.royalScoreEvent.count({ where: { agentId, sourceId: { startsWith: `reject-${propertyId}-` } } }));
}

async function waitForEvent(sourceId: string, kind?: string): Promise<{ delta: number; kind: string } | null> {
  for (let i = 0; i < 50; i++) {
    const found = await prisma.royalScoreEvent.findFirst({ where: { agentId, sourceId, ...(kind ? { kind } : {}) } });
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

describe("Одобрение фото и видео", () => {
  it("снятие во время обработки фото сохраняется", async () => {
    const p = await makeProperty(false, false);
    const where = { id: p.id };
    await prisma.property.update({ where, data: { offSite: true, status: "AWAITING_PHOTOS" } });
    const images = await import("../src/lib/heicInput.js");
    const convert = images.sharpFromUpload;
    const hook = vi.spyOn(images, "sharpFromUpload").mockImplementationOnce(async buffer => {
      await prisma.property.update({ where, data: { status: "WITHDRAWN" } });
      return convert(buffer);
    });
    try {
      const res = await request(app).post(`/api/v1/properties/${p.id}/photos`)
        .set("Authorization", `Bearer ${marketingToken}`).attach("photos", TINY_PNG, "new.png");
      expect(res.status).toBe(201);
      expect((await prisma.property.findUniqueOrThrow({ where })).status).toBe("WITHDRAWN");
    } finally {
      hook.mockRestore();
    }
  });

  it("докачка видео не возвращает проданный объект", async () => {
    const p = await makeProperty(false, true);
    const where = { id: p.id };
    const waiting = await prisma.property.update({ where, data: { status: "AWAITING_VIDEO" } });
    await prisma.property.update({ where, data: { status: "SOLD" } });
    await revertToReviewAfterVideoUpload(waiting);
    expect((await prisma.property.findUniqueOrThrow({ where })).status).toBe("SOLD");
  });

  it("удаление фото при возврате видео снимает одобрение", async () => {
    const p = await makeProperty(false, false);
    const photo = await prisma.propertyPhoto.create({
      data: { propertyId: p.id, url: `/uploads/test-${p.id}.webp`, thumbUrl: `/uploads/thumbs/test-${p.id}.webp` },
    });
    const url = `/api/v1/properties/${p.id}`;
    const auth = `Bearer ${marketingToken}`;
    await request(app).post(url + "/review/approve").set("Authorization", auth).send({ material: "photos" }).expect(200);
    await request(app).post(url + "/review/reject").set("Authorization", auth).send({ material: "video", reason: "Переснять" }).expect(200);
    await request(app).delete(url + "/photos/" + photo.id).set("Authorization", auth).expect(204);
    const waiting = await prisma.property.findUniqueOrThrow({ where: { id: p.id } });
    expect(waiting.photosApprovedAt).toBeNull();
    await prisma.propertyVideo.create({
      data: { propertyId: p.id, uploadedById: agentId, storageKey: `test/${p.id}.mp4`, filename: "new.mp4", sizeBytes: 100 },
    });
    await revertToReviewAfterVideoUpload(waiting);
    await request(app).post(url + "/review/approve").set("Authorization", auth).send({ material: "video" }).expect(200);
    expect((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("PENDING_REVIEW");
  });

  it("старая отметка без фото не открывает монтаж", async () => {
    const { approveReviewAll } = await import("../src/lib/propertyReview.js");
    const p = await makeProperty(false, true);
    await prisma.property.update({ where: { id: p.id }, data: { photosApprovedAt: new Date() } });
    expect(await approveReviewAll(p.id, { agentId: null, source: "auto" })).toMatchObject({ ok: false, code: "no_material" });
    const res = await request(app).post(`/api/v1/properties/${p.id}/review/approve`)
      .set("Authorization", `Bearer ${marketingToken}`).send({ material: "video" });
    expect(res.body.status).toBe("PENDING_REVIEW");
  });

  it("нельзя одобрить фото, если их нет ни одной", async () => {
    const p = await makeProperty(false, true);
    const res = await request(app)
      .post(`/api/v1/properties/${p.id}/review/approve`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "photos" });
    expect(res.status).toBe(409);
  });

  it("одобрение с первого раза начисляет photos_approved_first_try; объект остаётся на проверке, пока не одобрено видео", async () => {
    const p = await makeProperty(true, true);
    const res = await request(app)
      .post(`/api/v1/properties/${p.id}/review/approve`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "photos" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("PENDING_REVIEW");
    expect(res.body.photosApprovedAt).not.toBeNull();

    const event = await waitForEvent(`${p.id}-photos-approved`);
    expect(event?.kind).toBe("photos_approved_first_try");
    expect(event?.delta).toBe(DEFAULT_EVENT_POINTS.photos_approved_first_try);
  });

  it("одобрение обоих материалов переводит объект в EDITING", async () => {
    const p = await makeProperty(true, true);
    await request(app)
      .post(`/api/v1/properties/${p.id}/review/approve`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "photos" });
    const res = await request(app)
      .post(`/api/v1/properties/${p.id}/review/approve`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "video" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("EDITING");
  });

  it("возврат фото на доработку — статус AWAITING_PHOTOS, баллов не списано", async () => {
    const p = await makeProperty(true, true);
    const res = await request(app)
      .post(`/api/v1/properties/${p.id}/review/reject`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "photos", reason: "Тёмные, переснять при дневном свете" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("AWAITING_PHOTOS");
    expect(res.body.reviewRejectionReason).toContain("переснять");

    expect(await reworkEvents(p.id)).toBe(0);
  });

  it("повторная загрузка фото возвращает объект на проверку (без баллов за исправление)", async () => {
    const p = await makeProperty(true, true);
    await request(app)
      .post(`/api/v1/properties/${p.id}/review/reject`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "photos", reason: "Переснять" });

    const uploadRes = await request(app)
      .post(`/api/v1/properties/${p.id}/photos`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .attach("photos", TINY_PNG, "new.png");
    expect(uploadRes.status).toBe(201);

    const after = await prisma.property.findUnique({ where: { id: p.id } });
    expect(after?.status).toBe("PENDING_REVIEW");
    expect(after?.reviewRejectionReason).toBeNull();

    expect(await reworkEvents(p.id)).toBe(0);
  });

  /**
   * Ждут на этом этапе НОВЫЕ РОЛИКИ агента, а не ссылку (владелец 17.08.2026).
   * Пока возврат был привязан к вставке ссылки, агент мог переснять и залить видео,
   * а объект навсегда оставался «Ждём видео»: ссылку делает монтажёр, и позже.
   */
  it("загрузка нового видео возвращает объект на проверку из AWAITING_VIDEO", async () => {
    const p = await makeProperty(true, false);
    await request(app)
      .post(`/api/v1/properties/${p.id}/review/reject`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "video", reason: "Плохой звук" });

    await prisma.propertyVideo.create({
      data: {
        propertyId: p.id,
        storageKey: `test/${p.id}-fixed.mp4`,
        filename: "obzor-2.mp4",
        sizeBytes: 2048,
        uploadedById: agentId,
      },
    });
    await revertToReviewAfterVideoUpload(await prisma.property.findUniqueOrThrow({ where: { id: p.id } }));

    const after = await prisma.property.findUnique({ where: { id: p.id } });
    expect(after?.status).toBe("PENDING_REVIEW");
    expect(after?.reviewRejectionReason).toBeNull();

    expect(await reworkEvents(p.id)).toBe(0);
  });

  it("одобрение после возврата на доработку НЕ начисляет «с первого раза»", async () => {
    const p = await makeProperty(true, true);
    await request(app)
      .post(`/api/v1/properties/${p.id}/review/reject`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "video", reason: "Плохой звук" });
    // Агент переснял: объект возвращается на проверку сам, ролики уже лежат
    // (makeProperty(true, true) — «видео есть» это загруженные ролики, не ссылка).
    await revertToReviewAfterVideoUpload(await prisma.property.findUniqueOrThrow({ where: { id: p.id } }));

    await request(app)
      .post(`/api/v1/properties/${p.id}/review/approve`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "video" });

    const firstTryEvent = await waitFor(
      () => prisma.royalScoreEvent.findFirst({
      where: { agentId, sourceId: `${p.id}-video-approved`, kind: "video_approved_first_try" },
    }),
      { label: "балл Royal Score" }
    ).catch(() => null);
    expect(firstTryEvent).toBeNull();
  });

  it("на объекте не на проверке одобрить/отклонить нельзя", async () => {
    const p = await makeProperty(true, true);
    await prisma.property.update({ where: { id: p.id }, data: { status: "AVAILABLE" } });
    const res = await request(app)
      .post(`/api/v1/properties/${p.id}/review/approve`)
      .set("Authorization", `Bearer ${marketingToken}`)
      .send({ material: "photos" });
    expect(res.status).toBe(409);
  });
});
