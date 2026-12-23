import { z } from "zod";
import { findActiveAgentByName } from "../../../lib/agentNameLookup.js";
import { prisma } from "../../../db.js";
import type { AssistantActor } from "../actor.js";
import type { AssistantReadToolPlugin } from "./types.js";
import { loadTraineeSettings, mutateTraineeConfig } from "../../../lib/trainee/config.js";
import { BUILT_IN_PERSONAS, traineePersonaSchema } from "../../../lib/trainee/personas.js";
import { conditionsLine, graduationReady, progressLine, setTraineeStatus, traineeProgress, updateGraduationConditions } from "../../../lib/trainee/progress.js";

/**
 * РЕЖИМ «СТАЖЁР» В ШАБНАМ (29.11.2026, docs/trainee-mode-design-2026-11-29.md, п. 6).
 *
 *  - trainee_progress — прогресс стажёров: директору всех, остальным только свой;
 *  - trainee_set — сделать стажёром или выпустить в агенты одной фразой («выпусти Али»). Только директор,
 *    только в личке: решение владельца «выпуск решает директор»;
 *  - trainee_settings — условия выпуска и свои учебные клиенты директора («добавь учебного клиента: …»).
 *
 * Права проверяются ВНУТРИ run (allowed только прячет инструмент от модели). Выпуск снимает флаг, и
 * сотрудник сразу попадает в раздачу; учебные клиенты остаются учебными.
 */
const privateOnly = (actor: AssistantActor) => actor.surface !== "telegram-group";
/** Решение владельца: выпуск и настройки обучения — директор или администратор. */
const isDirector = (actor: AssistantActor) => actor.role === "DIRECTOR" || actor.role === "ADMIN";
const DIRECTOR_ONLY = { error: "Это решает директор или администратор" };
const GROUP_REFUSAL = { error: "Про стажёров отвечаю в личке" };

async function findAgentByName(name: string): Promise<{ id: string; fullName: string } | { error: string; options?: string[] }> {
  const q = name.trim();
  // Одна дверь поиска сотрудника по имени (lib/agentNameLookup.ts): «Маруф» = «Маъруф», при нескольких — уточнить.
  const match = await findActiveAgentByName(q);
  if (match.kind === "one") return match.agent;
  if (match.kind === "none") return { error: `Сотрудника «${q}» не нашла` };
  return { error: "Нашла несколько, уточните кого", options: match.candidates.map((r) => r.fullName) };
}

const progressArgs = z.object({ name: z.string().trim().max(80).optional() });

export const traineeProgressTool: AssistantReadToolPlugin = {
  name: "trainee_progress",
  level: "A",
  statusPhrase: "Смотрю, как учатся стажёры…",
  description:
    "Прогресс стажёров: сколько уроков Академии посмотрели, сколько тренировок с учебным клиентом прошли, средний балл и " +
    "динамика, готовы ли к выпуску по условиям директора. name — имя стажёра (пусто — все стажёры). Директор видит всех, " +
    "остальные только себя. Зови на «как учится стажёр», «прогресс стажёров», «мой прогресс», «стажёр тайёр аст?».",
  parameters: { type: "object", properties: { name: { type: "string", description: "Имя стажёра, можно часть" } } },
  allowed: (actor) => privateOnly(actor) && Boolean(actor.role),
  async run(raw, { actor }) {
    if (!privateOnly(actor)) return GROUP_REFUSAL;
    const args = progressArgs.parse(raw ?? {});
    const { config } = await loadTraineeSettings();
    let ids: string[];
    if (!isDirector(actor)) ids = [actor.id];
    else if (args.name) {
      const found = await findAgentByName(args.name);
      if ("error" in found) return found;
      ids = [found.id];
    } else ids = (await prisma.agent.findMany({ where: { isTrainee: true, isActive: true }, select: { id: true }, take: 50 })).map((a) => a.id);
    if (!ids.length) return { trainees: [], note: "Стажёров сейчас нет" };
    const rows = [];
    for (const id of ids) {
      const p = await traineeProgress(id);
      if (p) rows.push({ summary: progressLine(p), ready: graduationReady(p, config.graduation) });
    }
    return { trainees: rows, conditions: conditionsLine(config.graduation) };
  },
};

const setArgs = z.object({ name: z.string().trim().min(2).max(80), trainee: z.boolean() });

export const traineeSetTool: AssistantReadToolPlugin = {
  name: "trainee_set",
  level: "A",
  sideEffect: "shared",
  statusPhrase: "Меняю статус стажёра…",
  description:
    "Сделать сотрудника стажёром (trainee=true: живые заявки и звонки ему не идут, клиенты учебные) или выпустить в " +
    "полноценные агенты (trainee=false: сразу попадает в раздачу; учебные клиенты остаются учебными). Только директор. " +
    "Зови на «выпусти Али», «сделай Нигору агентом», «Фарход стажёр», «Алиро стажёр кун». Экзаменов не нужно: решает директор.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Имя сотрудника" },
      trainee: { type: "boolean", description: "true — стажёр, false — выпустить в агенты" },
    },
    required: ["name", "trainee"],
  },
  allowed: (actor) => privateOnly(actor) && isDirector(actor),
  async run(raw, { actor }) {
    if (!privateOnly(actor)) return GROUP_REFUSAL;
    if (!isDirector(actor)) return DIRECTOR_ONLY;
    const args = setArgs.parse(raw ?? {});
    const found = await findAgentByName(args.name);
    if ("error" in found) return found;
    const res = await setTraineeStatus(found.id, args.trainee, actor.id);
    if (!res.ok) return { error: res.error };
    if (!res.changed) return { done: true, note: `${res.fullName} уже ${args.trainee ? "стажёр" : "агент"}` };
    return {
      done: true,
      result: args.trainee
        ? `${res.fullName} теперь стажёр: живые заявки и звонки не получает, тренируется словом «тренировка»`
        : `${res.fullName} выпущен(а) в агенты и с этой минуты получает заявки`,
    };
  },
};

const personaInput = traineePersonaSchema.omit({ id: true }).partial({ propertyType: true, rooms: true, districtHint: true, budgetFactor: true, difficulty: true });

const settingsArgs = z.object({
  minLessons: z.number().int().min(0).max(100).nullable().optional(),
  minSessions: z.number().int().min(0).max(200).nullable().optional(),
  minAvgScore: z.number().int().min(0).max(100).nullable().optional(),
  addPersona: personaInput.optional(),
  removePersonaTitle: z.string().trim().max(80).optional(),
});

function slug(text: string): string {
  const map: Record<string, string> = { а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "i", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sh", ы: "y", э: "e", ю: "yu", я: "ya", ғ: "g", ӣ: "i", қ: "q", ӯ: "u", ҳ: "h", ҷ: "j" };
  const base = text.toLowerCase().split("").map((c) => map[c] ?? c).join("").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `custom-${base || "client"}-${Date.now().toString(36)}`.slice(0, 40);
}

export const traineeSettingsTool: AssistantReadToolPlugin = {
  name: "trainee_settings",
  level: "A",
  sideEffect: "shared",
  statusPhrase: "Настраиваю обучение стажёров…",
  description:
    "Настройки обучения стажёров. Условия выпуска: minLessons (уроков), minSessions (тренировок), minAvgScore (средний балл " +
    "0–100); null снимает условие; без условий Шабнам просто раз в неделю предлагает выпуск. addPersona — новый учебный клиент " +
    "директора: name, title (имя и черта), gender male/female, kind BUYER/SELLER (аренды нет), lang ru/tj/mixed, character, " +
    "background, hiddenGoal, objections (1–6 фраз), opener (первая реплика клиента), success; без реальных людей и телефонов. " +
    "removePersonaTitle — убрать своего клиента. Только директор. Зови на «условия выпуска», «добавь учебного клиента: …».",
  parameters: {
    type: "object",
    properties: {
      minLessons: { type: "integer" },
      minSessions: { type: "integer" },
      minAvgScore: { type: "integer" },
      addPersona: {
        type: "object",
        description: "Новый учебный клиент директора (выдуманный человек, без телефонов)",
        properties: {
          name: { type: "string", description: "Имя" },
          title: { type: "string", description: "Имя и одна черта: «Сабрина, переезжает из Худжанда»" },
          gender: { type: "string", enum: ["male", "female"] },
          kind: { type: "string", enum: ["BUYER", "SELLER"], description: "Покупатель или продавец (аренды нет)" },
          lang: { type: "string", enum: ["ru", "tj", "mixed"] },
          character: { type: "string", description: "Характер: как пишет и ведёт себя" },
          background: { type: "string", description: "Кто он, без реальных данных" },
          propertyType: { type: "string", enum: ["APARTMENT", "HOUSE", "COMMERCIAL", "LAND"] },
          rooms: { type: "integer" },
          districtHint: { type: "string", description: "Район, если важен" },
          budgetFactor: { type: "number", description: "Бюджет к цене похожих объектов: 0.85 дешевле рынка, 1 в рынок" },
          hiddenGoal: { type: "string", description: "Что клиент сам не говорит" },
          objections: { type: "array", items: { type: "string" }, description: "Возражения, 1–6 фраз" },
          opener: { type: "string", description: "Первая фраза клиента" },
          success: { type: "string", description: "Что считать успехом агента" },
          difficulty: { type: "string", enum: ["easy", "medium", "hard"] },
        },
        required: ["name", "title", "gender", "kind", "lang", "character", "background", "hiddenGoal", "objections", "opener", "success"],
      },
      removePersonaTitle: { type: "string" },
    },
  },
  allowed: (actor) => privateOnly(actor) && isDirector(actor),
  async run(raw, { actor }) {
    if (!privateOnly(actor)) return GROUP_REFUSAL;
    if (!isDirector(actor)) return DIRECTOR_ONLY;
    const parsed = settingsArgs.safeParse(raw ?? {});
    if (!parsed.success) return { error: "Не поняла настройку, скажите проще: какое условие или какого клиента добавить" };
    const args = parsed.data;
    const changes: string[] = [];
    const patch = Object.fromEntries((["minLessons", "minSessions", "minAvgScore"] as const).filter((k) => k in args).map((k) => [k, args[k] ?? null]));
    let graduation = (await loadTraineeSettings()).config.graduation;
    if (Object.keys(patch).length) {
      graduation = await updateGraduationConditions(patch);
      changes.push(`условия выпуска: ${conditionsLine(graduation)}`);
    }
    let candidate: ReturnType<typeof traineePersonaSchema.parse> | null = null;
    if (args.addPersona) {
      const parsedPersona = traineePersonaSchema.safeParse({ ...args.addPersona, id: slug(args.addPersona.name) });
      if (!parsedPersona.success) return { error: "Клиенту не хватает данных: нужны имя, пол, покупатель или продавец, язык, характер, скрытая цель, возражения и первая фраза" };
      // id не проверяем: он собран из времени и бывает с длинным рядом цифр (тест ловил это через раз).
      const { id: _id, ...humanFields } = parsedPersona.data;
      if (/\d{6,}/.test(JSON.stringify(humanFields))) return { error: "В учебном клиенте не должно быть телефонов и длинных номеров" };
      candidate = parsedPersona.data;
    }
    if (candidate || args.removePersonaTitle) {
      let full = false;
      await mutateTraineeConfig((config) => {
        let custom = [...config.customPersonas];
        if (args.removePersonaTitle) {
          const q = args.removePersonaTitle.toLowerCase();
          const before = custom.length;
          custom = custom.filter((p) => !String((p as { title?: string }).title ?? "").toLowerCase().includes(q));
          changes.push(before === custom.length ? "такого своего клиента нет" : "клиент убран");
        }
        if (candidate) {
          if (custom.length + BUILT_IN_PERSONAS.length >= 60) full = true;
          else {
            custom.push(candidate);
            changes.push(`добавлен клиент «${candidate.title}»`);
          }
        }
        return { ...config, customPersonas: custom };
      });
      if (full) return { error: "Учебных клиентов уже достаточно, сначала уберите кого-то" };
    }
    if (!changes.length) return { conditions: conditionsLine(graduation) };
    return { done: true, changes };
  },
};

export const traineeTools = [traineeProgressTool, traineeSetTool, traineeSettingsTool];
