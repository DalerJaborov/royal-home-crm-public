import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * СТОРОЖ: ДОСЬЕ ЧАТА — ОДНОЙ ДВЕРЬЮ (24.12.2026, поток N2; ревью: «привязка к существующему чату стирает память бота»).
 *
 * Баг-класс 1: новый путь создания чата забыл досье (ФАКТ, прод: 1 123 чата ядра без досье).
 * Баг-класс 2: смена `BotConversation.contactProfileId` у СУЩЕСТВУЮЩЕГО чата поднимает ревизию привязки (триггер
 * customer_native_revisions), а ревизия сверяется и для прошлых реплик бота, выбора «второй», перезвона, имени и продолжения
 * заявки — бот теряет историю. Поэтому:
 *  1. ссылку существующего чата не пишет никто, кроме слияния досье (lib/contactProfiles.ts — действие человека; без
 *     перепривязки чат со ссылкой на надгробие молчит навсегда). Ручная привязка к карточке (lib/conversationClientLink.ts)
 *     передаёт `data` переменной — отдельная проверка ниже: ссылка меняется только вместе с самим клиентом;
 *  2. чат создаётся только дверью области (вставка несёт ГОТОВЫЙ id, проверенный «не слито» под FOR SHARE) и архивом YouTube;
 *  3. досье нового чата ищется ДО транзакции приёма (dossierForNewChat), не внутри неё;
 *  4. читатели (панель, список, касания, фото, старый путь) ищут досье одной функцией findConversationDossier(s);
 *  5. воркер ядра ставит задание досье после хода.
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

const PROFILE_WRITERS = new Set(["lib/contactProfiles.ts"]);
const text = (file: string) => sources.find(s => s.file === file)!.text;

describe("досье чата — одна дверь", () => {
  it("сам сторож ловит запись привязки и сокращённую запись, но не чтение", () => {
    const bad = `await prisma.botConversation.update({ where: { id }, data: { contactProfileId: profileId } });`;
    const short = `await tx.botConversation.update({ where: { id }, data: { name, contactProfileId } });`;
    const read = `await prisma.botConversation.update({ where: { id }, data: { name }, select: { contactProfileId: true } });`;
    expect(botConversationWrites(bad).some(w => writesProfile(w.argument))).toBe(true);
    expect(botConversationWrites(short).some(w => writesProfile(w.argument))).toBe(true);
    expect(botConversationWrites(read).some(w => writesProfile(w.argument))).toBe(false);
  });

  it("ссылку существующего чата меняет только слияние досье (ни задание, ни команда заполнения, ни старый путь)", () => {
    const offenders = sources.flatMap(({ file, text }) => botConversationWrites(text)
      // Создание новой строки со ссылкой — не смена (это и есть «ссылка в самой вставке»); где создают — следующая проверка.
      .filter(write => writesProfile(write.argument) && !PROFILE_WRITERS.has(file) && write.kind !== "create" && write.kind !== "createMany")
      .map(write => `${file}: ${write.kind}`));
    const rawUpdates = sources.filter(({ file, text }) => !PROFILE_WRITERS.has(file) &&
      /UPDATE\s+"BotConversation"[^`]*"contactProfileId"\s*=/.test(text)).map(({ file }) => file);
    expect([...offenders, ...rawUpdates]).toEqual([]);
    // Ручная привязка — единственное исключение с `data` переменной: у чата того же клиента ссылка не трогается.
    expect(text("lib/conversationClientLink.ts")).toContain("target && conversation.clientId !== client.id ? { contactProfileId: target.id }");
    const byVariable = sources.filter(({ text }) => botConversationWrites(text).some(w => /^\(\{[^}]*\}, data(?:\s*[,}]|: [a-z]\w*\s*[,}])/i.test(w.argument)) && /contactProfileId: /.test(text)).map(({ file }) => file);
    expect(byVariable).toEqual(["lib/conversationClientLink.ts"]);
    // Слияние меняет ссылку только вместе с надгробием, под замком обеих записей.
    expect(text("lib/contactProfiles.ts")).toMatch(/FOR UPDATE`;[\s\S]*botConversation\.updateMany\(\{\s*where: \{ contactProfileId: source\.id \}/);
  });

  it("чат создаётся только дверью области (вставка с готовым досье) и архивом YouTube", () => {
    const ormCreates = sources.flatMap(({ file, text }) => botConversationWrites(text)
      .filter(write => write.kind === "create" || write.kind === "createMany" || write.kind === "upsert").map(() => file));
    expect(ormCreates).toEqual(["messengers/conversationStore.ts"]);
    expect(text("messengers/conversationStore.ts")).toMatch(/botConversation\.create\(\{[^}]*\n?\s*data: \{ channel: "YOUTUBE"/);
    // Архив YouTube тоже получает досье только в самой вставке, найденное до транзакции.
    expect(text("messengers/conversationStore.ts")).toMatch(/const contactProfileId = await dossierForNewChat\("YOUTUBE"[\s\S]*\$transaction\([\s\S]*channel: "YOUTUBE", subscriberId, name, contactProfileId/);
    const sqlInserts = sources.filter(({ text }) => /INSERT\s+INTO\s+"BotConversation"/.test(text)).map(({ file }) => file);
    expect(sqlInserts).toEqual(["lib/customerConversationScope.ts"]);
    const scope = text("lib/customerConversationScope.ts");
    expect(scope).toMatch(/INSERT INTO "BotConversation" \([^)]*"contactProfileId"/);
    expect(scope).toMatch(/"mergedIntoId" IS NULL FOR SHARE/);
    // Внутри транзакции приёма досье не ищется и не заводится.
    expect(scope).not.toMatch(/resolveContactProfile\(|dossierForNewChat\(|profileForNewConversation\(/);
  });

  it("досье нового чата ищется ДО транзакции приёма во всех входах человека", () => {
    for (const file of ["lib/customerPropertyAdmission.ts", "lib/customerHeldMessage.ts", "lib/customerIngressRecovery.ts",
      "messengers/conversationStore.ts", "messengers/whatsappServiceEvents.ts"]) {
      const body = text(file);
      const at = body.indexOf("const newChatProfileId = await dossierForNewChat(");
      const tx = body.lastIndexOf("$transaction(", body.indexOf("ensureScopedBotConversation(tx"));
      expect(at, file).toBeGreaterThan(-1);
      expect(tx, file).toBeGreaterThan(-1);
      // Поиск досье стоит до начала той транзакции, внутри которой создаётся чат.
      expect(at, file).toBeLessThan(tx);
      expect(body, file).toMatch(/ensureScopedBotConversation\(tx, [^;]*\{ contactProfileId: newChatProfileId \}\)/);
    }
  });

  it("читатели ищут досье одной функцией; воркер ядра ставит досье после хода", () => {
    expect(text("lib/customerDmCoreContext.ts")).toMatch(/scheduleConversationDossier\(ticket\.conversationId\)/);
    expect(text("routes/conversations.ts")).toContain("contactProfileView(await visibleDossier(await findConversationDossier(conversation), chatScopeAgentId(req))");
    expect(text("lib/chatTitle.ts")).toContain("findConversationDossiers(");
    expect(text("lib/chatTitle.ts")).not.toMatch(/JOIN "ContactProfile" p ON p\.id = c\."contactProfileId"/);
    for (const file of ["lib/inboundSideEffects.ts", "lib/chatPeerName.ts", "messengers/conversationStore.ts",
      "lib/contactProfileBackfill.ts", "lib/conversationDossier.ts"]) expect(text(file), file).toContain("findConversationDossier(");
  });
});
