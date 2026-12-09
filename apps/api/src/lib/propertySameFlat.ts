import { phoneTail } from "./clientPhones.js";

/**
 * Соседние квартиры одного дома и этажа бывают почти одинаковыми (09.12.2026:
 * агент не могла завести квартиру — система путала её с №267). Поэтому к
 * адресу+этажу+площади добавлена сверка остального: параметр участвует, только
 * если задан у ОБЕИХ сторон (как в GET /duplicate-check), а два РАЗНЫХ номера
 * владельца — это разные квартиры, дублем не считаются.
 */
export function sameFlatParams(
  existing: {
    rooms: number | null;
    totalFloors: number | null;
    type: string;
    marketType: string | null;
    ownerContact: string | null;
  },
  incoming: {
    rooms?: number | null;
    totalFloors?: number | null;
    type?: string;
    marketType?: string | null;
    ownerContact?: string | null;
  }
): boolean {
  const eq = (a: unknown, b: unknown) => a == null || b == null || a === b;
  if (!eq(existing.rooms, incoming.rooms)) return false;
  if (!eq(existing.totalFloors, incoming.totalFloors)) return false;
  if (!eq(existing.type, incoming.type)) return false;
  if (!eq(existing.marketType, incoming.marketType)) return false;
  const a = phoneTail(existing.ownerContact ?? "");
  const b = phoneTail(incoming.ownerContact ?? "");
  if (a.length === 9 && b.length === 9 && a !== b) return false;
  return true;
}
