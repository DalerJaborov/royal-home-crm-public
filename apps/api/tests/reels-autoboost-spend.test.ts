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

  it("Meta вычла копейки за недействительные клики — большая сумма остаётся, но это не обрыв", () => {
    expect(mergeGroupSpend(prev, { today: 4.97, month: 49.6 }, "2026-12-25")).toMatchObject({ spend: { today: 5, monthTotal: 50 }, dropped: false });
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
