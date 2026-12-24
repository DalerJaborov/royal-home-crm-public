/**
 * ДОЗВОН ДО НОВОГО КЛИЕНТА, ПУНКТ E (24.12.2026): клиент напоминает о себе, а обещанного звонка не было
 * (задача «Дозвониться» просрочена — lib/mustReach.ts::mustReachPromiseOverdue → ctx.reachOverdue, lib/operatorTurn.ts).
 * Бот второй раз пустое обещание не повторяет, агенту и руководству — один сигнал существующим путём «обещали связаться».
 * Живые слова с прода: «тамоз нагирифт», «тамос нагирифтед», «никто не позвонил».
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/ai/guardMetrics.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/guardMetrics.js")>()), guardFired: vi.fn() }));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/systemError.js")>()), logSystemError: vi.fn() }));

const { decide, initialOperatorState } = await import("../src/ai/operator/decide.js");
const { understandFallback } = await import("../src/ai/operator/understand.js");
const { renderOperatorReply } = await import("../src/ai/operator/phrases.js");
type Ctx = import("../src/ai/operator/types.js").OperatorContext;
type State = import("../src/ai/operator/types.js").OperatorState;

const ctx = (over: Partial<Ctx> = {}): Ctx => ({
  channel: "WHATSAPP", phoneKnown: true, leadExists: true, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "сегодня с 09:30", tg: "имрӯз аз соати 09:30" }, recruiterPath: true, ad: { topic: "seller", propertyId: null }, focus: null,
  callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2, vacancies: { open: [], contactPhone: null },
  brandName: "Royal Home", officePhone: "+992 00 000 00 02", sellerCommissionPercent: 2, outOfArea: false, ...over,
});
const leadState = (language: "ru" | "tg"): State => ({ ...initialOperatorState(), leadAccepted: true, step: "done", language, role: "seller" });
function turn(c: Ctx, text: string, language: "ru" | "tg") {
  const state = leadState(language);
  const u = understandFallback({ current: text, recent: [] }, state, c);
  const d = decide(state, u, c);
  return { d, text: renderOperatorReply(d.steps, d.language) };
}

describe("E: напоминание клиента при невыполненном обещании звонка", () => {
  it.each([
    ["Тамоз нагирифт", "tg"],
    ["Ҳанӯз тамос нагирифтед", "tg"],
    ["Никто не позвонил", "ru"],
    ["Когда позвоните? Уже второй день жду", "ru"],
  ] as const)("«%s»: без нового обещания, один сигнал «обещали связаться»", (text, language) => {
    const t = turn(ctx({ reachOverdue: true }), text, language);
    expect(t.text).not.toMatch(/свяж|позвонит|тамос\s+мегиранд|занг\s+мезан/iu);
    // Один сигнал агенту с копией руководству: «обещали связаться» или, если слова звучат жалобой, «жалоба» — у обоих
    // путь lib/clientWaitingAlert.ts один (агент + руководство, ночью тревога руководству не будит).
    const signals = t.d.actions.filter((a) => a.type === "call_staff");
    expect(signals).toHaveLength(1);
    expect(["promise_unkept", "complaint"]).toContain((signals[0] as { reason?: string }).reason);
  });

  it("сотрудник сам сейчас пишет в переписке — обещание уже исполняется, сигнала нет", () => {
    const t = turn(ctx({ reachOverdue: true, staffActive: true }), "Никто не позвонил", "ru");
    expect(t.d.actions.some((a) => a.type === "call_staff" && a.reason === "promise_unkept")).toBe(false);
  });
  it.each([
    ["Когда мне позвонят?", "ru"],
    ["Кай занг мезанед?", "tg"],
  ] as const)("спокойный вопрос «%s» при просрочке: звонок второй раз не обещан, один сигнал «обещали связаться»", (text, language) => {
    const t = turn(ctx({ reachOverdue: true }), text, language);
    expect(t.text).not.toMatch(/свяж|позвонит|тамос\s+мегиранд|занг\s+мезан/iu);
    expect(t.d.actions.filter((a) => a.type === "call_staff")).toEqual([{ type: "call_staff", reason: "promise_unkept" }]);
  });

  it.each([
    ["Ок", "ru"],
    ["Спасибо", "ru"],
    ["Рахмат", "tg"],
    ["А документы на квартиру готовы?", "ru"],
  ] as const)("«%s» при просрочке — не напоминание: руководство не зовём (ревью 24.12, п.4)", (text, language) => {
    const t = turn(ctx({ reachOverdue: true }), text, language);
    expect(t.d.actions.some((a) => a.type === "call_staff")).toBe(false);
    expect(t.text).not.toMatch(/позвонит|тамос\s+мегиранд|занг\s+мезан/iu);
  });
});
