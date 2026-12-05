import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * «Рядом с Водонасосом» отдавало весь район и называло это «рядом» (06.12.2026). Причина: народное место без точки
 * знали только под одним написанием, а карточки со словом ориентира не поднимались выше остальных.
 */
const POINT = { name: "Точка порядка", lat: 38.61, lng: 68.76, radiusM: 500 };
vi.mock("../src/lib/searchPlace.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/searchPlace.js")>();
  return {
    ...real,
    resolveSearchPlace: async (text: string | null | undefined) =>
      text?.includes("ТОЧКАПОРЯДОК")
        ? { districtName: null, placeDistrictName: null, place: POINT, suburban: false }
        : real.resolveSearchPlace(text),
  };
});

const { prisma } = await import("../src/db.js");
const { resolveSearchPlace } = await import("../src/lib/searchPlace.js");
const { districtByPlace } = await import("../src/lib/market/districtInference.js");
const { searchPropertiesForStaff } = await import("../src/lib/staffPropertySearch.js");
const { findPropertiesByPlaceTool } = await import("../src/ai/assistant/tools/findPropertiesByPlace.js");
const { propertySelection, propertyPlaceNoticeText, cardsCannotAnswer } = await import("../src/telegram/assistantPropertyPages.js");
const { findDistrictIdByName } = await import("../src/lib/districtLookup.js");

// Редкая площадь отделяет объекты этого файла от всех остальных в общей базе.
const AREA = 7391;
const ids: string[] = [];
let districtId = "";
let createdDistrict = false;
let byWord = "";
const plain: string[] = [];
let foreign = "";

async function make(data: Record<string, unknown>) {
  const row = await prisma.property.create({
    data: { title: "Объект порядка", type: "HOUSE", areaSqm: AREA, price: 500000, currency: "TJS", condition: "GOOD", ...data } as never,
  });
  ids.push(row.id);
  return row.id;
}

beforeAll(async () => {
  const found = await findDistrictIdByName("Исмоили Сомони");
  createdDistrict = !found;
  districtId = found ?? (await prisma.district.create({ data: { name: "Исмоили Сомони", city: "Душанбе" } })).id;
  // Названный в карточке — самый старый: порядок «новые выше» увёл бы его в конец.
  byWord = await make({ districtId, landmark: "около водонасоса", createdAt: new Date(2025, 0, 1) });
  plain.push(await make({ districtId, createdAt: new Date(2025, 5, 1) }), await make({ districtId, createdAt: new Date(2025, 6, 1) }));
  foreign = await make({ description: "горячая вода круглый год, стоит насос" });
});
afterAll(async () => {
  await prisma.property.deleteMany({ where: { id: { in: ids } } });
  if (createdDistrict) await prisma.district.delete({ where: { id: districtId } }).catch(() => undefined);
});

const actor = { id: "00000000-0000-4000-8000-000000000001", role: "DIRECTOR", canViewPhone: false, permissions: new Set(["properties.delete"]) };
const run = (args: Record<string, unknown>) =>
  findPropertiesByPlaceTool.run({ minAreaSqm: AREA, maxAreaSqm: AREA, ...args }, { actor } as never) as Promise<any>;

describe("народное место под любым написанием", () => {
  it.each(["вода насос", "рядом с вода насос", "водонасос", "Водонасосом", "Воданасоса", "вода-насос"])("«%s» — один и тот же район", async (words) => {
    expect((await resolveSearchPlace(words)).placeDistrictName).toBe("Исмоили Сомони");
    expect(districtByPlace(words)).toBe("Исмоили Сомони");
  });

  it.each(["вода насос", "водонасос", "Воданасос"])("«%s»: названный в карточке — первым и единственным «рядом»; чужое «вода … насос» не находится", async (landmark) => {
    const result = await searchPropertiesForStaff({ landmark, minAreaSqm: AREA, maxAreaSqm: AREA, scope: "live" });
    expect(result.hits.map((h) => h.property.id)).toEqual([byWord, plain[1], plain[0]]);
    expect(result.hits.map((h) => h.near)).toEqual([true, false, false]);
    expect(result.hits.map((h) => h.property.id)).not.toContain(foreign);
  });
});

describe("честная фраза перед карточками", () => {
  const noticeOf = async (args: Record<string, unknown>) =>
    propertySelection("find_properties_by_place", await run(args), args)?.notice;

  it("только один у места — так и сказано, и в районе от модели тоже", async () => {
    expect(await noticeOf({ landmark: "вода насос" })).toBe("one-district");
    expect(await noticeOf({ landmark: "вода насос", districtName: "Исмоили Сомони" })).toBe("one-district");
    expect(propertyPlaceNoticeText("one-district", "ru")).toBe("Рядом только один, остальные в том же районе.");
  });

  it("ни одного у места — не называется «рядом»", async () => {
    expect(await noticeOf({ landmark: "Мехргон" })).toBe("none-district");
  });

  it("поиск по району без ориентира и ориентир-название района — без оговорки", async () => {
    expect(await noticeOf({ districtName: "Исмоили Сомони" })).toBeUndefined();
    expect(await noticeOf({ landmark: "Исмоили Сомони" })).toBeUndefined();
  });

  it("точка на карте: сначала в радиусе, затем названные без координат, дальние — ниже", async () => {
    const mine: string[] = [];
    mine.push(await make({ lat: 38.6101, lng: 68.7601, createdAt: new Date(2024, 0, 1), title: "ТОЧКАПОРЯДОК близко" }));
    mine.push(await make({ lat: 38.6190, lng: 68.7600, title: "дальше круга" }));
    const result = await searchPropertiesForStaff({ landmark: "ТОЧКАПОРЯДОК", minAreaSqm: AREA, maxAreaSqm: AREA, scope: "live" });
    expect(result.hits[0].property.id).toBe(mine[0]);
    expect(result.hits.map((h) => h.near)).toEqual(result.hits.map((h) => h.property.id === mine[0]));
    expect(await noticeOf({ landmark: "ТОЧКАПОРЯДОК" })).toBe(result.hits.length > 1 ? "one-farther" : undefined);
  });

  it("все фразы короткие, на двух языках, без цифр и ссылок", () => {
    const all = ["none-district", "none-farther", "one-district", "one-farther", "some-district", "some-farther", "outside-district", "corridor-missing"] as const;
    for (const notice of all) for (const lang of ["ru", "tg"] as const) {
      const text = propertyPlaceNoticeText(notice, lang);
      expect(text.length).toBeLessThanOrEqual(90);
      expect(text).not.toMatch(/\d|http/u);
    }
  });
});

describe("когда карточки не отвечают — только текст", () => {
  it.each([
    "найди у Ашана, кто продавец?", "а хозяин кто?", "инро кӣ мефурӯшад?", "соҳиби хона кист?",
    "как далеко они от Ашана?", "аз Ашан чанд метр аст?", "какие у Ашана удалённые?", "что в корзине у Ашана", "объектҳои нестшударо нишон деҳ",
  ])("«%s»", (question) => expect(cardsCannotAnswer(question)).toBe(true));
  it.each([
    "Скинь мне дома рядом с вода насос", "дома недалеко от Водонасоса", "квартира 60 квадратов у Ашана", "что продаётся у Ашана", "квартиры от собственника у Ашана", "дом от хозяина у Ашана", "квартира в удалённом районе",
  ])("«%s» — карточки", (question) => expect(cardsCannotAnswer(question)).toBe(false));
});
