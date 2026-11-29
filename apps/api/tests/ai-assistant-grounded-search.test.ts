import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Google Search grounding (23.08.2026, пункт 4 очереди ИИ) — справочные вопросы о
 * рынке/законах/налогах/ипотеке Таджикистана, которые раньше падали в OFF_TOPIC,
 * 29.11.2026: поиск включён обратно под денежный предел (резерв 5 запросов по 14 $/1000
 * до вызова, доплата за лишние после; moneyPolicy.groundedReservation).
 *
 * С 31.10.2026 (пачка П1 задача 1.3) отдельного классификатора нет: справочный
 * путь — инструмент web_reference; при включённом тумблере он объявляется, а отказ «не по теме» — правило системного промта. Поэтому
 * тест проверяет маршрутизацию по тому, ЧТО уходит модели (есть ли web_reference в
 * списке инструментов) и что происходит, когда модель его зовёт.
 *
 * geminiClient мокается целиком (сеть к Google в тестах не бьём — тот же приём,
 * что и в ai-assistant-tools.test.ts), ключи — подменой resolveGeminiRuntime, а
 * Settings.groundedSearchEnabled — реальная строка в базе: тумблер выключен по
 * умолчанию, и это тоже часть проверяемого поведения, а не деталь мока.
 */

const callGemini = vi.fn();
const callGeminiTools = vi.fn();
const callGeminiGrounded = vi.fn();
vi.mock("../src/ai/geminiClient.js", () => ({
  resolveGeminiKey: vi.fn(),
  callGemini,
  callGeminiTools,
  callGeminiGrounded,
}));
vi.mock("../src/ai/geminiSettings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiSettings.js")>()),
  resolveGeminiRuntime: async () => ({
    keys: ["fake-gemini-key"],
    model: "gemini-test",
    fallbackModels: [],
    transcribeModels: [],
    imageModel: "unused",
    liteModel: "",
    explicitCaching: false,
  }),
}));

const { prisma } = await import("../src/db.js");
const { runAssistant, OFF_TOPIC_REPLY } = await import("../src/ai/assistant.js");
const { resetGroundedGuard, GROUNDED_MAX_PER_HOUR, GROUNDED_HOURLY_LIMIT_REPLY } = await import("../src/ai/assistant/groundedGuard.js");
const { resetAssistantRuntimeCache } = await import("../src/ai/assistant/runtime.js");

const actor = {
  id: "grounded-search-test-actor",
  role: "AGENT",
  canViewAllClients: false,
  canViewPhone: false,
  canViewReports: false,
  canViewFinance: false,
  canViewAllDeals: false,
};

let savedToggle: boolean;

beforeAll(async () => {
  const settings = await prisma.settings.upsert({
    where: { id: "singleton" },
    update: {},
    create: { id: "singleton" },
  });
  savedToggle = settings.groundedSearchEnabled;
});

afterAll(async () => {
  await prisma.settings.update({ where: { id: "singleton" }, data: { groundedSearchEnabled: savedToggle } });
  resetAssistantRuntimeCache();
  await prisma.$disconnect();
});

async function setGrounded(on: boolean) {
  resetGroundedGuard();
  await prisma.settings.update({ where: { id: "singleton" }, data: { groundedSearchEnabled: on } });
  // Настройки помощника кэшируются на 15 с — тест переключает тумблер и сразу проверяет.
  resetAssistantRuntimeCache();
  callGemini.mockReset();
  callGeminiTools.mockReset();
  callGeminiGrounded.mockReset();
}

/** Ход модели, просящий справочный поиск. */
function referenceTurn(query: string) {
  const call = { name: "web_reference", args: { query } };
  return { text: "", calls: [call], modelParts: [{ functionCall: call }], tokens: 7 };
}

function declaredToolNames(): string[] {
  const params = callGeminiTools.mock.calls[0][0] as { tools: { name: string }[] };
  return params.tools.map((t) => t.name);
}

describe("классификатора нет — на вопрос один вызов модели", () => {
  it("ответ модели идёт сразу, отдельного вызова-классификатора (callGemini) нет", async () => {
    await setGrounded(false);
    callGeminiTools.mockResolvedValue({ text: "Готово.", calls: [], modelParts: [{ text: "Готово." }], tokens: 3 });

    const reply = await runAssistant([{ role: "user", content: "Сколько у меня клиентов?" }], actor);

    expect(reply).toBe("Готово.");
    expect(callGemini).not.toHaveBeenCalled();
    expect(callGeminiTools).toHaveBeenCalledTimes(1);
  });
});

describe("тумблер Settings.groundedSearchEnabled — выключен по умолчанию", () => {
  it("web_reference модели не объявляется — справочный вопрос получает прежний отказ, поиск не зовём", async () => {
    await setGrounded(false);
    // Правило промта: без web_reference справочный вопрос — «не по работе в CRM».
    callGeminiTools.mockResolvedValue({ text: OFF_TOPIC_REPLY, calls: [], modelParts: [{ text: OFF_TOPIC_REPLY }], tokens: 3 });

    const reply = await runAssistant(
      [{ role: "user", content: "Какой налог при продаже квартиры в Таджикистане?" }],
      actor
    );

    expect(declaredToolNames()).not.toContain("web_reference");
    expect(reply).toBe(OFF_TOPIC_REPLY);
    expect(callGeminiGrounded).not.toHaveBeenCalled();
  });

  it("модель выдумала web_reference при выключенном тумблере — отказ без похода в поиск", async () => {
    await setGrounded(false);
    callGeminiTools.mockResolvedValue(referenceTurn("налог при продаже квартиры"));

    const reply = await runAssistant([{ role: "user", content: "Какой налог при продаже квартиры?" }], actor);

    expect(reply).toBe(OFF_TOPIC_REPLY);
    expect(callGeminiGrounded).not.toHaveBeenCalled();
  });
});

describe("включённый тумблер: справочный поиск работает (29.11.2026)", () => {
  it("web_reference объявляется модели, ответ поиска уходит с источниками без второго раунда", async () => {
    await setGrounded(true);
    const question = "Какой налог при продаже квартиры в Таджикистане?";
    callGeminiTools.mockResolvedValue(referenceTurn(question));
    callGeminiGrounded.mockResolvedValue({ text: "Налог 13%.", sources: [{ url: "https://example.tj/a", title: "Закон" }], searchQueries: 2 });

    const reply = await runAssistant([{ role: "user", content: question }], actor);

    expect(declaredToolNames()).toContain("web_reference");
    expect(callGeminiTools).toHaveBeenCalledTimes(1);
    expect(callGeminiGrounded).toHaveBeenCalledTimes(1);
    expect(reply).toContain("Налог 13%.");
    expect(reply).toContain("https://example.tj/a");
  });

  it("запросов больше резерва: доплата идёт в кошелёк хода", async () => {
    await setGrounded(true);
    callGeminiTools.mockResolvedValue(referenceTurn("ставки по ипотеке"));
    callGeminiGrounded.mockResolvedValue({ text: "Ставки.", sources: [{ url: "https://example.tj/b" }], searchQueries: 8 });
    const charge = vi.fn(async () => {});

    await runAssistant([{ role: "user", content: "ставки по ипотеке" }], actor, { moneyWallet: { reserve: async () => {}, charge } } as never);

    expect(charge).toHaveBeenCalledWith(3 * 14_000);
  });

  it("нехватка денег на доплату не отменяет уже полученный ответ", async () => {
    await setGrounded(true);
    callGeminiTools.mockResolvedValue(referenceTurn("ставки по ипотеке"));
    callGeminiGrounded.mockResolvedValue({ text: "Ставки.", sources: [{ url: "https://example.tj/b" }], searchQueries: 9 });
    const charge = vi.fn(async () => { throw new Error("база"); });

    const reply = await runAssistant([{ role: "user", content: "ставки" }], actor, { moneyWallet: { reserve: async () => {}, charge } } as never);

    expect(reply).toContain("Ставки.");
  });

  it("актору с скрытым web_reference (группа) инструмент не объявляется и вызов отклоняется", async () => {
    await setGrounded(true);
    const hidden = { ...actor, hiddenTools: new Set(["web_reference"]) };
    callGeminiTools.mockResolvedValue(referenceTurn("налог"));

    const reply = await runAssistant([{ role: "user", content: "налог?" }], hidden);

    expect(declaredToolNames()).not.toContain("web_reference");
    expect(reply).toBe(OFF_TOPIC_REPLY);
    expect(callGeminiGrounded).not.toHaveBeenCalled();
  });
});

describe("защита от зацикливания поиска (29.11.2026)", () => {
  it("тот же вопрос второй раз — из кэша, платный поиск не повторяется", async () => {
    await setGrounded(true);
    callGeminiTools.mockResolvedValue(referenceTurn("курс доллара в Душанбе"));
    callGeminiGrounded.mockResolvedValue({ text: "Курс 10,9.", sources: [{ url: "https://example.tj/k" }], searchQueries: 1 });

    const first = await runAssistant([{ role: "user", content: "курс доллара" }], actor);
    const second = await runAssistant([{ role: "user", content: "Курс доллара?" }], actor);

    expect(callGeminiGrounded).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it("больше N поисков в час — вежливый отказ без похода в Google", async () => {
    await setGrounded(true);
    callGeminiGrounded.mockResolvedValue({ text: "Ответ.", sources: [{ url: "https://example.tj/x" }], searchQueries: 1 });
    for (let i = 0; i < GROUNDED_MAX_PER_HOUR; i++) {
      callGeminiTools.mockResolvedValue(referenceTurn(`вопрос номер ${i}`));
      await runAssistant([{ role: "user", content: `вопрос номер ${i}` }], { ...actor, id: `grounded-actor-${i}` });
    }
    callGeminiTools.mockResolvedValue(referenceTurn("совсем новый вопрос"));
    const reply = await runAssistant([{ role: "user", content: "совсем новый вопрос" }], { ...actor, id: "grounded-actor-new" });

    expect(callGeminiGrounded).toHaveBeenCalledTimes(GROUNDED_MAX_PER_HOUR);
    expect(reply).toBe(GROUNDED_HOURLY_LIMIT_REPLY);
  });

  it("погода и политика — отказ до платного поиска, даже если модель позвала web_reference", async () => {
    await setGrounded(true);
    callGeminiTools.mockResolvedValue(referenceTurn("погода в Душанбе завтра"));
    const reply = await runAssistant([{ role: "user", content: "какая погода завтра" }], actor);
    expect(reply).toBe(OFF_TOPIC_REPLY);
    expect(callGeminiGrounded).not.toHaveBeenCalled();
  });

  it("поиск не ответил — слот часа возвращается", async () => {
    await setGrounded(true);
    callGeminiTools.mockResolvedValue(referenceTurn("налог на продажу"));
    callGeminiGrounded.mockResolvedValue(null);
    for (let i = 0; i < 12; i++) await runAssistant([{ role: "user", content: `налог на продажу ${i}` }], actor);
    callGeminiGrounded.mockResolvedValue({ text: "13%.", sources: [{ url: "https://example.tj/t" }], searchQueries: 1 });
    const reply = await runAssistant([{ role: "user", content: "налог на продажу" }], actor);
    expect(reply).toContain("13%.");
  });

  it("подсказка учит, когда искать: свежие факты вне базы, не данные CRM, один раз", async () => {
    await setGrounded(true);
    callGeminiTools.mockResolvedValue({ text: "ок", calls: [], modelParts: [{ text: "ок" }], tokens: 1 });
    await runAssistant([{ role: "user", content: "привет" }], actor);
    const params = callGeminiTools.mock.calls[0][0] as { system: string };
    expect(params.system).toContain("курс валют");
    expect(params.system).toContain("ОДИН раз");
    expect(params.system).toContain("НЕ ищи");
    expect(params.system).toContain("Погоду, политику");
  });
});

describe("справочный путь не расширяет отказ «не по теме» на всё подряд", () => {
  it("погода остаётся OFF_TOPIC_REPLY даже при включённом тумблере — grounded-поиск не зовём", async () => {
    await setGrounded(true);
    callGeminiTools.mockResolvedValue({ text: OFF_TOPIC_REPLY, calls: [], modelParts: [{ text: OFF_TOPIC_REPLY }], tokens: 3 });

    const reply = await runAssistant([{ role: "user", content: "Какая погода в Душанбе?" }], actor);

    expect(reply).toBe(OFF_TOPIC_REPLY);
    expect(callGeminiGrounded).not.toHaveBeenCalled();
  });

  it("правило «не по теме» и текст отказа — в системном промте, раз классификатора больше нет", async () => {
    await setGrounded(true);
    callGeminiTools.mockResolvedValue({ text: OFF_TOPIC_REPLY, calls: [], modelParts: [{ text: OFF_TOPIC_REPLY }], tokens: 3 });

    await runAssistant([{ role: "user", content: "Расскажи анекдот" }], actor);

    const params = callGeminiTools.mock.calls[0][0] as { system: string };
    expect(params.system).toContain(OFF_TOPIC_REPLY);
    expect(params.system).toContain("web_reference");
  });
});
