import { describe, expect, it } from "vitest";
import { cabinetDay, mergeGroupSpend, type GroupSpend } from "../src/lib/ads/reelsAutoBoostSpend.js";

/** Память трат: внутри суток и месяца кабинета потраченное не уменьшается (25.12.2026). */

const prev: GroupSpend = { day: "2026-12-25", month: "2026-12", today: 5, monthTotal: 50 };

describe("траты группы", () => {
  it("сутки кабинета — по его поясу; неизвестный пояс не роняет проход", () => {
    const at = new Date("2026-12-31T20:30:00Z");
    expect(cabinetDay(at, "Asia/Dushanbe")).toBe("2027-01-01");
    expect(cabinetDay(at, "America/Los_Angeles")).toBe("2026-12-31");
    expect(cabinetDay(at, "Нет/Такого")).toBe("2026-12-31");
    expect(cabinetDay(at, null)).toBe("2026-12-31");
  });

  it("выросло — берём новое; пустой список в те же сутки — прежнее и «недочитано»", () => {
    expect(mergeGroupSpend(prev, { today: 6, month: 51 }, "2026-12-25")).toMatchObject({ spend: { today: 6, monthTotal: 51 }, dropped: false });
    expect(mergeGroupSpend(prev, { today: 0, month: 0 }, "2026-12-25")).toMatchObject({ spend: { today: 5, monthTotal: 50 }, dropped: true });
  });

  it("меньшая непустая сумма: два чтения держим прежнюю, третье подряд принимаем; рост сбрасывает счёт", () => {
    const start = { todayStart: "2026-12-25", monthStart: "2026-12-01" };
    const read = (from: GroupSpend, today: number, month: number) => mergeGroupSpend(from, { today, month, ...start }, "2026-12-25");
    const one = read(prev, 4, 48);
    const two = read(one.spend, 4, 48);
    expect([one, two].map((r) => [r.spend.today, r.spend.monthTotal, r.dropped])).toEqual([[5, 50, false], [5, 50, false]]);
    expect(read(two.spend, 4, 48)).toMatchObject({ spend: { today: 4, monthTotal: 48 }, dropped: false });
    expect(read(read(two.spend, 6, 51).spend, 4, 48).spend).toMatchObject({ today: 6, monthTotal: 51 });
  });

  it("новые сутки обнуляют день, но не месяц; новый месяц обнуляет оба", () => {
    expect(mergeGroupSpend(prev, { today: 0, month: 50 }, "2026-12-26")).toMatchObject({ spend: { today: 0, monthTotal: 50 }, dropped: false });
    expect(mergeGroupSpend(prev, { today: 0, month: 0 }, "2026-12-26").dropped).toBe(true);
    expect(mergeGroupSpend(prev, { today: 0, month: 0 }, "2027-01-01")).toMatchObject({ spend: { today: 0, monthTotal: 0 }, dropped: false });
  });

  it("дату назвала Meta — верим ей, а не своим часам", () => {
    const read = { today: 1, month: 1, todayStart: "2027-01-01", monthStart: "2027-01-01" };
    expect(mergeGroupSpend(prev, read, "2026-12-31")).toMatchObject({ spend: { day: "2027-01-01", month: "2027-01", today: 1 }, dropped: false });
  });
});
