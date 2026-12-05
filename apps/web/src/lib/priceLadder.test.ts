import { describe, expect, it } from "vitest";
import { changedLadderSteps } from "./priceLadder";
import { nonBlank } from "./nonBlank";

describe("changedLadderSteps", () => {
  it("оставляет только ступени, где число клиентов изменилось", () => {
    const steps = [{ total: 3 }, { total: 3 }, { total: 5 }, { total: 5 }, { total: 6 }];
    expect(changedLadderSteps(3, steps)).toEqual([{ total: 5 }, { total: 6 }]);
  });
  it("если ничего не изменилось, пусто", () => {
    expect(changedLadderSteps(2, [{ total: 2 }, { total: 2 }])).toEqual([]);
  });
});

describe("nonBlank", () => {
  it("выкидывает пустые и пробельные строки", () => {
    expect(nonBlank(["a", "", "  ", null, undefined, "b"])).toEqual(["a", "b"]);
    expect(nonBlank(undefined)).toEqual([]);
  });
});
