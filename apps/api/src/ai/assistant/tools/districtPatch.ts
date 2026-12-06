import { prisma } from "../../../db.js";
import { AssistantActionError } from "../../../lib/assistantActions.js";
import { findDistrictIdByName } from "../../../lib/districtLookup.js";
import { geoMatchKey } from "../../../lib/geoNormalize.js";

/**
 * РАЙОН — НЕ АДРЕС (06.12.2026). «Поменяй район на такой-то» уезжало в строку адреса: поля «район» у
 * инструмента не было, и адрес объекта затирался названием района. Теперь район называют словом, а
 * адрес, похожий на район, не принимается.
 */
// \w и \b по кириллице не работают: границы — через \p{L}.
const DISTRICT_WORD = /(?<!\p{L})(?:район|райони|ноҳия|ноҳияи|р-н)(?!\p{L})/iu;
const EDGE_DISTRICT_WORD = /^\s*(?:район|ноҳияи?|р-н)(?!\p{L})|(?<!\p{L})(?:район|ноҳия|р-н)[.\s]*$/iu;
const ADDRESS_WORD = /(?<!\p{L})(?:адрес|суроға)/iu;
const bareName = (text: string) => geoMatchKey(text.replace(new RegExp(DISTRICT_WORD.source, "giu"), " "));

const hint = (names: string[]) =>
  `Это район, а не адрес: передай patch.district (районы: ${names.join(", ")}), а адрес не трогай. Если нужен именно адрес — спроси улицу и дом.`;

export async function assertAddressIsNotDistrict(address: unknown, said: string | undefined): Promise<void> {
  if (typeof address !== "string" || !address.trim()) return;
  const names = (await prisma.district.findMany({ select: { name: true }, take: 200 })).map((d) => d.name);
  const key = bareName(address);
  const isDistrictName = key !== null && names.some((name) => bareName(name) === key);
  const asksDistrict = !!said && DISTRICT_WORD.test(said) && !ADDRESS_WORD.test(said);
  // Есть номер дома — это настоящий адрес, даже если рядом назвали и район («Айни 12, это район …»).
  if (isDistrictName || (!/\d/.test(address) && (EDGE_DISTRICT_WORD.test(address) || asksDistrict))) throw new AssistantActionError(400, "BAD_ARGS", hint(names));
}

/** patch.district (слово) → patch.districtId; подписи «было → станет» для карточки. */
export async function districtPatch(
  patch: Record<string, unknown>, propertyId: string,
): Promise<{ patch: Record<string, unknown>; labels?: { was: string; becomes: string } }> {
  if (!("district" in patch)) return { patch };
  const { district, ...rest } = patch;
  const wanted = typeof district === "string" ? district.replace(new RegExp(DISTRICT_WORD.source, "giu"), " ").trim() : "";
  const id = await findDistrictIdByName(wanted);
  if (!id) {
    const names = (await prisma.district.findMany({ select: { name: true }, take: 200 })).map((d) => d.name);
    throw new AssistantActionError(400, "BAD_ARGS", `Не знаю района «${wanted.slice(0, 60)}». Есть: ${names.join(", ")}.`);
  }
  const [next, current] = await Promise.all([
    prisma.district.findUnique({ where: { id }, select: { name: true } }),
    prisma.property.findUnique({ where: { id: propertyId }, select: { district: { select: { name: true } } } }),
  ]);
  return { patch: { ...rest, districtId: id }, labels: { was: current?.district?.name ?? "—", becomes: next?.name ?? wanted } };
}
