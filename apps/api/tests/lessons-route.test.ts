import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { invalidateAgentAccess } from "../src/auth/middleware.js";
import { resetLessonCatalogCache } from "../src/lib/lessons/catalog.js";
import { lessonMediaUrl, verifyLessonMediaLink } from "../src/lib/lessons/links.js";

/** Вкладка «Уроки» (28.11.2026): права, Range, выход за каталог, прогресс без дублей, пустой каталог. */
const runId = Date.now();
const password = "testpass123";
const VIDEO = Buffer.from("0123456789".repeat(100));
let dir: string;
let outside: string;
let token = "";
let agentId = "";
let otherId = "";
const savedDir = process.env.LESSONS_DIR;
const createdAgentIds: string[] = [];

function writeCatalog(lessons: unknown[]) {
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ course: "crm", lessons }));
  resetLessonCatalogCache();
}

async function makeAgent(suffix: string) {
  const phone = `+9929${suffix}${String(runId).slice(-6)}`;
  const a = await prisma.agent.create({
    data: { fullName: `Урок ${suffix} ${runId}`, phone, passwordHash: await bcrypt.hash(password, 10), role: "AGENT", isActive: true },
  });
  createdAgentIds.push(a.id);
  const res = await request(app).post("/api/v1/auth/login").send({ phone, password });
  expect(res.status).toBe(200);
  return { id: a.id, token: res.body.accessToken as string };
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lessons-route-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "lessons-outside-"));
  fs.mkdirSync(path.join(dir, "ru"));
  fs.mkdirSync(path.join(dir, "covers"));
  fs.writeFileSync(path.join(dir, "ru", "urok-01-ru.mp4"), VIDEO);
  fs.writeFileSync(path.join(dir, "covers", "cover-01.jpg"), Buffer.from("jpg"));
  fs.writeFileSync(path.join(outside, "secret.mp4"), "secret");
  process.env.LESSONS_DIR = dir;
  const a = await makeAgent("71");
  token = a.token;
  agentId = a.id;
  otherId = (await makeAgent("72")).id;
});

afterAll(async () => {
  await prisma.agent.deleteMany({ where: { id: { in: createdAgentIds } } });
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.LESSONS_DIR;
  else process.env.LESSONS_DIR = savedDir;
  resetLessonCatalogCache();
});

const lesson1 = { number: 1, lang: "ru", title: "Вход в CRM", file: "ru/urok-01-ru.mp4", cover: "covers/cover-01.jpg", durationSec: 90, width: 720, height: 1280 };

describe("список уроков", () => {
  it("без входа — 401", async () => {
    expect((await request(app).get("/api/v1/lessons")).status).toBe(401);
    expect((await request(app).post("/api/v1/lessons/1/watched").send({ lang: "ru" })).status).toBe(401);
  });

  it("нет манифеста — пустой список и причина, не ошибка", async () => {
    fs.rmSync(path.join(dir, "manifest.json"), { force: true });
    resetLessonCatalogCache();
    const res = await request(app).get("/api/v1/lessons").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ lessons: [], reason: "not_loaded" });
  });

  it("есть каталог — поля, подписанные адреса, отметка просмотра", async () => {
    writeCatalog([lesson1]);
    const res = await request(app).get("/api/v1/lessons").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    const l = res.body.lessons[0];
    expect(l).toMatchObject({ number: 1, lang: "ru", title: "Вход в CRM", durationSec: 90, width: 720, height: 1280, watched: false });
    expect(l.videoUrl).toMatch(/^\/api\/v1\/lessons\/media\/video\/1\/ru\?a=/);
    expect(l.coverUrl).toMatch(/\/media\/cover\/1\/ru\?/);
    expect(JSON.stringify(res.body)).not.toContain(dir); // путь на диске не отдаём
  });
});

describe("отдача файла", () => {
  it("видео по подписи: 200, Range даёт 206, заголовки закрытого файла", async () => {
    writeCatalog([lesson1]);
    const url = lessonMediaUrl("video", 1, "ru", agentId)!;
    const full = await request(app).get(url);
    expect(full.status).toBe(200);
    expect(full.headers["content-type"]).toContain("video/mp4");
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["referrer-policy"]).toBe("no-referrer");
    const part = await request(app).get(url).set("Range", "bytes=10-19").buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(part.status).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 10-19/${VIDEO.length}`);
    expect((part.body as Buffer).toString()).toBe("0123456789");
    expect(part.headers["cache-control"]).toBe("private, max-age=3600");
    const bad = await request(app).get(url).set("Range", "bytes=999999-");
    expect(bad.status).toBe(416);
    expect(bad.headers["cache-control"]).toBe("no-store");
    const cover = await request(app).get(lessonMediaUrl("cover", 1, "ru", agentId)!);
    expect(cover.status).toBe(200);
    expect(cover.headers["content-type"]).toContain("image/jpeg");
  });

  it("чужая или поддельная подпись, другой номер, без подписи — 403", async () => {
    writeCatalog([lesson1]);
    const url = lessonMediaUrl("video", 1, "ru", agentId)!;
    expect((await request(app).get("/api/v1/lessons/media/video/1/ru")).status).toBe(403);
    expect((await request(app).get(url.replace("/1/ru", "/2/ru"))).status).toBe(403);
    expect((await request(app).get(url.replace("/video/", "/cover/"))).status).toBe(403);
    expect((await request(app).get(url.replace(/k=[^&]+/, "k=AAAAAAAAAAAAAAAAAAAAAA"))).status).toBe(403);
    // Подпись сотрудника A, подставленный сотрудник B — 403 (подпись привязана к `a`).
    expect((await request(app).get(url.replace(/a=[^&]+/, `a=${encodeURIComponent(otherId)}`))).status).toBe(403);
    // Живой срок, но подделанная подпись — отказ.
    const q = new URL(url, "http://x").searchParams;
    expect(verifyLessonMediaLink("video", 1, "ru", agentId, Number(q.get("e")), q.get("k")!)).toBe(true);
    expect(verifyLessonMediaLink("video", 1, "ru", agentId, Number(q.get("e")), "x".repeat(22))).toBe(false);
    // Не найден файл — без кэша.
    const missing = await request(app).get(lessonMediaUrl("video", 9, "ru", agentId)!);
    expect(missing.status).toBe(404);
    expect(missing.headers["cache-control"]).toBe("no-store");
  });

  it("отключённый сотрудник — ссылка гаснет", async () => {
    writeCatalog([lesson1]);
    const off = await makeAgent("73");
    const url = lessonMediaUrl("video", 1, "ru", off.id)!;
    expect((await request(app).get(url)).status).toBe(200);
    await prisma.agent.update({ where: { id: off.id }, data: { isActive: false } });
    invalidateAgentAccess(off.id);
    expect((await request(app).get(url)).status).toBe(403);
  });

  it("путь из манифеста за пределами каталога (.. и симлинк) — не отдаётся", async () => {
    let linked = true;
    try {
      fs.symlinkSync(path.join(outside, "secret.mp4"), path.join(dir, "ru", "evil.mp4"));
    } catch {
      linked = false; // на Windows без прав симлинк не создать — остаётся проверка «..»
    }
    writeCatalog([
      { ...lesson1, number: 2, title: "Вне", file: "../../secret.mp4", cover: null },
      ...(linked ? [{ ...lesson1, number: 3, title: "Симлинк", file: "ru/evil.mp4", cover: null }] : []),
      lesson1,
    ]);
    for (const n of linked ? [2, 3] : [2]) {
      const res = await request(app).get(lessonMediaUrl("video", n, "ru", agentId)!);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain("secret");
    }
  });
});

describe("прогресс просмотра", () => {
  it("отметка идемпотентна и своя у каждого сотрудника", async () => {
    writeCatalog([lesson1]);
    const post = () => request(app).post("/api/v1/lessons/1/watched").set("Authorization", `Bearer ${token}`).send({ lang: "ru" });
    expect((await post()).status).toBe(200);
    const first = await prisma.lessonProgress.findMany({ where: { agentId } });
    expect((await post()).status).toBe(200);
    const second = await prisma.lessonProgress.findMany({ where: { agentId } });
    expect(second).toHaveLength(1);
    expect(second[0]!.watchedAt.getTime()).toBe(first[0]!.watchedAt.getTime());
    const list = await request(app).get("/api/v1/lessons").set("Authorization", `Bearer ${token}`);
    expect(list.body.lessons[0].watched).toBe(true);
    expect(await prisma.lessonProgress.count({ where: { agentId: otherId } })).toBe(0);
  });

  it("неверный язык — 400, нет такого урока — 404", async () => {
    writeCatalog([lesson1]);
    const h = { Authorization: `Bearer ${token}` };
    expect((await request(app).post("/api/v1/lessons/1/watched").set(h).send({ lang: "en" })).status).toBe(400);
    expect((await request(app).post("/api/v1/lessons/abc/watched").set(h).send({ lang: "ru" })).status).toBe(400);
    expect((await request(app).post("/api/v1/lessons/77/watched").set(h).send({ lang: "ru" })).status).toBe(404);
    expect((await request(app).post("/api/v1/lessons/1/watched").set(h).send({ lang: "tj" })).status).toBe(404);
  });
});
