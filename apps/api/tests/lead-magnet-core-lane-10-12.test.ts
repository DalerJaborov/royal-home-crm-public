import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ВОРОНКА «ЧЕК-ЛИСТ» ПРИ АККАУНТЕ НА ЯДРЕ (10.12.2026).
 *
 * Проверка прода 10.12: основной аккаунт Instagram с 15.10 ведёт ядро, а воронка
 * жила только в старом пути — под роликом «Чеклист дастур» люди получали
 * обычное «Здравствуйте!» без файла, молча. Здесь закреплено:
 *  1) комментарий под роликом кампании уходит в воронку ДО выбора пути
 *     (ядро его не видит), остальные — ядру, без лишних обращений;
 *  2) в личке ядра шагом воронки считается только кнопка воронки или человек,
 *     приглашённый за последние две недели — обычный вопрос не перехватывается;
 *  3) ход, забранный воронкой, — намеренная тишина ядра (не тревога «бот молчит»).
 */

const funnel = vi.hoisted(() => ({
  mayClaim: vi.fn(async (_mediaId: string) => false),
  comment: vi.fn(async (): Promise<unknown> => null),
}));
const core = vi.hoisted(() => ({
  lane: vi.fn(async (_id: string): Promise<"legacy" | "managed" | "moved"> => "managed"),
  draft: vi.fn(async () => ({ status: "skip", reason: "no_reply_needed", principal: null })),
}));
const graph = vi.hoisted(() => ({ reply: vi.fn(async () => "reply-comment-1") }));

vi.mock("../src/lib/leadMagnet.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/leadMagnet.js")>()),
  funnelMayClaimComment: funnel.mayClaim,
  tryLeadMagnetComment: funnel.comment,
}));
vi.mock("../src/lib/customerPublicAgentTurn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/customerPublicAgentTurn.js")>()),
  publicAgentCommentLane: core.lane,
  prepareCustomerPublicAgentDraft: core.draft,
  finishPublicAgentDecision: vi.fn(async () => true),
}));
vi.mock("../src/messengers/commentGraphActions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/messengers/commentGraphActions.js")>()),
  postCommentReply: graph.reply,
}));

const { prisma } = await import("../src/db.js");
const { handleComment } = await import("../src/messengers/comments.js");
const { leadMagnetOwnsCoreMessage, LEAD_MAGNET_HANDLED, LEAD_MAGNET_CORE_WINDOW_MS } = await import("../src/lib/leadMagnetCoreDm.js");
const { customerTurnSilenceIsIntended } = await import("../src/lib/customerIntendedSilence.js");
type QueuedComment = Parameters<typeof handleComment>[0];

const runId = `lmcore-${Date.now().toString(36)}`;
const MEDIA_ID = `media-${runId}`;

async function queueComment(suffix: string): Promise<QueuedComment> {
  await prisma.instagramComment.deleteMany({ where: { commentId: `c-${runId}-${suffix}` } });
  return (await prisma.instagramComment.create({
    data: { commentId: `c-${runId}-${suffix}`, accountExternalId: `acc-${runId}`, mediaId: MEDIA_ID,
      authorId: `author-${runId}-${suffix}`, authorName: "sardor", text: "Санчиш", replyDueAt: new Date() },
  })) as QueuedComment;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "synthetic" } }), { status: 400 })));
  funnel.mayClaim.mockClear(); funnel.comment.mockClear(); core.lane.mockClear(); core.draft.mockClear(); graph.reply.mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); });
afterAll(async () => {
  await prisma.instagramComment.deleteMany({ where: { commentId: { startsWith: `c-${runId}` } } });
  await prisma.leadMagnetDelivery.deleteMany({ where: { igUserId: { startsWith: `peer-${runId}` } } });
  await prisma.leadMagnetCampaign.deleteMany({ where: { name: { startsWith: runId } } });
});

describe("комментарий под роликом воронки на аккаунте ядра", () => {
  it("уходит в воронку, а не ядру: приглашение и публичный ответ", async () => {
    funnel.mayClaim.mockResolvedValueOnce(true);
    funnel.comment.mockResolvedValueOnce({ campaignId: "c", campaignName: "Чеклист", publicReply: "Отправили в директ",
      dmSent: true, dmText: "Нажмите кнопку", note: "lead_magnet" });
    const row = await queueComment("funnel");
    expect(await handleComment(row)).toBe("replied");
    expect(funnel.comment).toHaveBeenCalledTimes(1);
    expect(core.lane).not.toHaveBeenCalled();
    expect(core.draft).not.toHaveBeenCalled();
    const saved = await prisma.instagramComment.findUniqueOrThrow({ where: { id: row.id } });
    expect(saved).toMatchObject({ status: "REPLIED", note: "lead_magnet", replyText: "Отправили в директ", dmText: "Нажмите кнопку" });
  });

  it("публикация без кампании — сразу ядру, без обращения к Meta и к воронке", async () => {
    const row = await queueComment("plain");
    await handleComment(row);
    expect(funnel.comment).not.toHaveBeenCalled();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(core.lane).toHaveBeenCalledTimes(1);
  });

  it("воронка не взяла (ответ в ветке, грубость) — ход остаётся ядру", async () => {
    funnel.mayClaim.mockResolvedValueOnce(true);
    const row = await queueComment("declined");
    await handleComment(row);
    expect(funnel.comment).toHaveBeenCalledTimes(1);
    expect(core.lane).toHaveBeenCalledTimes(1);
  });
});

describe("личка ядра: что считается шагом воронки", () => {
  it("кнопка воронки — всегда", async () => {
    expect(await leadMagnetOwnsCoreMessage(`peer-${runId}-btn`, "lm:camp-1:want")).toBe(true);
  });

  it("обычное сообщение без приглашения — нет", async () => {
    expect(await leadMagnetOwnsCoreMessage(`peer-${runId}-none`, undefined)).toBe(false);
  });

  it("свежее приглашение — да, приглашение старше двух недель — нет", async () => {
    const campaign = await prisma.leadMagnetCampaign.create({ data: { name: `${runId} чек-лист`, inviteText: "i",
      followText: "f", notFollowingText: "n", deliveredText: "d" } });
    const now = new Date();
    await prisma.leadMagnetDelivery.create({ data: { campaignId: campaign.id, igUserId: `peer-${runId}-fresh`,
      invitedAt: new Date(now.getTime() - 60_000) } });
    await prisma.leadMagnetDelivery.create({ data: { campaignId: campaign.id, igUserId: `peer-${runId}-old`,
      invitedAt: new Date(now.getTime() - LEAD_MAGNET_CORE_WINDOW_MS - 60_000) } });
    expect(await leadMagnetOwnsCoreMessage(`peer-${runId}-fresh`, undefined, now)).toBe(true);
    expect(await leadMagnetOwnsCoreMessage(`peer-${runId}-old`, undefined, now)).toBe(false);
  });

  it("ход, забранный воронкой, — намеренная тишина ядра", () => {
    expect(customerTurnSilenceIsIntended(LEAD_MAGNET_HANDLED)).toBe(true);
  });
});
