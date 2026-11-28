import path from "node:path";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { loadAgentAccess, requireAuth } from "../auth/middleware.js";
import { LESSON_LANGS, loadLessonCatalog, realPathInsideLessonsDir, type Lesson } from "../lib/lessons/catalog.js";
import { lessonMediaUrl, verifyLessonMediaLink } from "../lib/lessons/links.js";

/**
 * ВКЛАДКА «УРОКИ» (28.11.2026): список видеоуроков из каталога Шабнам (lib/lessons/catalog.ts), отдача видео и
 * обложек с Range и отметка «просмотрено». Видео и обложка идут по подписанной ссылке (lib/lessons/links.ts):
 * `<video>` не шлёт Authorization. Список и отметка — любой вошедший сотрудник; клиенты в CRM не входят.
 */
export const lessonsRouter = Router();

const mediaParams = z.object({
  kind: z.enum(["video", "cover"]),
  number: z.coerce.number().int().min(1).max(999),
  lang: z.enum(LESSON_LANGS),
});
const mediaQuery = z.object({
  a: z.string().min(1).max(64),
  e: z.coerce.number().int().positive(),
  k: z.string().min(16).max(64),
});

/** Подпись верна — нужна лимитеру (app.ts): он считает только запросы с неверной подписью. */
export function lessonMediaRequestValid(req: { params?: unknown; query?: unknown; path?: string }): boolean {
  const m = /^\/?(video|cover)\/(\d{1,3})\/(ru|tj)\/?$/.exec(req.path ?? "");
  const query = mediaQuery.safeParse(req.query);
  return !!m && query.success && verifyLessonMediaLink(m[1]!, Number(m[2]), m[3]!, query.data.a, query.data.e, query.data.k);
}

const COVER_MIME: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };

lessonsRouter.get("/media/:kind/:number/:lang", async (req, res) => {
  const params = mediaParams.safeParse(req.params);
  const query = mediaQuery.safeParse(req.query);
  const deny = () => res.status(403).json({ error: "Ссылка на урок устарела — обновите страницу" });
  if (!params.success || !query.success) return deny();
  const { kind, number, lang } = params.data;
  if (!verifyLessonMediaLink(kind, number, lang, query.data.a, query.data.e, query.data.k)) return deny();
  const access = await loadAgentAccess(query.data.a).catch(() => null);
  if (!access?.isActive) return deny();

  const catalog = await loadLessonCatalog();
  const lesson = catalog.status === "ok" ? catalog.lessons.find((l) => l.number === number && l.lang === lang) : undefined;
  const filePath = kind === "video" ? lesson?.filePath : lesson?.coverPath;
  if (!lesson || !filePath) return res.status(404).json({ error: "Файл не найден" });
  if (!(await realPathInsideLessonsDir(filePath))) return res.status(404).json({ error: "Файл не найден" });

  const ext = path.extname(filePath).toLowerCase();
  res.setHeader("Content-Type", kind === "video" ? "video/mp4" : COVER_MIME[ext] ?? "application/octet-stream");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.sendFile(path.basename(filePath), { root: path.dirname(filePath), cacheControl: false, dotfiles: "deny", acceptRanges: true }, (err) => {
    if (!err) return;
    // Обрыв соединения браузером посреди видео (перемотка) — не ошибка.
    if ((err as NodeJS.ErrnoException).code === "ECONNABORTED" || res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    res.status(err && (err as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500).json({ error: "Не удалось прочитать файл" });
  });
});

function present(l: Lesson, agentId: string, watched: Set<string>) {
  return {
    number: l.number,
    lang: l.lang,
    title: l.title,
    durationSec: l.durationSec,
    width: l.width,
    height: l.height,
    coverUrl: l.coverPath ? lessonMediaUrl("cover", l.number, l.lang, agentId) : null,
    videoUrl: lessonMediaUrl("video", l.number, l.lang, agentId),
    watched: watched.has(`${l.number}:${l.lang}`),
  };
}

lessonsRouter.get("/", requireAuth, async (req, res) => {
  const agentId = req.agent!.id;
  const catalog = await loadLessonCatalog();
  if (catalog.status !== "ok") {
    return res.json({ lessons: [], reason: catalog.status === "empty" ? "not_loaded" : "unavailable" });
  }
  const rows = await prisma.lessonProgress.findMany({ where: { agentId }, select: { number: true, lang: true }, take: 5000 });
  const watched = new Set(rows.map((r) => `${r.number}:${r.lang}`));
  res.json({ lessons: catalog.lessons.map((l) => present(l, agentId, watched)) });
});

const watchedParams = z.object({ number: z.coerce.number().int().min(1).max(999) });
const watchedBody = z.object({ lang: z.enum(LESSON_LANGS) });

lessonsRouter.post("/:number/watched", requireAuth, async (req, res) => {
  const params = watchedParams.safeParse(req.params);
  const body = watchedBody.safeParse(req.body);
  if (!params.success || !body.success) return res.status(400).json({ error: "Неверный номер урока или язык" });
  const catalog = await loadLessonCatalog();
  const exists = catalog.status === "ok" && catalog.lessons.some((l) => l.number === params.data.number && l.lang === body.data.lang);
  if (!exists) return res.status(404).json({ error: "Урок не найден" });
  const key = { agentId: req.agent!.id, number: params.data.number, lang: body.data.lang };
  // Идемпотентно: повтор не меняет первую дату просмотра.
  await prisma.lessonProgress.upsert({ where: { agentId_number_lang: key }, create: key, update: {} });
  res.json({ ok: true });
});
