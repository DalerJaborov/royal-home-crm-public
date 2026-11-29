/**
 * НАСТРОЙКИ РЕЖИМА «СТАЖЁР» (29.11.2026): два рубильника и одно поле Settings.traineeConfig.
 * Директор меняет их словами Шабнам (инструменты trainee_*) или в Настройках.
 *
 *  - customPersonas — свои учебные клиенты директора (идут после встроенных, lib/trainee/personas.ts);
 *  - graduation — условия, при которых Шабнам предлагает выпуск; пусто = без условий, просто раз в неделю;
 *  - voices — голоса ElevenLabs для учебных клиентов по полу и языку; нет — голос Шабнам.
 */
import { z } from "zod";
import { prisma } from "../../db.js";
import { mergePersonas, type TraineePersona } from "./personas.js";

const voiceId = z.string().regex(/^[A-Za-z0-9_-]{6,64}$/);

export const traineeConfigSchema = z.object({
  customPersonas: z.array(z.unknown()).max(40).default([]),
  graduation: z
    .object({
      minLessons: z.number().int().min(0).max(100).nullable().default(null),
      minSessions: z.number().int().min(0).max(200).nullable().default(null),
      minAvgScore: z.number().int().min(0).max(100).nullable().default(null),
    })
    .default({ minLessons: null, minSessions: null, minAvgScore: null }),
  voices: z
    .object({
      maleRu: voiceId.optional(),
      femaleRu: voiceId.optional(),
      maleTg: voiceId.optional(),
      femaleTg: voiceId.optional(),
    })
    .default({}),
  /**
   * Месячный потолок знаков озвучки на ВСЕ тренировки компании (пакет ElevenLabs общий с помощницей
   * и озвучкой роликов). 30 тысяч из пакета Creator 100 тысяч; кончился — клиент пишет текстом.
   */
  monthlyTtsChars: z.number().int().min(0).max(1_000_000).default(30_000),
  /** Когда Шабнам последний раз писала директору про стажёров (раз в неделю, не чаще). */
  lastDigestAt: z.string().nullable().default(null),
});

export type TraineeConfig = z.infer<typeof traineeConfigSchema>;

export function parseTraineeConfig(raw: unknown): TraineeConfig {
  const parsed = traineeConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : traineeConfigSchema.parse({});
}

export async function loadTraineeSettings(): Promise<{ enabled: boolean; voiceCalls: boolean; config: TraineeConfig }> {
  const row = await prisma.settings.findUnique({
    where: { id: "singleton" },
    select: { traineeModeEnabled: true, traineeVoiceCallsEnabled: true, traineeConfig: true },
  });
  return {
    enabled: row?.traineeModeEnabled ?? true,
    voiceCalls: row?.traineeVoiceCallsEnabled ?? false,
    config: parseTraineeConfig(row?.traineeConfig),
  };
}

export async function saveTraineeConfig(next: TraineeConfig): Promise<void> {
  const value = JSON.parse(JSON.stringify(traineeConfigSchema.parse(next))) as object;
  await prisma.settings.upsert({
    where: { id: "singleton" },
    update: { traineeConfig: value },
    create: { id: "singleton", traineeConfig: value },
  });
}

/**
 * Прочитать, изменить и записать traineeConfig под блокировкой строки настроек: два одновременных изменения
 * (директор добавляет клиента, а недельная сводка ставит отметку) не затирают друг друга.
 */
export async function mutateTraineeConfig(change: (current: TraineeConfig) => TraineeConfig): Promise<TraineeConfig> {
  return prisma.$transaction(async (tx) => {
    await tx.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
    const rows = await tx.$queryRaw<Array<{ traineeConfig: unknown }>>`SELECT "traineeConfig" FROM "Settings" WHERE id = 'singleton' FOR UPDATE`;
    const next = traineeConfigSchema.parse(change(parseTraineeConfig(rows[0]?.traineeConfig)));
    await tx.settings.update({ where: { id: "singleton" }, data: { traineeConfig: JSON.parse(JSON.stringify(next)) as object } });
    return next;
  });
}

export async function loadPersonas(): Promise<TraineePersona[]> {
  const { config } = await loadTraineeSettings();
  return mergePersonas(config.customPersonas);
}
