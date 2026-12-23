import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * СТОРОЖ ОДНОЙ ДВЕРИ «ОБЪЕКТ РАЗГОВОРА» (05.12.2026, lib/conversationProperty.ts).
 *
 * ФАКТ (прод 03.12.2026): объект рекламы (`BotConversation.adPropertyId`) решал, о каком объекте разговор, в четырёх местах
 * порознь, и ни одно не проверяло ни срок рекламы, ни «клиент указал на другое». Бот назвал объект остановленной рекламы
 * и отдал заявку не тому агенту. Теперь читать объект рекламы для решения можно только через дверь.
 *
 * Как сторожит: слово `adPropertyId` встречается только в файлах списка ниже, и не чаще записанного числа (число только
 * убывает). У каждого файла — причина: запись факта первого касания, статистика, тип входа, след хода. Новый файл с этим
 * словом или новое чтение в старом — красный прогон: значит, объект рекламы снова читают мимо двери.
 */
const SRC = path.resolve(__dirname, "../src");
const WORD = /\badPropertyId\b/g;

const ALLOWED: Readonly<Record<string, { max: number; why: string }>> = {
  "lib/conversationProperty.ts": { max: 20, why: "сама дверь: срок рекламы, «клиент указал на другое», правило покупателя" },
  "lib/adAttribution.ts": { max: 12, why: "запись факта первого касания (реклама была про объект X), без решений" },
  "lib/ads/adLeadAttribution.ts": { max: 5, why: "отчёт по рекламе: какие заявки пришли по объекту объявления (статистика)" },
  "lib/propertyVoice/backfill.ts": { max: 4, why: "разовая дозапись связи «диалог ↔ объект» для статистики" },
  "lib/propertyVoice/loadPropertyVoice.ts": { max: 1, why: "«голос рынка»: сколько диалогов пришло с рекламы объекта (статистика)" },
  "messengers/turnTypes.ts": { max: 1, why: "тип входа хода: объект из метки рекламы этого сообщения" },
  "messengers/conversation.ts": { max: 15, why: "старый путь: запись первого касания, след хода, вызовы двери (turnAdPropertyId)" },
  "messengers/websiteChat.ts": { max: 1, why: "чат сайта: объект страницы, на которой открыт чат, — вход хода" },
  "lib/chatTitle.ts": { max: 1, why: "подпись чата в списке («Спрашивает №256»): только показ, решений по объекту нет" },
  "routes/webhooks.ts": { max: 7, why: "вебхук: факт метки рекламы этого сообщения, передаётся ходу как вход" },
  "ai/propertyMentionGuard.ts": { max: 1, why: "только комментарий" },
  "messengers/metaPeerMemory.ts": { max: 1, why: "только комментарий" },
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name);
    if (name === "generated" || name === "node_modules") return [];
    return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx|mts)$/.test(name) ? [full] : [];
  });
}

/** Нарушения по набору «файл → текст»: чистая функция, чтобы сторож можно было проверить внесением поломки. */
function doorViolations(files: ReadonlyArray<{ rel: string; text: string }>): string[] {
  const out: string[] = [];
  for (const { rel, text } of files) {
    const count = (text.match(WORD) ?? []).length;
    if (!count) continue;
    const allowed = ALLOWED[rel];
    if (!allowed) out.push(`${rel}: объект рекламы читается мимо двери lib/conversationProperty.ts (${count})`);
    else if (count > allowed.max) out.push(`${rel}: ${count} упоминаний adPropertyId, разрешено ${allowed.max} — новое чтение мимо двери?`);
  }
  return out;
}

describe("объект разговора — одна дверь (lib/conversationProperty.ts)", () => {
  const files = walk(SRC).map(full => ({ rel: path.relative(SRC, full).split(path.sep).join("/"), text: readFileSync(full, "utf8") }));

  it("объект рекламы читают только файлы из списка, и не чаще записанного", () => {
    expect(doorViolations(files)).toEqual([]);
  });

  it("сторож ловит поломку: новое чтение в чужом файле и лишнее чтение в разрешённом", () => {
    expect(doorViolations([{ rel: "lib/operatorTurn.ts", text: "const id = row?.adPropertyId ?? null;" }])).toHaveLength(1);
    const many = Array.from({ length: 16 }, () => "x.adPropertyId").join("\n");
    expect(doorViolations([{ rel: "messengers/conversation.ts", text: many }])).toHaveLength(1);
    expect(doorViolations([{ rel: "lib/operatorTurn.ts", text: "resolveConversationProperty()" }])).toEqual([]);
  });

  it("оператор, приём ядра, приём старого пути и звонок идут через дверь", () => {
    const text = (rel: string) => files.find(file => file.rel === rel)?.text ?? "";
    expect(text("lib/operatorTurn.ts")).toMatch(/resolveConversationProperty\(/);
    expect(text("services/leads/intake.ts")).toMatch(/conversationAdPropertyForLead\(/);
    expect(text("messengers/conversation.ts")).toMatch(/doorAdPropertyForLead\(/);
    expect(text("lib/telephony/callAdProperty.ts")).toMatch(/latestClientAdPropertyForLead\(/);
    // Регистр фокуса (реклама как признак) — тот же срок годности.
    expect(text("lib/customerPropertyRegistry.ts")).toMatch(/adStillNamesProperty\(/);
    // Записанное число — честное: у каждого разрешённого файла слово правда есть (список не копит мёртвые строки).
    for (const rel of Object.keys(ALLOWED)) expect((text(rel).match(WORD) ?? []).length, rel).toBeGreaterThan(0);
  });
});
