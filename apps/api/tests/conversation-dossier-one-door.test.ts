import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * СТОРОЖ: ДОСЬЕ ЧАТА — ОДНОЙ ДВЕРЬЮ (24.12.2026, поток N2).
 *
 * Баг-класс: новый путь создания чата забыл досье (ФАКТ, прод: 1 123 чата ядра без досье — досье заводил только старый
 * путь), а прямая запись `BotConversation.contactProfileId` посреди хода поднимает ревизию привязки (триггер
 * customer_native_revisions) — и ответ клиенту удерживается. Поэтому:
 *  1. чат создаётся только в lib/customerConversationScope.ts (вставка несёт досье) и архивом YouTube (не человек);
 *  2. привязку досье к ЖИВОМУ чату пишет только lib/conversationDossier.ts (под замком, без открытого хода);
 *     исключения — действия человека: слияние досье (lib/contactProfiles.ts) и ручная привязка к карточке
 *     (lib/conversationClientLink.ts; передаёт `data` переменной, поэтому здесь не видна — не добавлять новых таких);
 *  3. воркер ядра ставит задание досье после хода.
 */
const SRC = join(import.meta.dirname, "..", "src");
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === "generated" ? [] : files(path);
  return entry.name.endsWith(".ts") ? [path] : [];
});
const rel = (path: string) => relative(SRC, path).split(sep).join("/");
const sources = files(SRC).map(path => ({ file: rel(path), text: readFileSync(path, "utf8") }));

/** Аргумент вызова со сбалансированными скобками, начиная с открывающей. */
function callArgument(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

/** Места записи BotConversation через Prisma: вид вызова и текст аргумента. */
function botConversationWrites(text: string): Array<{ kind: string; argument: string }> {
  const found: Array<{ kind: string; argument: string }> = [];
  const re = /botConversation\s*\.\s*(update|updateMany|upsert|create|createMany)\s*\(/g;
  for (let m = re.exec(text); m; m = re.exec(text)) found.push({ kind: m[1]!, argument: callArgument(text, m.index + m[0].length - 1) });
  return found;
}
/** Запись досье в аргументе: `contactProfileId: <значение>` (не `select … true`) или сокращённое `contactProfileId,`. */
const writesProfile = (argument: string) => /contactProfileId\s*:(?!\s*true\b)|[{,]\s*contactProfileId\s*[,}]/.test(argument);

const PROFILE_WRITERS = new Set(["lib/conversationDossier.ts", "lib/contactProfiles.ts"]);

describe("досье чата — одна дверь", () => {
  it("сам сторож ловит запись привязки и сокращённую запись, но не чтение", () => {
    const bad = `await prisma.botConversation.update({ where: { id }, data: { contactProfileId: profileId } });`;
    const short = `await tx.botConversation.update({ where: { id }, data: { name, contactProfileId } });`;
    const read = `await prisma.botConversation.update({ where: { id }, data: { name }, select: { contactProfileId: true } });`;
    expect(botConversationWrites(bad).some(w => writesProfile(w.argument))).toBe(true);
    expect(botConversationWrites(short).some(w => writesProfile(w.argument))).toBe(true);
    expect(botConversationWrites(read).some(w => writesProfile(w.argument))).toBe(false);
  });

  it("привязку досье к чату пишет только lib/conversationDossier.ts (и слияние досье — действие человека)", () => {
    const offenders = sources.flatMap(({ file, text }) => botConversationWrites(text)
      .filter(write => writesProfile(write.argument) && !PROFILE_WRITERS.has(file)).map(write => `${file}: ${write.kind}`));
    const rawUpdates = sources.filter(({ file, text }) => !PROFILE_WRITERS.has(file) &&
      /UPDATE\s+"BotConversation"[^`]*"contactProfileId"\s*=/.test(text)).map(({ file }) => file);
    expect([...offenders, ...rawUpdates]).toEqual([]);
  });

  it("чат создаётся только дверью области (вставка с досье) и архивом YouTube", () => {
    const ormCreates = sources.flatMap(({ file, text }) => botConversationWrites(text)
      .filter(write => write.kind === "create" || write.kind === "createMany" || write.kind === "upsert").map(() => file));
    expect(ormCreates).toEqual(["messengers/conversationStore.ts"]);
    expect(sources.find(s => s.file === "messengers/conversationStore.ts")!.text).toMatch(/botConversation\.create\(\{[^}]*\n?\s*data: \{ channel: "YOUTUBE"/);
    const sqlInserts = sources.filter(({ text }) => /INSERT\s+INTO\s+"BotConversation"/.test(text)).map(({ file }) => file);
    expect(sqlInserts).toEqual(["lib/customerConversationScope.ts"]);
    const scope = sources.find(s => s.file === "lib/customerConversationScope.ts")!.text;
    expect(scope).toMatch(/INSERT INTO "BotConversation" \([^)]*"contactProfileId"/);
    expect(scope).toContain("profileForNewConversation(");
  });

  it("воркер ядра ставит досье после хода; старый путь и старый добор привязывают через дверь", () => {
    expect(sources.find(s => s.file === "lib/customerDmCoreContext.ts")!.text).toMatch(/scheduleConversationDossier\(ticket\.conversationId\)/);
    expect(sources.find(s => s.file === "messengers/conversationStore.ts")!.text).toContain("linkConversationProfile(conversation.id");
    expect(sources.find(s => s.file === "lib/contactProfileBackfill.ts")!.text).toContain("linkConversationProfile(row.id");
  });
});
