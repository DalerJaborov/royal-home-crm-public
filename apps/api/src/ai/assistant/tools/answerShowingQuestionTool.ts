import { z } from "zod";
import { formatClientCode, formatPropertyCode, SHOWING_NEXT_STEP_LABELS, SHOWING_NEXT_STEPS, type ShowingQuestionAnswer } from "@royal-home/shared";
import { prisma } from "../../../db.js";
import { AssistantActionError, type AssistantActionActor, type AssistantActionExecutor } from "../../../lib/assistantActions.js";
import { answerShowingQuestion, closedByFact, closeQuestion, defaultCallbackAt, loadQuestionDetails, questionTimeLabel } from "../../../lib/showingQuestions.js";
import { asPluginExecutor, loadToolActor, parseShowingInstant, showingTimeText, TIME_PARAM_DESCRIPTION } from "./showingToolSupport.js";
import { privateWriteAllowed } from "./privateWriteAllowed.js";
import type { AssistantWriteToolPlugin } from "./types.js";

/**
 * answer_showing_question — ответ СЛОВАМИ на вопрос Шабнам о показе (22.12.2026, охота за ошибками).
 *
 * Было: справка о показах велела на «да, был» звать complete_task с id показа, а complete_task
 * показы не закрывает (TASK_NOT_FOUND) — показ оставался неотмеченным, модель заводила лишнюю задачу.
 * Теперь слова идут в ТУ ЖЕ дверь, что кнопки Шабнам и карточка CRM (lib/showingQuestions.ts,
 * answerShowingQuestion): условный захват вопроса, отметка показа той же функцией, что «Отметить
 * выполненной» в календаре, итог в хронологию, кнопки в Шабнам снимаются. Права — как у кнопки:
 * отвечает тот, кого спросили, или руководство с правом clients.assign. Только личка и CRM.
 *
 * Здесь только два ответа, у которых нет своего инструмента: «показ был» (held + следующий шаг) и
 * «не договорились» (no). Перенос и отмена — reschedule_showing / cancel_showing, запись показа —
 * book_showing: вопрос после них гаснет сам (closedByFact).
 */
const argsSchema = z.discriminatedUnion("answer", [
  z.object({
    questionId: z.string().trim().uuid(),
    answer: z.literal("held"),
    next: z.enum(SHOWING_NEXT_STEPS),
    callbackAt: z.string().trim().min(1).max(40).optional(),
  }).strict(),
  z.object({ questionId: z.string().trim().uuid(), answer: z.literal("no") }).strict(),
]);
type Args = z.infer<typeof argsSchema>;

const NOT_FOUND = () => new AssistantActionError(404, "QUESTION_NOT_FOUND", "Не нашла этот вопрос о показе. Возможно, на него уже ответили.");

function toAnswer(args: Args): ShowingQuestionAnswer {
  if (args.answer === "no") return { action: "no" };
  return { action: "held", next: args.next, ...(args.callbackAt ? { callbackAt: args.callbackAt } : {}) };
}

async function loadQuestion(args: Args, actionActor: AssistantActionActor) {
  const { actor } = await loadToolActor(actionActor);
  const q = await prisma.showingQuestion.findUnique({ where: { id: args.questionId } });
  if (!q) throw NOT_FOUND();
  // Те же права, что у кнопки и экрана CRM: свой вопрос или руководство (clients.assign).
  if (q.agentId !== actor.id && !actionActor.can("clients.assign")) {
    throw new AssistantActionError(403, "FORBIDDEN", "Это вопрос другого сотрудника");
  }
  const kindOk = q.kind === "OUTCOME" ? args.answer === "held" : args.answer === "no";
  if (!kindOk) {
    throw new AssistantActionError(400, "WRONG_ANSWER", q.kind === "OUTCOME"
      ? "Это вопрос «У вас был показ?»: был — answer held, перенесли — reschedule_showing, отменили — cancel_showing."
      : "Это вопрос «Договорились о показе?»: договорились — book_showing, не договорились — answer no.");
  }
  return { actor, q };
}

const executor: AssistantActionExecutor<Args> = {
  tool: "answer_showing_question",
  channels: ["crm", "telegram"],
  privateTelegram: true,
  parseArgs(raw) {
    const parsed = argsSchema.safeParse(raw);
    if (!parsed.success) throw new AssistantActionError(400, "BAD_ARGS", "Нужны id вопроса и ответ: был (и что дальше) или не договорились.");
    const args = parsed.data;
    if (args.answer === "held" && args.callbackAt) {
      const at = parseShowingInstant(args.callbackAt);
      if (!at) throw new AssistantActionError(400, "BAD_TIME", "Когда перезвонить — не поняла время. Назовите дату и час.");
      return { ...args, callbackAt: at.toISOString() };
    }
    return args;
  },
  async authorize(args, actionActor) {
    await loadQuestion(args, actionActor);
  },
  async snapshot(args, actionActor) {
    const { q } = await loadQuestion(args, actionActor);
    if (q.status !== "OPEN") throw new AssistantActionError(409, "ALREADY_ANSWERED", "На этот вопрос уже ответили.");
    // Ответ уже случился другим путём (кнопкой, в календаре) — снимаем вопрос, карточку не заводим.
    const fact = await closedByFact(q);
    if (fact) {
      await closeQuestion(q, fact);
      throw new AssistantActionError(409, "ALREADY_ANSWERED", "Это уже отмечено в CRM, вопрос снят.");
    }
    return { questionId: q.id, kind: q.kind, status: q.status, showingId: q.showingId, clientId: q.clientId };
  },
  async buildPreview(args, _snapshot, actionActor) {
    const { q } = await loadQuestion(args, actionActor);
    const details = await loadQuestionDetails(q, actionActor.agentId);
    if (!details) throw NOT_FOUND();
    const was: Record<string, string> = {
      Вопрос: q.kind === "OUTCOME" ? "У вас был показ?" : "Договорились о показе?",
      Клиент: formatClientCode(details.client.shortId, details.client.kind),
      ...(details.property ? { Объект: formatPropertyCode(details.property.shortId) } : {}),
      ...(details.at ? { Время: questionTimeLabel(details.at) ?? "" } : {}),
    };
    if (args.answer === "no") return { title: "Ответ о показе", was, becomes: { Ответ: "не договорились" } };
    const callbackAt = args.next === "callback" ? (args.callbackAt ? new Date(args.callbackAt) : defaultCallbackAt()) : null;
    return {
      title: "Отметить показ",
      was,
      becomes: {
        Показ: "был",
        Дальше: SHOWING_NEXT_STEP_LABELS[args.next],
        ...(callbackAt ? { Перезвонить: showingTimeText(callbackAt) } : {}),
      },
    };
  },
  async execute(args, actionActor) {
    const { actor } = await loadQuestion(args, actionActor);
    const result = await answerShowingQuestion({
      questionId: args.questionId,
      actorId: actor.id,
      canActForOthers: actionActor.can("clients.assign"),
      via: "assistant",
      answer: toAnswer(args),
    });
    if (!result.ok) throw new AssistantActionError(result.status, "SHOWING_QUESTION_REFUSED", result.error);
    return { result: { questionId: args.questionId, message: result.message }, audit: { entityType: "ShowingQuestion", entityId: args.questionId } };
  },
};

export const answerShowingQuestionTool: AssistantWriteToolPlugin = {
  name: "answer_showing_question",
  level: "C",
  allowed: privateWriteAllowed,
  statusPhrase: "Готовлю ответ о показе…",
  description:
    "Ответ сотрудника словами на ваш вопрос о показе из справки CRM (id вопроса — только из справки). " +
    "«У вас был показ?» и показ был — answer held и что дальше: another_showing (ещё показ), pick_others (подобрать другие), " +
    "callback (думает, перезвонить; callbackAt, если назвал когда), refused (отказался). Что дальше не сказал — спроси одним коротким вопросом. " +
    "«Договорились о показе?» и не договорились — answer no. Перенос — reschedule_showing, отмена — cancel_showing, " +
    "записать договорённый показ — book_showing. Ждёт подтверждения сотрудника.",
  parameters: {
    type: "object",
    properties: {
      questionId: { type: "string", description: "id вопроса из справки CRM" },
      answer: { type: "string", enum: ["held", "no"], description: "held — показ был; no — о показе не договорились" },
      next: { type: "string", enum: [...SHOWING_NEXT_STEPS], description: "Только для held: что дальше с клиентом" },
      callbackAt: { type: "string", description: `Только для next=callback, если сотрудник назвал время. ${TIME_PARAM_DESCRIPTION}` },
    },
    required: ["questionId", "answer"],
  },
  executor: asPluginExecutor(executor),
};
