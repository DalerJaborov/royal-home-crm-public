import { randomUUID } from "node:crypto";
import type { TxClient } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { isPrivateOperation } from "../lib/investigationOperations.js";

// 25.12.2026. Новая ревизия сохраняет аренду и приватность предыдущей.
export async function enqueueLatest(tx: TxClient, input: {
  type: string;
  payload: Prisma.InputJsonValue;
  dedupeKey: string;
  maxAttempts: number;
}): Promise<void> {
  if (typeof input.payload !== "object" || Array.isArray(input.payload)) throw new Error("Для ревизии нужен объект");
  const revision = randomUUID();
  const payload = JSON.stringify({
    ...input.payload,
    revision,
    ...(isPrivateOperation() ? { investigationOnly: true } : {}),
  });
  await tx.$executeRaw`
    INSERT INTO "BackgroundJob" (id, type, payload, "dedupeKey", "maxAttempts", "updatedAt")
    VALUES (${revision}, ${input.type}, ${payload}::jsonb, ${input.dedupeKey}, ${input.maxAttempts}, now())
    ON CONFLICT ("dedupeKey") DO UPDATE
    SET payload = CASE WHEN "BackgroundJob".payload->>'investigationOnly' = 'true'
                       THEN EXCLUDED.payload || '{"investigationOnly":true}'::jsonb
                       ELSE EXCLUDED.payload END,
        status = CASE WHEN "BackgroundJob".status = 'RUNNING' THEN 'RUNNING' ELSE 'PENDING' END::"BackgroundJobStatus",
        "runAt" = CASE WHEN "BackgroundJob".status = 'RUNNING' THEN "BackgroundJob"."runAt" ELSE now() END,
        "lockedAt" = CASE WHEN "BackgroundJob".status = 'RUNNING' THEN "BackgroundJob"."lockedAt" ELSE NULL END,
        "lockedBy" = CASE WHEN "BackgroundJob".status = 'RUNNING' THEN "BackgroundJob"."lockedBy" ELSE NULL END,
        attempts = 0,
        "lastError" = NULL,
        "maxAttempts" = EXCLUDED."maxAttempts",
        "updatedAt" = now()
  `;
}
