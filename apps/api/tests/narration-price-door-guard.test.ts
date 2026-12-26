import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * ОДНА ДВЕРЬ «ЦЕНА В ГОЛОСЕ = ЦЕНА КАРТОЧКИ» (26.12.2026, №211, 253, 268: ролик назвал одну цену, карточка и сайт — другую).
 * 1) Сверять цену текста озвучки умеет только lib/propertyNarration.ts (narrationVoicePriceBlock / narrationScriptError).
 * 2) Каждая функция, которая отдаёт ролик объекта в сеть, спрашивает clipVoicePriceProblem.
 * 3) Нового места, зовущего низкоуровневую отправку видео, без записи в список ниже не появляется.
 */
const SRC = path.resolve(import.meta.dirname, "../src");
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
const strip = (code: string) => code.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
const sources = files(SRC).map((f) => ({ name: path.relative(SRC, f).replaceAll("\\", "/"), code: strip(fs.readFileSync(f, "utf8")) }));
/** Тело функции верхнего уровня: от объявления до следующего объявления верхнего уровня. */
function body(file: string, fn: string): string {
  const code = sources.find((s) => s.name === file)!.code;
  const start = code.search(new RegExp(`^(export )?(async )?function ${fn}\\(`, "mu"));
  expect(start, `${file}: нет функции ${fn}`).toBeGreaterThanOrEqual(0);
  const rest = code.slice(start + 10);
  const next = rest.search(/^(export )?(async )?(function|const|type|class) /mu);
  return next < 0 ? rest : rest.slice(0, next);
}

describe("сторож: цена в голосе", () => {
  it("цену текста озвучки сверяет одна дверь", () => {
    const users = sources.filter((s) => /\b(narrationCurrencyError|narrationSpokenPrice)\(/u.test(s.code)).map((s) => s.name);
    expect(users).toEqual(["lib/propertyNarration.ts"]);
  });
  it.each([
    ["lib/narrationAutoFlow.ts", "approveNarrationVersionIn"], ["lib/narrationAutoFlow.ts", "remixWanted"], ["lib/narrationAutoFlow.ts", "sendNarrationToMontajer"],
  ])("%s::%s спрашивает narrationVoicePriceBlock", (file, fn) => expect(body(file, fn)).toMatch(/narrationVoicePriceBlock\(/u));
  it.each([
    ["lib/socialPublish.ts", "publishApprovedPost"], ["lib/instagramStories.ts", "publishPropertyInstagramStories"], ["lib/instagramStories.ts", "publishCardVideoStory"],
    ["lib/videoHandoff.ts", "publishHandoffNow"], ["lib/videoHandoff.ts", "blockWrongVoicePriceBeforePublish"],
  ])("%s::%s не отдаёт в сеть ролик с чужой ценой", (file, fn) => expect(body(file, fn)).toMatch(/clipVoicePriceProblem\(/u));
  it("задание публикации и дозревшие контейнеры Instagram проверяют голос", () => {
    expect(sources.find((s) => s.name === "jobs/videoHandoffPublish.ts")!.code).toMatch(/blockWrongVoicePriceBeforePublish\(/u);
    expect(sources.find((s) => s.name === "lib/instagramPendingContainers.ts")!.code).toMatch(/clipVoicePriceProblem\(/u);
  });
  it("видео в сеть отдают только проверенные модули", () => {
    const users = sources.filter((s) => /\b(publishInstagramReel|publishInstagramStory|publishFacebookVideo|publishFacebookReel|publishFacebookStoryVideo|publishYouTubeShort|publishTikTokVideo|publishThreadsVideo)\(/u.test(s.code)).map((s) => s.name).sort();
    expect(users).toEqual(["lib/instagramStories.ts", "lib/socialPublish.ts"]);
  });
});
