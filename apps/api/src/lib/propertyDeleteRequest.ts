import { prisma } from "../db.js";
import { DUPLICATE_DELETE_REQUEST_NOTE } from "./clientDeleteRequest.js";

/**
 * ЗАЯВКА НА УДАЛЕНИЕ ОБЪЕКТА — ОДНА ДВЕРЬ ЗАПИСИ (26.12.2026), зеркало lib/clientDeleteRequest.ts.
 *
 * «Ждущей заявки нет» и создание — под замком строки объекта: две заявки, поданные одновременно с разных устройств,
 * раньше проходили обе, и отклонённую одну можно было одобрить второй. Уникального индекса в базе нет намеренно:
 * старые пары ждущих заявок остались бы, и миграция на них упала бы.
 */
export type CreatePropertyDeleteRequestResult = { created: true; id: string } | { created: false; reason: "pending" | "not_found" };

export async function createPropertyDeleteRequest(data: {
  propertyId: string;
  requestedById: string;
  reason: string;
  comment: string | null;
  commentVoiceUrl: string | null;
  commentVoiceTranscript: string | null;
}): Promise<CreatePropertyDeleteRequestResult> {
  return prisma.$transaction(async (tx) => {
    const [property] = await tx.$queryRaw<{ deletedAt: Date | null }[]>`SELECT "deletedAt" FROM "Property" WHERE "id" = ${data.propertyId} FOR UPDATE`;
    if (!property || property.deletedAt) return { created: false, reason: "not_found" } as const;
    const pending = await tx.propertyDeleteRequest.findFirst({ where: { propertyId: data.propertyId, status: "PENDING" }, select: { id: true } });
    if (pending) return { created: false, reason: "pending" } as const;
    const request = await tx.propertyDeleteRequest.create({ data, select: { id: true } });
    return { created: true, id: request.id } as const;
  });
}

/**
 * Удалить не вышло — одобренная заявка возвращается в очередь. Если за это время подали новую, вторая ждущая не нужна:
 * эта закрывается с пояснением, решение руководства — по новой.
 */
export async function releasePropertyDeleteRequest(request: { id: string; propertyId: string }, actorId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Property" WHERE "id" = ${request.propertyId} FOR UPDATE`;
    const newer = await tx.propertyDeleteRequest.findFirst({
      where: { propertyId: request.propertyId, status: "PENDING", id: { not: request.id } },
      select: { id: true },
    });
    await tx.propertyDeleteRequest.updateMany({
      where: { id: request.id, status: "APPROVED", decidedById: actorId },
      data: newer
        ? { status: "REJECTED", decidedById: null, decidedAt: new Date(), decisionNote: DUPLICATE_DELETE_REQUEST_NOTE }
        : { status: "PENDING", decidedById: null, decidedAt: null, decisionNote: null },
    });
  });
}
