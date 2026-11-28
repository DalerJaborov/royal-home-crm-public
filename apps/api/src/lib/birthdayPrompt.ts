import { birthdayNextAskAfterLater, birthdayPromptDecision, type BirthdayPromptAction, type BirthdayPromptKind } from "@royal-home/shared";
import { prisma } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";

/**
 * Вопрос «Когда ваш день рождения?» (28.11.2026, packages/shared/src/birthday.ts).
 * Здесь только работа с базой; решение «спрашивать ли сейчас» принимает чистая функция из shared.
 */

/** Что спросить у сотрудника сейчас: `null` — ничего. Первый срок старому сотруднику назначает здесь же. */
export async function currentBirthdayPrompt(agentId: string, now: Date = new Date(), rand: number = Math.random()): Promise<BirthdayPromptKind | null> {
  const row = await prisma.agent.findUnique({
    where: { id: agentId },
    select: {
      birthDate: true,
      createdAt: true,
      birthdayOnboardedAt: true,
      birthdayPromptDeclined: true,
      birthdayPromptAsks: true,
      birthdayPromptNextAt: true,
    },
  });
  if (!row) return null;
  const switchOn = await automationSwitchOn("birthdayPromptEnabled").catch(() => true);
  const decision = birthdayPromptDecision(
    {
      switchOn,
      birthDate: row.birthDate,
      createdAt: row.createdAt,
      onboardedAt: row.birthdayOnboardedAt,
      declined: row.birthdayPromptDeclined,
      asks: row.birthdayPromptAsks,
      nextAt: row.birthdayPromptNextAt,
    },
    now,
    rand
  );
  if (decision.scheduleNextAt) {
    // updateMany с условием: два параллельных GET /me не затрут друг другу срок.
    await prisma.agent.updateMany({ where: { id: agentId, birthdayPromptNextAt: null }, data: { birthdayPromptNextAt: decision.scheduleNextAt } });
  }
  return decision.kind;
}

/** «Позже» (откладываем на неделю, счётчик растёт) или «Не хочу указывать» (насовсем). */
export async function answerBirthdayPrompt(agentId: string, action: BirthdayPromptAction, now: Date = new Date()): Promise<void> {
  if (action === "decline") {
    await prisma.agent.update({ where: { id: agentId }, data: { birthdayPromptDeclined: true, birthdayOnboardedAt: now } });
    return;
  }
  await prisma.agent.update({
    where: { id: agentId },
    data: { birthdayPromptAsks: { increment: 1 }, birthdayPromptNextAt: birthdayNextAskAfterLater(now), birthdayOnboardedAt: now },
  });
}
