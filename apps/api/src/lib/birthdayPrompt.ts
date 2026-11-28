import { birthdayNextAskAfterLater, birthdayPromptDecision, isAutomationSwitchOn, type BirthdayPromptAction, type BirthdayPromptKind } from "@royal-home/shared";
import { prisma } from "../db.js";

/**
 * Вопрос «Когда ваш день рождения?» (28.11.2026, packages/shared/src/birthday.ts).
 * Здесь только работа с базой; решение «спрашивать ли сейчас» принимает чистая функция из shared.
 */

const STATE_SELECT = {
  birthDate: true,
  createdAt: true,
  birthdayOnboardedAt: true,
  birthdayPromptDeclined: true,
  birthdayPromptAsks: true,
  birthdayPromptNextAt: true,
} as const;

async function decide(agentId: string, now: Date, rand: number) {
  const [row, settings] = await Promise.all([
    prisma.agent.findUnique({ where: { id: agentId }, select: STATE_SELECT }),
    prisma.settings.findUnique({ where: { id: "singleton" }, select: { birthdayPromptEnabled: true, birthdayNewcomerSince: true } }),
  ]);
  if (!row) return null;
  const decision = birthdayPromptDecision(
    {
      switchOn: isAutomationSwitchOn(settings, "birthdayPromptEnabled"),
      birthDate: row.birthDate,
      createdAt: row.createdAt,
      onboardedAt: row.birthdayOnboardedAt,
      declined: row.birthdayPromptDeclined,
      asks: row.birthdayPromptAsks,
      nextAt: row.birthdayPromptNextAt,
      newcomerSince: settings?.birthdayNewcomerSince ?? null,
    },
    now,
    rand
  );
  return { row, decision };
}

/** Что спросить у сотрудника сейчас: `null` — ничего. Первый срок старому сотруднику назначает здесь же. */
export async function currentBirthdayPrompt(agentId: string, now: Date = new Date(), rand: number = Math.random()): Promise<BirthdayPromptKind | null> {
  const d = await decide(agentId, now, rand);
  if (!d) return null;
  if (d.decision.scheduleNextAt) {
    // updateMany с условием: два параллельных GET /me не затрут друг другу срок.
    await prisma.agent.updateMany({ where: { id: agentId, birthdayPromptNextAt: null }, data: { birthdayPromptNextAt: d.decision.scheduleNextAt } });
  }
  return d.decision.kind;
}

/**
 * «Позже» (откладываем на неделю, счётчик растёт) или «Не хочу указывать» (насовсем).
 * «Позже» принимается только когда вопрос сейчас положен, и условие стоит прямо в записи:
 * две вкладки с одним окном не потратят две попытки (вторая видит уже новый срок).
 */
export async function answerBirthdayPrompt(agentId: string, action: BirthdayPromptAction, now: Date = new Date()): Promise<void> {
  if (action === "decline") {
    await prisma.agent.update({ where: { id: agentId }, data: { birthdayPromptDeclined: true, birthdayOnboardedAt: now } });
    return;
  }
  const d = await decide(agentId, now, 0);
  if (!d || !d.decision.kind) return;
  const data = { birthdayPromptAsks: { increment: 1 }, birthdayPromptNextAt: birthdayNextAskAfterLater(now), birthdayOnboardedAt: now };
  if (d.decision.kind === "onboarding") {
    // Анкета новичка: ровно один раз, пока она не закрыта.
    await prisma.agent.updateMany({ where: { id: agentId, birthdayOnboardedAt: null }, data });
    return;
  }
  // Напоминание: только пока срок, который мы видели, не сдвинули.
  await prisma.agent.updateMany({ where: { id: agentId, birthdayPromptNextAt: d.row.birthdayPromptNextAt }, data });
}
