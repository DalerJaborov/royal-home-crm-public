import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { maskPhonesInText } from "./clientPhone.js";

/**
 * «ДОГОВОРИЛИСЬ О ПОКАЗЕ?» — ЗАВЕСТИ ВОПРОС (владелец 22.11.2026).
 *
 * Отдельный лёгкий модуль нарочно: его зовут разбор звонка (ai/callAnalysis.ts) и
 * детектор ручной договорённости в переписке (lib/operatorShowingDetector.ts), а
 * полная дверь вопросов (lib/showingQuestions.ts) тянет за собой отметку задачи и
 * напоминания — через них круг импортов замыкался бы обратно на детектор. Что
 * дальше с вопросом (отправка в Шабнам, ответ, закрытие фактом) — там.
 */

/** Через сколько после разбора разговора спросить «Договорились о показе?». */
export const AGREEMENT_ASK_DELAY_MS = 60_000;

/** Вопрос без ответа дольше этого снимается: договорённость и показ давно в прошлом. Живёт здесь (лёгкий модуль), lib/showingQuestions.ts его реэкспортирует. */
export const QUESTION_TTL_MS = 3 * 24 * 60 * 60_000;

const QUOTE_MAX = 300;

/** Цитата для агента — коротко, одной строкой, номера и контакты маской (номера видит только директор, 18.11.2026). */
function shortQuote(quote: string | null | undefined): string | null {
  const text = maskPhonesInText((quote ?? "").replace(/\s+/g, " ").trim());
  if (text.length < 6) return null;
  return text.length > QUOTE_MAX ? `${text.slice(0, QUOTE_MAX - 1)}…` : text;
}

export interface AgreementQuestionInput {
  agentId: string;
  clientId: string;
  sourceType: "CALL" | "CONVERSATION";
  /** id звонка или `<канал>:<id переписки>:<день>` — один повод = один вопрос. */
  sourceId: string;
  proposedAt: Date | null;
  /** Доказанный объект или null — объект не поняли. */
  propertyId: string | null;
  quote?: string | null;
  now?: Date;
}

/**
 * Рубильник `showingAgreementAskEnabled` проверяет вызывающий (ему же решать, что
 * делать при «выключено»). Повтор того же повода ничего не заводит.
 */
export async function askShowingAgreement(input: AgreementQuestionInput): Promise<"created" | "exists"> {
  const now = input.now ?? new Date();
  // Тот же агент, тот же клиент и тот же показ, а первый вопрос ещё открыт — второй не заводим
  // (охота 22.12.2026: о договорённости из звонка и из переписки спрашивали дважды). «Тот же показ» — то же
  // время; без времени (proposedAt=null) — только если и объект тот же (null с null не склеивать: брошенный
  // вопрос без времени иначе навсегда глушил бы новые по клиенту). Просроченный (старше QUESTION_TTL_MS)
  // вопрос уже не открыт по сути: его снимает крон, новый заводим.
  // Ни времени, ни объекта — склеивать нечего: это неизвестный показ, а не тот же.
  const sameShowing = input.proposedAt ? { proposedAt: input.proposedAt } : input.propertyId ? { proposedAt: null, propertyId: input.propertyId } : null;
  try {
    // Проверка и запись — под замком на пару агент+клиент (как callbackRequests.ts): два повода одной договорённости
    // (звонок и переписка), пришедшие одновременно, иначе оба не видят друг друга и заводят два вопроса.
    return await prisma.$transaction(async (tx): Promise<"created" | "exists"> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`showing-agreement:${input.agentId}:${input.clientId}`})::bigint)`;
      const open = sameShowing
        ? await tx.showingQuestion.findFirst({
            where: {
              kind: "AGREEMENT",
              status: "OPEN",
              agentId: input.agentId,
              clientId: input.clientId,
              askAt: { gte: new Date(now.getTime() - QUESTION_TTL_MS) },
              ...sameShowing,
            },
            select: { id: true },
          })
        : null;
      if (open) return "exists";
      await tx.showingQuestion.create({
        data: {
          kind: "AGREEMENT",
          dedupKey: `agreement:${input.sourceType}:${input.sourceId}`,
          agentId: input.agentId,
          clientId: input.clientId,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          proposedAt: input.proposedAt,
          propertyId: input.propertyId,
          quote: shortQuote(input.quote),
          askAt: new Date(now.getTime() + AGREEMENT_ASK_DELAY_MS),
        },
      });
      return "created";
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return "exists";
    throw err;
  }
}
