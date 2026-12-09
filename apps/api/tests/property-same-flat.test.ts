import { describe, expect, it } from "vitest";
import { sameFlatParams } from "../src/lib/propertySameFlat.js";

const base = { rooms: 2, totalFloors: 9, type: "APARTMENT", marketType: "SECONDARY", ownerContact: "+992 93 111 22 33" };

describe("sameFlatParams — соседние квартиры не дубль (09.12.2026)", () => {
  it("всё совпало → дубль", () => {
    expect(sameFlatParams(base, { ...base })).toBe(true);
  });
  it("другое число комнат → не дубль", () => {
    expect(sameFlatParams(base, { ...base, rooms: 3 })).toBe(false);
  });
  it("другой владелец (два полных номера) → не дубль", () => {
    expect(sameFlatParams(base, { ...base, ownerContact: "+992 93 999 88 77" })).toBe(false);
  });
  it("тот же номер в другой записи → дубль", () => {
    expect(sameFlatParams(base, { ...base, ownerContact: "93-111-22-33" })).toBe(true);
  });
  it("не заданное у одной стороны не мешает", () => {
    expect(sameFlatParams(base, { type: "APARTMENT" })).toBe(true);
  });
});
