import { describe, expect, it } from "vitest";
import {
  GROUNDED_SYSTEM_PROMPT,
  GROUNDED_SOURCES_MAX,
  GROUNDED_TEXT_MAX_CHARS,
  clampGroundedText,
  formatGroundedReply,
  sourceLabel,
  uniqueSourceLabels,
} from "../src/ai/assistant/groundedReply.js";

const REDIRECT = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQHteC2amo5LI8AZAXUF0JJZdcUHM-VwxyL7rlUG3DjSl9mRHtXVD9JQS1bF6";

function result(text: string, sources: Array<{ url: string; title?: string }>) {
  return { text, sources, searchQueries: 1 } as Parameters<typeof formatGroundedReply>[0];
}

describe("справочный ответ Шабнам: источники без служебных ссылок (06.12.2026)", () => {
  it("в ответе нет ссылки-переадресации Google, только названия сайтов", () => {
    const out = formatGroundedReply(
      result("Закон о долевом строительстве изменили.", [
        { url: `${REDIRECT}A`, title: "continent-online.com" },
        { url: `${REDIRECT}B`, title: "spinform.ru" },
      ]),
    );
    expect(out).not.toMatch(/vertexaisearch|https?:\/\//u);
    expect(out).toContain("Источники: continent-online.com, spinform.ru");
  });

  it("один сайт с разными ссылками показан один раз, всего не больше трёх", () => {
    const out = formatGroundedReply(
      result("Ответ.", [
        { url: `${REDIRECT}1`, title: "spinform.ru" },
        { url: `${REDIRECT}2`, title: "spinform.ru" },
        { url: `${REDIRECT}3`, title: "SpinForm.ru" },
        { url: `${REDIRECT}4`, title: "a.tj" },
        { url: `${REDIRECT}5`, title: "b.tj" },
        { url: `${REDIRECT}6`, title: "c.tj" },
        { url: `${REDIRECT}7`, title: "d.tj" },
      ]),
    );
    expect(out.match(/spinform\.ru/giu)).toHaveLength(1);
    const labels = out.split("Источники: ")[1]!.split(", ");
    expect(labels).toHaveLength(GROUNDED_SOURCES_MAX);
  });

  it("без названия берётся домен обычной ссылки; служебная ссылка без названия не показывается", () => {
    expect(sourceLabel({ url: "https://www.adlia.tj/show.php?id=1" })).toBe("adlia.tj");
    expect(sourceLabel({ url: REDIRECT })).toBeNull();
    expect(uniqueSourceLabels([{ url: REDIRECT }])).toEqual([]);
  });

  it("нет ни одного источника — говорим об этом прямо; на таджикском тоже", () => {
    expect(formatGroundedReply(result("Текст.", []))).toContain("Источники не приложены");
    expect(formatGroundedReply(result("Матн.", []), true)).toContain("манбаъҳоро");
    expect(formatGroundedReply(result("Матн.", [{ url: REDIRECT, title: "adlia.tj" }]), true)).toContain("Манбаъҳо: adlia.tj");
  });

  it("длинный ответ обрезается по границе предложения, номер закона не рвётся", () => {
    const sentence = "Согласно Закону № 2241 изменили порядок расчётов при долевом строительстве жилья. ";
    const long = sentence.repeat(30);
    const out = clampGroundedText(long);
    expect(out.length).toBeLessThanOrEqual(GROUNDED_TEXT_MAX_CHARS);
    expect(out.endsWith("жилья.")).toBe(true);
    expect(clampGroundedText("Коротко.")).toBe("Коротко.");
  });

  it("точка после «№ 2241.» и «п.» не считается концом предложения", () => {
    const text = `${"Слово ".repeat(150)}по Закону № 2241. Дальше ещё много текста ${"слов ".repeat(200)}`;
    const out = clampGroundedText(text);
    expect(out.length).toBeLessThanOrEqual(GROUNDED_TEXT_MAX_CHARS);
    expect(out).not.toMatch(/№ \d+$/u);
  });
});

describe("промпт справочного ответа дошёл целиком (06.12.2026: пропавший «+» обрезал его)", () => {
  it("в нём есть все правила: коротко, номера законов дословно, без ссылок, без markdown", () => {
    expect(GROUNDED_SYSTEM_PROMPT).toContain("без markdown-разметки");
    expect(GROUNDED_SYSTEM_PROMPT).toContain("5–6 коротких предложений");
    expect(GROUNDED_SYSTEM_PROMPT).toContain("дословно");
    expect(GROUNDED_SYSTEM_PROMPT).toContain("ссылки в текст не вставляй");
    expect(GROUNDED_SYSTEM_PROMPT.endsWith("приложатся сами.")).toBe(true);
  });
});
