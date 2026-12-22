import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyWordFixes, BASE_WORD_FIXES, fixBaseWords, parseWordFix, WORD_MEMORY_KIND } from "../src/lib/shabnamWords.js";
import { findCorrection, mayBeCorrection, pairsInMessage, sameWordMisspelt, singleWordIn } from "../src/lib/shabnamWordLearning.js";
import { MEMORY_KINDS } from "../src/lib/shabnamLife/memory.js";

/** НАПИСАНИЕ СЛОВ ШАБНАМ (22.12.2026): «миҷоз» → «мизоҷ» и разбор поправок коллег. Без базы и модели. */
const fix = (text: string) => applyWordFixes(text, BASE_WORD_FIXES);

describe("«миҷоз» → «мизоҷ»", () => {
  it("живое сообщение 22.12.2026 из группы", () => {
    expect(fix("Вақти суҳбат бо миҷоз ё ҳамкор номи ӯро зуд-зуд ба забон оред"))
      .toBe("Вақти суҳбат бо мизоҷ ё ҳамкор номи ӯро зуд-зуд ба забон оред");
  });

  it("окончание и заглавные буквы остаются", () => {
    expect(fix("Миҷозро гӯед, миҷозон, миҷозони мо, миҷозамонро, МИҶОЗ")).toBe("Мизоҷро гӯед, мизоҷон, мизоҷони мо, мизоҷамонро, МИЗОҶ");
    expect(fix("мичози нав")).toBe("мизоҷи нав");
    // Ревью 22.12.2026: «наши клиенты» и другие притяжательные уходили без исправления.
    expect(fix("миҷозҳоямон, миҷозҳоям, миҷозҳоятонро, миҷозҳояшон, миҷозҳоро")).toBe("мизоҷҳоямон, мизоҷҳоям, мизоҷҳоятонро, мизоҷҳояшон, мизоҷҳоро");
  });

  it("верное слово и похожие слова не трогает", () => {
    for (const text of ["Мизоҷ розӣ аст", "мизоҷон", "Клиент ждёт показ", "мижоз келди (узбекский)", ""]) expect(fix(text)).toBe(text);
  });

  it("разговор о самом слове остаётся понятным, а пример фразы в кавычках исправляется", () => {
    expect(fix("Точно, мизоҷ, а не миҷоз")).toBe("Точно, мизоҷ, а не миҷоз");
    expect(fix("Дуруст мизоҷ, «миҷоз» хато аст")).toBe("Дуруст мизоҷ, «миҷоз» хато аст");
    expect(fix("Дуруст мизоҷ, &quot;миҷоз&quot; хато аст")).toBe("Дуруст мизоҷ, &quot;миҷоз&quot; хато аст");
    expect(fix("Ба миҷоз гӯед: «миҷози азиз, биёед»")).toBe("Ба мизоҷ гӯед: «мизоҷи азиз, биёед»");
  });

  it("теги и ссылки не портит", () => {
    expect(fix('<a href="https://x.tj/миҷоз">миҷоз</a>')).toBe('<a href="https://x.tj/миҷоз">мизоҷ</a>');
  });

  it("моноширинное не трогает", () => {
    expect(fix("<code>миҷоз</code> ва миҷоз")).toBe("<code>миҷоз</code> ва мизоҷ");
    expect(fix('<pre class="x">миҷоз</pre> ва миҷоз')).toBe('<pre class="x">миҷоз</pre> ва мизоҷ');
  });

  it("выученная пара не правит имена: заглавная буква посреди фразы остаётся, в начале фразы слово исправляется", () => {
    const pair = [{ wrong: "намоши", right: "намоиш" }];
    const learned = (text: string) => applyWordFixes(text, pair);
    expect(learned("Намоши пагоҳ. Намошиҳо зиёд")).toBe("Намоиш пагоҳ. Намоишҳо зиёд");
    expect(learned("<b>Намоши</b> пагоҳ!\n«Намоши» нав")).toBe("<b>Намоиш</b> пагоҳ!\n«Намоиш» нав");
    for (const text of ["Клиент Намошиев придёт", "ЖК «Намоши»", "агент <b>Намоши</b>", "Фаридун, Намоши", "Клиент: Намоши", "Рӯйхат:\n1) Намоши\n🏠 Намоши", "намошим"]) expect(learned(text), text).toBe(text);
  });
});

describe("запись выученного", () => {
  it("читается только целая пара слов; вид не попадает в схему ночного разбора", () => {
    expect(parseWordFix("намоеш → намоиш")).toEqual({ wrong: "намоеш", right: "намоиш" });
    for (const bad of ["намоиш", "рахмат → раҳмат", "а → б", "два слова → слово", "слово → слово", "один → двое → трое", "<b>слово → слово"]) expect(parseWordFix(bad), bad).toBeNull();
    expect(MEMORY_KINDS as readonly string[]).not.toContain(WORD_MEMORY_KIND);
  });
});

describe("разбор поправки", () => {
  const HERS = ["Вақти суҳбат бо миҷозро оҳиста гӯед"];

  it("одно слово с перепутанными буквами: да; другое слово или другое окончание: нет", () => {
    expect(sameWordMisspelt("мичоз", "мизоч")).toBe(true);
    expect(sameWordMisspelt("миҷоз", "мизоҷ")).toBe(true);
    expect(sameWordMisspelt("намоши", "намоиш")).toBe(true);
    for (const [a, b] of [["клиента", "клиенту"], ["показ", "приказ"], ["хона", "хонаи"], ["продавец", "покупатель"], ["нарх", "нарх"], ["звонок", "звонки"], ["рахмат", "раҳмат"]] as const) {
      expect(sameWordMisspelt(a, b), `${a}/${b}`).toBe(false);
    }
  });

  it("направление даёт её текст, а не порядок слов в поправке", () => {
    const want = { options: [{ wrong: "миҷоз", right: "мизоч" }] };
    expect(findCorrection("Шабнам мичоз не мизоч", HERS, true)).toEqual(want);
    expect(findCorrection("не мизоч а мичоз", HERS, false)).toEqual(want);
  });

  it("слова, которого она не писала, нет: учиться нечему", () => {
    expect(findCorrection("Шабнам мичоз не мизоч", ["Показ завтра"], true)).toBeNull();
  });

  it("одно слово принимается только когда пишут ей", () => {
    expect(findCorrection("*мизоҷ", HERS, true)).toEqual({ options: [{ wrong: "миҷоз", right: "мизоҷ" }] });
    expect(findCorrection("*мизоҷ", HERS, false)).toBeNull();
    // «рахмат» без таджикской буквы это не поправка её «раҳмат».
    expect(findCorrection("рахмат", ["Раҳмат ба ҳама"], true)).toBeNull();
  });

  it("обычные сообщения отсекаются до базы", () => {
    for (const text of ["Клиент завтра придёт на показ", "/assistant_on", "https://t.me/x мичоз мизоч", "", `мичоз мизоч ${"а ".repeat(100)}`]) {
      expect(mayBeCorrection(text, false), text).toBe(false);
    }
    expect(mayBeCorrection("Шабнам мичоз не мизоч", true)).toBe(true);
    expect(pairsInMessage("Шабнам, Шабнум")).toEqual([]);
    expect(singleWordIn("Шабнам, правильно мизоҷ")).toBe("мизоҷ");
  });
});

describe("сторож: её тексты уходят через поправки слов", () => {
  // Прямых отправок мимо дверей нет — это держит tests/shabnam-life-one-door; здесь — что сами двери правку зовут.
  const door = (file: string, from: string, call: string) => {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    const start = source.indexOf(from);
    expect(start, `${file}: нет ${from}`).toBeGreaterThanOrEqual(0);
    expect(source.slice(start).includes(call), `${file}: ${from} не зовёт ${call}`).toBe(true);
  };
  it("ответы, группа, голос, карточка с кнопкой, озвучка и личные уведомления", () => {
    door("telegram/assistantDelivery.ts", "async function deliverAssistantReply", "await fixShabnamWords(text)");
    door("lib/shabnamRoles/groupDoor.ts", "export async function postToTeamGroup", "await withFixedWords(rawInput)");
    door("telegram/assistantVoice.ts", "export async function sendAssistantVoiceReply", "await fixShabnamWords(replyText)");
    door("telegram/assistantBot.ts", "async function sendTurnResult", "await fixShabnamWords(split.text)");
    door("ai/assistant/adScript.ts", "export async function generateAdScript", "await fixShabnamWords(tidyAdScript(");
    door("ai/assistant/adScript.ts", "export async function generateTopicScript", "await fixShabnamWords(tidyAdScript(");
    door("telegram/staffNotice.ts", "export async function sendStaffNotice", "map(fixBaseWords)");
  });
  it("уведомления с данными CRM правятся только вшитой парой", () => {
    expect(fixBaseWords("Ба миҷоз Рахматов занг занед")).toBe("Ба мизоҷ Рахматов занг занед");
  });
});
