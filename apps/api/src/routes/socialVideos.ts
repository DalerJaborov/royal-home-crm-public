import { Router, type NextFunction, type Request, type Response } from "express";
import {
  socialVideoAddDestinationsSchema,
  socialVideoAiCaptionSchema,
  socialVideoAiCoverSchema,
  SOCIAL_VIDEO_DEFAULT_COVER_PROVIDER,
  type SocialVideoAiProvidersResponse,
  socialVideoCreateFieldsSchema,
  socialVideoListQuerySchema,
  socialVideoPublishSchema,
  socialVideoMarkRemovedSchema,
  socialVideoRemoveSchema,
  socialVideoRetrySchema,
  socialVideoSafetyUpdateSchema,
  parseDestinationKey,
  type SocialVideoSafetyInfo,
  socialVideoUpdateSchema,
  SOCIAL_VIDEO_COVER_MIME_TYPES,
  SOCIAL_PHOTO_POST_MAX_IMAGES,
  type SocialVideoAiCaptionResponse,
} from "@royal-home/shared";
import { requireAuth, requirePermission } from "../auth/middleware.js";
import { requireElevation } from "../lib/stepUp.js";
import { requireMarketingRole } from "./marketing.js";
import { socialVideoUpload, socialVideoCoverUpload, socialPhotoPostUpload } from "../upload.js";
import { logAudit } from "../lib/audit.js";
import { loadChannelInfos, loadChannelLive } from "../lib/socialVideoChannels.js";
import { loadSafetySettings, resolveDestinationSets, resumeAccount, saveSafetySettings } from "../lib/socialVideoSafety.js";
import { generateSocialVideoCaptions, listCoverProviders, SocialVideoAiError } from "../lib/socialVideoAi.js";
import { getSocialVideoTrends } from "../lib/socialVideoTrends.js";
import {
  SocialVideoError,
  addSocialVideoDestinations,
  clearCover,
  copySocialVideo,
  createSocialVideoFromUpload,
  createSocialPhotoPostFromUpload,
  deleteSocialVideo,
  getSocialVideo,
  listSocialVideos,
  publishSocialVideo,
  retrySocialVideo,
  setAiCover,
  setUploadedCover,
  unscheduleSocialVideo,
  updateSocialVideo,
} from "../lib/socialVideoPosts.js";
import { markSocialVideoRemovedByHand, removeSocialVideoFromSocials } from "../lib/socialVideoRemoval.js";
import fs from "node:fs";
import { z } from "zod";
import {
  assembleSocialVideoUpload,
  assertOwnSocialVideoUpload,
  startSocialVideoUpload,
  writeSocialVideoPart,
} from "../lib/socialVideoUploadSessions.js";
import { ChunkedUploadError, chunkedUploadOwner } from "../lib/chunkedUploadSessions.js";
import { UPLOAD_PART_MAX_BYTES, UPLOAD_PART_MIN_BYTES } from "@royal-home/shared";
import { logUploadPart, partBodySource, sendUploadError } from "../lib/uploadHttp.js";
import { runUploadCompletion } from "../lib/uploadCompletion.js";

/**
 * СВОБОДНЫЕ РОЛИКИ В СОЦСЕТИ — API (12.10.2026). Промо-ролик без объекта: загрузить,
 * написать подпись (сам или с ИИ), выбрать обложку, выбрать каналы, опубликовать сразу
 * или по расписанию, увидеть по каждому каналу, что произошло, и повторить упавшее.
 *
 * ДОСТУП — тот же, что у кабинета маркетинга: MARKETING, DIRECTOR, ADMIN
 * (requireMarketingRole, общий помощник с routes/marketing.ts и routes/tiktok.ts, не вторая
 * копия проверки роли). Всё, что можно проверить заранее, проверяет сервер, а не только
 * экран: пригодность ролика каналу (shared/socialVideo.ts::evaluateVideoForChannel),
 * подключённость канала, суточная квота Instagram, время расписания.
 */
export const socialVideosRouter = Router();
socialVideosRouter.use(requireAuth, requireMarketingRole);

type AsyncHandler = (req: Request, res: Response) => Promise<void>;

/** Известные ошибки сервиса и ИИ — человеческим текстом; остальное уходит в общий обработчик. */
function guarded(fn: AsyncHandler) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof SocialVideoError) {
        res.status(err.status).json({ error: err.message, ...(err.extra ?? {}) });
        return;
      }
      if (sendUploadError(res, err, "свободный ролик")) return;
      if (err instanceof SocialVideoAiError) {
        res.status(502).json({ error: err.message });
        return;
      }
      next(err);
    }
  };
}

const idOf = (req: Request): string => String(req.params.id);

/**
 * ПОТОЛОК ЗАПРОСОВ К ИИ НА СОТРУДНИКА В ЧАС. Подпись стоит копейки, обложка около 0,24 доллара;
 * без предела неосторожный или чужой аккаунт маркетолога сливал бы бюджет провайдера
 * (защита «одна обложка на ролик» держит только повтор по одному ролику).
 */
const AI_HOUR_MS = 60 * 60_000;
const AI_LIMITS = { caption: 40, cover: 12 } as const;
const aiUsage = new Map<string, number[]>();

function aiLimited(agentId: string, kind: keyof typeof AI_LIMITS): boolean {
  const key = `${kind}:${agentId}`;
  const now = Date.now();
  const recent = (aiUsage.get(key) ?? []).filter((at) => now - at < AI_HOUR_MS);
  if (recent.length >= AI_LIMITS[kind]) {
    aiUsage.set(key, recent);
    return true;
  }
  recent.push(now);
  aiUsage.set(key, recent);
  return false;
}

// ── справочники каналов ─────────────────────────────────────────────────────

socialVideosRouter.get(
  "/channels",
  guarded(async (_req, res) => {
    const [channels, safety] = await Promise.all([loadChannelInfos(), loadSafetySettings()]);
    res.json({
      channels,
      sets: resolveDestinationSets(channels, safety.storedSets),
      safety: { capEnabled: safety.capEnabled, capPerAccount: safety.capPerAccount, setsAreCustom: safety.storedSets !== null } satisfies SocialVideoSafetyInfo,
    });
  })
);

/** Потолок в сутки и наборы адресов (Настройки → Каналы связи). */
socialVideosRouter.put(
  "/safety",
  requirePermission("settings.manage"),
  requireElevation,
  guarded(async (req, res) => {
    const parsed = socialVideoSafetyUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверный запрос" });
      return;
    }
    await saveSafetySettings(parsed.data);
    logAudit(req, "SOCIAL_VIDEO_SAFETY_UPDATE", "Settings", "singleton", {
      capEnabled: parsed.data.capEnabled ?? null,
      capPerAccount: parsed.data.capPerAccount ?? null,
      sets: parsed.data.sets === undefined ? "без изменений" : parsed.data.sets === null ? "по умолчанию" : parsed.data.sets.map((s) => s.name),
    });
    const [channels, safety] = await Promise.all([loadChannelInfos(), loadSafetySettings()]);
    res.json({
      channels,
      sets: resolveDestinationSets(channels, safety.storedSets),
      safety: { capEnabled: safety.capEnabled, capPerAccount: safety.capPerAccount, setsAreCustom: safety.storedSets !== null } satisfies SocialVideoSafetyInfo,
    });
  })
);

/** Снять автопаузу аккаунта вручную (ключ адреса: INSTAGRAM или INSTAGRAM:<id>). */
socialVideosRouter.post(
  "/accounts/:key/resume",
  requirePermission("settings.manage"),
  guarded(async (req, res) => {
    const key = String(req.params.key);
    if (!parseDestinationKey(key)) {
      res.status(400).json({ error: "Неверный адрес аккаунта" });
      return;
    }
    const resumed = await resumeAccount(key);
    logAudit(req, "SOCIAL_VIDEO_ACCOUNT_RESUME", "Settings", "singleton", { key, resumed });
    res.json({ resumed });
  })
);

socialVideosRouter.get(
  "/channels/live",
  guarded(async (req, res) => {
    res.json({ channels: await loadChannelLive({ refresh: req.query.refresh === "1" }) });
  })
);

// ── ИИ: подписи (без привязки к ролику — работает и до загрузки файла) ──────

socialVideosRouter.post(
  "/ai-caption",
  guarded(async (req, res) => {
    const parsed = socialVideoAiCaptionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверный запрос" });
      return;
    }
    if (aiLimited(req.agent!.id, "caption")) {
      res.status(429).json({ error: "Слишком много запросов к ИИ за час — подождите немного или напишите подпись сами" });
      return;
    }
    const variants = await generateSocialVideoCaptions(parsed.data);
    const body: SocialVideoAiCaptionResponse = { variants };
    res.json(body);
  })
);

// ── ИИ-обложки: кто доступен и что сейчас в тренде ──────────────────────────

socialVideosRouter.get(
  "/ai-providers",
  guarded(async (_req, res) => {
    const body: SocialVideoAiProvidersResponse = { providers: await listCoverProviders(), defaultProvider: SOCIAL_VIDEO_DEFAULT_COVER_PROVIDER };
    res.json(body);
  })
);

socialVideosRouter.get(
  "/trends",
  guarded(async (req, res) => {
    res.json(await getSocialVideoTrends({ refresh: req.query.refresh === "1" }));
  })
);

// ── список и карточка ───────────────────────────────────────────────────────

socialVideosRouter.get(
  "/",
  guarded(async (req, res) => {
    const parsed = socialVideoListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Неверные параметры списка" });
      return;
    }
    res.json(await listSocialVideos(parsed.data));
  })
);

socialVideosRouter.get(
  "/:id",
  guarded(async (req, res) => {
    res.json(await getSocialVideo(idOf(req)));
  })
);

// ── создание и правка ───────────────────────────────────────────────────────

socialVideosRouter.post("/", socialVideoUpload.single("video"), async (req, res, next) => {
  const tmpPath = req.file?.path;
  try {
    if (!req.file) {
      res.status(400).json({ error: "Приложите файл ролика (поле video)" });
      return;
    }
    const fields = socialVideoCreateFieldsSchema.safeParse(req.body);
    if (!fields.success) {
      res.status(400).json({ error: fields.error.issues[0]?.message ?? "Неверные поля формы" });
      return;
    }
    const item = await createSocialVideoFromUpload({
      tmpPath: req.file.path,
      originalName: req.file.originalname,
      title: fields.data.title,
      caption: fields.data.caption,
      brief: fields.data.brief ?? null,
      channels: fields.data.channels,
      destinations: fields.data.destinations,
      createdById: req.agent!.id,
    });
    logAudit(req, "SOCIAL_VIDEO_CREATED", "SocialVideoPost", item.id, { sizeBytes: item.sizeBytes, durationSec: item.durationSec });
    res.status(201).json(item);
  } catch (err) {
    if (err instanceof SocialVideoError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    next(err);
  } finally {
    // Сервис убирает временный файл сам; это страховка на ранние выходы выше (нет полей, нет файла).
    if (tmpPath) await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
  }
});

/**
 * ЗАГРУЗКА ЧАСТЯМИ (17.11.2026) — основной путь экрана: старт → части по 8 МБ → сборка.
 * Одним запросом файл крупнее ~80 МБ отбивал прокси перед сервером (413), см.
 * lib/socialVideoUploadSessions.ts. Одиночный POST "/" выше оставлен для старых вкладок.
 */
const uploadStartSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  sizeBytes: z.number().int().positive(),
  /** Необязательно: размер части, который удобен клиенту (медленный канал — меньше). */
  partSize: z.number().int().min(UPLOAD_PART_MIN_BYTES).max(UPLOAD_PART_MAX_BYTES).optional(),
});

socialVideosRouter.post(
  "/upload-sessions",
  guarded(async (req, res) => {
    const parsed = uploadStartSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Неверные данные файла" });
      return;
    }
    res.status(201).json(await startSocialVideoUpload({ agentId: req.agent!.id, ...parsed.data }));
  })
);

/** Часть пишется на диск потоком (lib/uploadHttp.ts::partBodySource), без копии в памяти. */
socialVideosRouter.put(
  "/upload-sessions/:sessionId/parts/:partNumber",
  guarded(async (req, res) => {
    const sessionId = String(req.params.sessionId);
    const partNumber = Number(req.params.partNumber);
    const startedAt = Date.now();
    try {
      const bytes = await writeSocialVideoPart({ sessionId, agentId: req.agent!.id, partNumber, body: partBodySource(req) });
      logUploadPart(req, { kind: "social", sessionId, partNumber, bytes, startedAt });
    } catch (err) {
      if (err instanceof ChunkedUploadError) logUploadPart(req, { kind: "social", sessionId, partNumber, startedAt, code: err.code });
      throw err;
    }
    res.json({ ok: true, partNumber });
  })
);

/**
 * Сборка (lib/uploadCompletion.ts): части убираются только после того, как пост заведён;
 * повтор «собрать» после обрыва отдаёт тот же пост, а не второй; `X-Upload-Async: 1` —
 * ответ 202 сразу (склейка, хеш, ffprobe и перепаковка 2 ГБ идут минутами), итог — GET
 * /api/v1/upload-sessions/:sessionId.
 */
socialVideosRouter.post("/upload-sessions/:sessionId/complete", async (req, res, next) => {
  try {
    const fields = socialVideoCreateFieldsSchema.safeParse(req.body ?? {});
    if (!fields.success) {
      res.status(400).json({ error: fields.error.issues[0]?.message ?? "Неверные поля формы" });
      return;
    }
    const sessionId = String(req.params.sessionId);
    const agentId = req.agent!.id;
    await assertOwnSocialVideoUpload(sessionId, agentId);
    await runUploadCompletion({
      req,
      res,
      sessionId,
      owner: chunkedUploadOwner(agentId),
      what: "свободный ролик",
      work: async (setPhase) => {
        let tmpPath: string | undefined;
        try {
          const assembled = await assembleSocialVideoUpload(sessionId, agentId);
          tmpPath = assembled.tmpPath;
          setPhase("processing");
          const item = await createSocialVideoFromUpload({
            tmpPath: assembled.tmpPath,
            originalName: assembled.originalName,
            title: fields.data.title,
            caption: fields.data.caption,
            brief: fields.data.brief ?? null,
            channels: fields.data.channels,
            destinations: fields.data.destinations,
            createdById: agentId,
            // id поста = id сессии: повтор приёма (выкат посреди обработки) не заводит второй пост.
            id: sessionId,
          });
          logAudit(req, "SOCIAL_VIDEO_CREATED", "SocialVideoPost", item.id, { sizeBytes: item.sizeBytes, durationSec: item.durationSec });
          return { status: 201, body: item };
        } catch (err) {
          // Файл не принят по содержимому (не ролик, дубль…) — повтор ничего не изменит, части убираем.
          if (err instanceof SocialVideoError) {
            return { status: err.status, body: { error: err.message, ...(err.extra ?? {}) }, finalize: err.status < 500 };
          }
          throw err;
        } finally {
          if (tmpPath) await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
        }
      },
    });
  } catch (err) {
    if (sendUploadError(res, err, "свободный ролик")) return;
    next(err);
  }
});

/** Фото-пост: те же поля формы, что у ролика, файлы — в поле photos (1–10). */
socialVideosRouter.post("/photos", socialPhotoPostUpload.array("photos", SOCIAL_PHOTO_POST_MAX_IMAGES), async (req, res, next) => {
  try {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) {
      res.status(400).json({ error: "Приложите хотя бы одно фото (поле photos)" });
      return;
    }
    const fields = socialVideoCreateFieldsSchema.safeParse(req.body);
    if (!fields.success) {
      res.status(400).json({ error: fields.error.issues[0]?.message ?? "Неверные поля формы" });
      return;
    }
    const item = await createSocialPhotoPostFromUpload({
      files: files.map((f) => ({ buffer: f.buffer, originalName: f.originalname })),
      title: fields.data.title,
      caption: fields.data.caption,
      brief: fields.data.brief ?? null,
      channels: fields.data.channels,
      destinations: fields.data.destinations,
      createdById: req.agent!.id,
    });
    logAudit(req, "SOCIAL_VIDEO_CREATED", "SocialVideoPost", item.id, { kind: "PHOTO", photos: files.length, sizeBytes: item.sizeBytes });
    res.status(201).json(item);
  } catch (err) {
    if (err instanceof SocialVideoError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    next(err);
  }
});

socialVideosRouter.patch(
  "/:id",
  guarded(async (req, res) => {
    const parsed = socialVideoUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверный запрос" });
      return;
    }
    res.json(await updateSocialVideo(idOf(req), parsed.data));
  })
);

// ── обложка ─────────────────────────────────────────────────────────────────

/** Пока ИИ рисует (до полутора минут), второе нажатие на ту же кнопку не должно списать деньги дважды. */
const aiCoverInFlight = new Set<string>();

socialVideosRouter.post("/:id/cover", socialVideoCoverUpload.single("cover"), async (req, res, next) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: "Приложите картинку (поле cover)" });
      return;
    }
    if (!(SOCIAL_VIDEO_COVER_MIME_TYPES as readonly string[]).includes(req.file.mimetype)) {
      res.status(422).json({ error: "Обложка — JPEG, PNG или WebP" });
      return;
    }
    const item = await setUploadedCover(idOf(req), req.file.buffer);
    logAudit(req, "SOCIAL_VIDEO_COVER_UPLOADED", "SocialVideoPost", item.id);
    res.json(item);
  } catch (err) {
    if (err instanceof SocialVideoError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    next(err);
  }
});

socialVideosRouter.post(
  "/:id/cover/ai",
  guarded(async (req, res) => {
    const parsed = socialVideoAiCoverSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверный запрос" });
      return;
    }
    const id = idOf(req);
    if (aiCoverInFlight.has(id)) {
      res.status(409).json({ error: "Обложка уже рисуется — подождите минуту" });
      return;
    }
    if (aiLimited(req.agent!.id, "cover")) {
      res.status(429).json({ error: "Слишком много обложек от ИИ за час — подождите или загрузите свою" });
      return;
    }
    aiCoverInFlight.add(id);
    try {
      const item = await setAiCover(id, parsed.data);
      logAudit(req, "SOCIAL_VIDEO_COVER_AI", "SocialVideoPost", item.id, {
        provider: item.coverMeta?.provider ?? null,
        usedFrame: item.coverMeta?.usedFrame ?? null,
        usedTrends: item.coverMeta?.usedTrends ?? null,
      });
      res.json(item);
    } finally {
      aiCoverInFlight.delete(id);
    }
  })
);

socialVideosRouter.delete(
  "/:id/cover",
  guarded(async (req, res) => {
    res.json(await clearCover(idOf(req)));
  })
);

// ── публикация ──────────────────────────────────────────────────────────────

socialVideosRouter.post(
  "/:id/publish",
  guarded(async (req, res) => {
    const parsed = socialVideoPublishSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверный запрос" });
      return;
    }
    const item = await publishSocialVideo(idOf(req), parsed.data);
    logAudit(req, "SOCIAL_VIDEO_PUBLISH", "SocialVideoPost", item.id, {
      mode: parsed.data.mode,
      scheduledAt: item.scheduledAt,
      channels: item.channels,
      destinations: item.destinations.map((d) => (d.accountId ? `${d.channel}:${d.accountId}` : d.channel)),
    });
    res.status(202).json(item);
  })
);

socialVideosRouter.post(
  "/:id/retry",
  guarded(async (req, res) => {
    const parsed = socialVideoRetrySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверный запрос" });
      return;
    }
    const item = await retrySocialVideo(idOf(req), parsed.data.channels, parsed.data.keys);
    logAudit(req, "SOCIAL_VIDEO_RETRY", "SocialVideoPost", item.id, { channels: parsed.data.channels ?? null, keys: parsed.data.keys ?? null });
    res.status(202).json(item);
  })
);

socialVideosRouter.post(
  "/:id/remove-from-socials",
  guarded(async (req, res) => {
    const parsed = socialVideoRemoveSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверный запрос" });
      return;
    }
    const { item, outcome } = await removeSocialVideoFromSocials(idOf(req), parsed.data.keys);
    logAudit(req, "SOCIAL_VIDEO_REMOVE", "SocialVideoPost", item.id, {
      removed: outcome.removed.map((r) => r.key),
      failed: outcome.failed.map((f) => f.key),
      manual: outcome.manual.map((m) => m.key),
    });
    res.json({ item, outcome });
  })
);

socialVideosRouter.post(
  "/:id/mark-removed",
  guarded(async (req, res) => {
    const parsed = socialVideoMarkRemovedSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверный запрос" });
      return;
    }
    const item = await markSocialVideoRemovedByHand(idOf(req), parsed.data.keys);
    logAudit(req, "SOCIAL_VIDEO_MARK_REMOVED", "SocialVideoPost", item.id, { keys: parsed.data.keys });
    res.json(item);
  })
);

socialVideosRouter.post(
  "/:id/add-destinations",
  guarded(async (req, res) => {
    const parsed = socialVideoAddDestinationsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверный запрос" });
      return;
    }
    const item = await addSocialVideoDestinations(idOf(req), parsed.data.destinations);
    logAudit(req, "SOCIAL_VIDEO_ADD_DESTINATIONS", "SocialVideoPost", item.id, {
      destinations: parsed.data.destinations.map((d) => (d.accountId ? `${d.channel}:${d.accountId}` : d.channel)),
    });
    res.status(202).json(item);
  })
);

socialVideosRouter.post(
  "/:id/copy",
  guarded(async (req, res) => {
    const item = await copySocialVideo(idOf(req), req.agent!.id);
    logAudit(req, "SOCIAL_VIDEO_COPIED", "SocialVideoPost", item.id, { from: idOf(req) });
    res.status(201).json(item);
  })
);

socialVideosRouter.post(
  "/:id/unschedule",
  guarded(async (req, res) => {
    res.json(await unscheduleSocialVideo(idOf(req)));
  })
);

socialVideosRouter.delete(
  "/:id",
  guarded(async (req, res) => {
    await deleteSocialVideo(idOf(req));
    logAudit(req, "SOCIAL_VIDEO_DELETED", "SocialVideoPost", idOf(req));
    res.status(204).end();
  })
);
