import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
const state = vi.hoisted(() => ({ readOnly: false, payout: {} as Record<string, unknown> }));
const unpaid = { stage: "COMPLETED", version: 3, status: "UNPAID", currency: "TJS", exchangeRate: null, share: 1000, paid: 0, difference: null, realtorPayoutAt: null, realtorPayoutNote: null };
vi.mock("../lib/permissions", () => ({ useIsReadOnly: () => state.readOnly }));
vi.mock("./rh2/Rh2Sheet", () => ({ Rh2Sheet: ({ children }: { children: ReactNode }) => <section>{children}</section> }));
vi.mock("../hooks/useDealDocuments", () => ({
  useDealDocuments: () => ({ data: [{ id: "doc", kind: "OWNERSHIP", originalName: "Проверка.pdf", uploadedByName: "Сотрудник", uploadedAt: "2026-10-01T00:00:00Z" }], isLoading: false }),
  useUploadDealDocument: () => ({ isPending: false }),
  useDeleteDealDocument: () => ({ isPending: false, isError: false }),
  useDealPayoutStatus: () => ({ data: state.payout }),
  useDealPayout: () => ({ isPending: false }),
  useSettleDealPayout: () => ({ isPending: false }),
  useUndoDealPayout: () => ({ isPending: false }),
  useChangeDealCurrency: () => ({ isPending: false }),
}));
import { DealDocumentsModal } from "./DealDocumentsModal";
beforeEach(() => { state.readOnly = false; state.payout = unpaid; });
const render = (stage = "COMPLETED") => renderToStaticMarkup(<DealDocumentsModal dealId="deal" dealStage={stage} canPayout onClose={() => {}} />);
describe("read-only deal document view", () => {
  it("retains document downloads and payout state without upload, delete or payout mutation controls", () => {
    state.readOnly = true;
    const html = render();
    expect(html).toContain("Проверка.pdf");
    expect(html).toContain("Не выплачено, к выплате 1");
    for (const text of ["Удалить", "Добавить документ", 'type="file"', "Отметить выплаченной"]) expect(html).not.toContain(text);
  });
  it("retains existing permitted document and payout actions for editable profiles", () => {
    const html = render();
    for (const text of ["Удалить", "Добавить документ", 'type="file"', "Отметить выплаченной"]) expect(html).toContain(text);
  });
});

/** Деньги после закрытия (25.12.2026): разница после выплаты видна словами, и у каждой своё действие. */
describe("deal money after closing", () => {
  const paid = { ...unpaid, realtorPayoutAt: "2026-12-01T08:00:00Z", paid: 1000 };
  it.each([
    [{ status: "DUE_MORE", share: 1300, difference: 300 }, "должны ещё 300", "Доплатили агенту"],
    [{ status: "OVERPAID", share: 700, difference: 300 }, "переплата 300", "Агент вернул лишнее"],
    [{ status: "MUST_RETURN", stage: "CANCELLED", share: 0, difference: 1000 }, "агент должен вернуть 1", "Агент вернул выплату"],
  ])("%o", (over, text, button) => {
    state.payout = { ...paid, ...over };
    const html = render((over as { stage?: string }).stage);
    expect(html).toContain(text);
    expect(html).toContain(button);
    expect(html).not.toContain("Отметить выплаченной");
  });

  it("old mark without amount says so and offers no settlement", () => {
    state.payout = { ...paid, status: "AMOUNT_UNKNOWN", paid: null };
    const html = render();
    expect(html).toContain("сумма не записана");
    expect(html).toContain("Снять отметку");
    expect(html).not.toContain("Доплатили");
  });

  it("closed dollar deal without a rate asks for the rate, and only from those who manage money", () => {
    state.payout = { ...unpaid, currency: "USD" };
    expect(render()).toContain("Записать курс");
    state.readOnly = true;
    expect(render()).not.toContain("Записать курс");
  });
});
