import { beforeEach, describe, expect, it, vi } from "vitest";

/** Комментарий на «управляемой» ветке ядра (lane managed): номер тоже становится заявкой (17.11.2026). Без базы. */
const mocks = vi.hoisted(() => ({
  lane: vi.fn(), prepare: vi.fn(), finish: vi.fn(), createLead: vi.fn(), findOwners: vi.fn(), log: vi.fn(), claim: vi.fn(), leadOn: vi.fn(),
}));
// Рубильник «Номер под постом: завести заявку агенту» (ревью #283, 20.11): сценарии — при ВКЛ, ВЫКЛ — отдельный тест.
vi.mock("../src/lib/botAnswersItself.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/botAnswersItself.js")>()), loadCommentPhoneLead: mocks.leadOn,
}));
vi.mock("../src/db.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/db.js")>()), prisma: { $executeRaw: mocks.claim,
    processedMessage: { deleteMany: async () => ({ count: 0 }) }, $disconnect: async () => undefined },
}));
vi.mock("../src/lib/customerPublicAgentTurn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/customerPublicAgentTurn.js")>()),
  publicAgentCommentLane: mocks.lane, prepareCustomerPublicAgentDraft: mocks.prepare, finishPublicAgentDecision: mocks.finish,
}));
vi.mock("../src/services/leads/intake.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/leads/intake.js")>()), createLeadFromChannel: mocks.createLead,
}));
vi.mock("../src/lib/clientPhones.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/clientPhones.js")>()), findPhoneOwners: mocks.findOwners,
}));
vi.mock("../src/lib/workingHours.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/workingHours.js")>()), isWithinWorkingHours: async () => true,
}));
// Финал «ответ ушёл без подтверждения» (09.12.2026) ходит в $executeRaw — здесь это подмена отметки заявки.
vi.mock("../src/lib/publicCommentStuck.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/publicCommentStuck.js")>()), finishUnconfirmedPublicReply: async () => false,
}));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()), logSystemError: mocks.log,
}));

import { handleComment, type QueuedComment } from "../src/messengers/comments.js";

const row = (text: string) =>
  ({ id: "r1", channel: "INSTAGRAM", commentId: "c1", authorId: "a1", authorName: "t", text, mediaId: "m", status: "WORKING" }) as unknown as QueuedComment;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lane.mockResolvedValue("managed");
  mocks.prepare.mockResolvedValue({ status: "skip", reason: "no_reply_needed", principal: {} });
  mocks.finish.mockResolvedValue(true);
  mocks.findOwners.mockResolvedValue([]);
  mocks.createLead.mockResolvedValue({ clientId: "c", created: true });
  mocks.claim.mockResolvedValue(1);
  mocks.leadOn.mockResolvedValue(true);
});

describe("handleComment, lane managed", () => {
  it("номер в комментарии — заявка с пометкой «комментарий ведёт ядро»; повтор разбора того же комментария дубля не даёт", async () => {
    expect(await handleComment(row("Нарх чанд? 900000001"))).toBe("skipped");
    expect(mocks.createLead).toHaveBeenCalledTimes(1);
    expect(mocks.createLead.mock.calls[0]![0]).toMatchObject({ phone: "+992900000001" });
    expect(mocks.createLead.mock.calls[0]![0].requirementsNotes).toMatch(/комментарий ведёт ядро/);
    mocks.claim.mockResolvedValue(0);
    await handleComment(row("Нарх чанд? 900000001"));
    expect(mocks.createLead).toHaveBeenCalledTimes(1);
  });

  it("модерация ядра (спам/реклама) номер клиентом не делает; номер компании тоже", async () => {
    mocks.prepare.mockResolvedValue({ status: "moderation_proposal", action: "hide", reason: "spam", principal: {} });
    await handleComment(row("Продам 900000001"));
    expect(mocks.createLead).not.toHaveBeenCalled();
    mocks.prepare.mockResolvedValue({ status: "skip", reason: "no_reply_needed", principal: {} });
    await handleComment(row("Звоните +992 44 650 14 14"));
    expect(mocks.createLead).not.toHaveBeenCalled();
  });

  it("ревью 09.12: намерение купить — заявка заводится, даже если комментарий модерируется", async () => {
    for (const status of [{ status: "moderation_proposal", action: "hide", reason: "spam" }, { status: "moderate" }]) {
      vi.clearAllMocks();
      mocks.claim.mockResolvedValue(1);
      mocks.prepare.mockResolvedValue({ ...status, principal: {} });
      await handleComment(row("Меня обманули в другом агентстве, хочу купить у вас, мой номер 900000002"));
      expect(mocks.createLead, status.status).toHaveBeenCalledTimes(1);
      expect(mocks.createLead.mock.calls[0]![0]).toMatchObject({ phone: "+992900000002" });
    }
  });

  it("повторное ревью 09.12: номер продавца или рекламщика заявкой не становится, даже при ВКЛ рубильнике заявки", async () => {
    const adverts = [
      // Продавец пишет «занг занед / занг занен / позвоните / мой номер» так же, как покупатель (d65034b6, byrievilho).
      "Салом алейкум хонаи фуруши дорам 4хонага 8 этаж Нохияи Шохмансур маьлумоти пурра дар ин ракамхо занг занед 927002007",
      "Асалом мо хавли фуруши дорем дар калхози расия сотих 8 ремонти замонави малумоти бештар дар ракамо занг занен 92 700 2014",
      "Продаю квартиру срочно! 2 комнаты, Зарафшон, 7 этаж, цена договорная. Мой номер 927002030",
      "Риелтор, помогу продать быстро, позвоните 927002090",
    ];
    for (const status of [{ status: "skip", reason: "no_reply_needed" }, { status: "moderate" }]) {
      for (const text of adverts) {
        vi.clearAllMocks();
        mocks.leadOn.mockResolvedValue(true);
        mocks.claim.mockResolvedValue(1);
        mocks.prepare.mockResolvedValue({ ...status, principal: {} });
        await handleComment(row(text)).catch(() => undefined);
        expect(mocks.createLead, `${status.status}: ${text}`).not.toHaveBeenCalled();
      }
    }
  });
});

describe("рубильник заявки ВЫКЛ (по умолчанию) — полоса ядра как до #283", () => {
  it("номер под постом карточкой не становится", async () => {
    mocks.leadOn.mockResolvedValue(false);
    await handleComment(row("Нарх чанд? 900000001"));
    expect(mocks.createLead).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });
});
