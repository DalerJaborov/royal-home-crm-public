/**
 * СТОРОЖ: НОВЫЙ ПУТЬ «КОМУ ДАТЬ КЛИЕНТА/ЗВОНОК» ОБЯЗАН ПОМНИТЬ ПРО СТАЖЁРА (режим «Стажёр», 29.11.2026).
 *
 * Каждая проверка «можно ли дать сотруднику клиента» в этом репозитории выглядит одинаково:
 * сотрудник работает (`isActive`) и не заморожен (`frozenAt`). Новый путь назначения почти всегда
 * копируют с соседнего, и вместе с этой идиомой он обязан взять и стажёра. Файл с идиомой либо
 * упоминает стажёра (`isTrainee`, общая дверь очереди `acceptingLeadsWhere`, функции из
 * lib/trainee/eligibility.ts), либо стоит ниже в списке проверенных исключений С ПРИЧИНОЙ.
 * Сеть на случай, если и это пропустили, — дверь записи lib/trainee/trainingScope.ts.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../src");
const IDIOM = /frozenAt: null|frozenAt === null|!a\.frozenAt|\.frozenAt\)|\|\| agent\.frozenAt|agent\.frozenAt\) return/;
const MENTIONS = /isTrainee|acceptingLeadsWhere|REAL_CLIENTS_AGENT_WHERE|canReceiveRealClients|isTraineeAgent/;

/** Проверенные исключения: идиома есть, но клиента/звонка этот файл никому не назначает. */
const REVIEWED: Record<string, string> = {
  "ai/assistant/tools/staffReadTools.ts": "показывает директору состояние сотрудника, ничего не назначает",
  "ai/assistant/tools/staffWriteTools.ts": "заморозка и разморозка сотрудника, не назначение",
  "lib/absenceReturn.ts": "снимает заморозку после отпуска, клиентов не раздаёт",
  "lib/archiveReviewCall.ts": "право позвонить удалённому клиенту по ролям; у стажёра (AGENT) этих прав нет",
  "lib/mustReach.ts": "задача ставится агенту, который уже ведёт карточку, учебные карточки исключены; клиента никому не назначает",
  "lib/mustReachTask.ts": "задача «Дозвониться» остаётся у агента, который уже ведёт карточку; клиента никому не назначает",
  "lib/propertyAssignableAgent.ts": "объект на стажёра можно поставить (видит объекты как все); лид по объекту лесенка ему не даёт",
  "lib/telephony/stationHealth.ts": "здоровье АТС, не маршрут; операторы приёма — через INCOMING_OPERATOR_WHERE (со стажёром)",
  "lib/telephony/telephonyBaseline.ts": "эталон настроек телефонии, не маршрут; операторы приёма — через INCOMING_OPERATOR_WHERE (со стажёром)",
  "lib/telephony/incomingCalls.ts": "перенаправляет звонок, если агент клиента не в строю; реальных клиентов у стажёра нет (дверь записи)",
  "lib/staffAdmin.ts": "заморозка/увольнение; явный получатель дел проверяется через isTraineeAgent",
  "routes/agents.ts": "экран сотрудников и заморозка, не назначение",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "generated" || name === "node_modules") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

describe("стажёр: каждый путь назначения его помнит", () => {
  const files = walk(SRC).map((f) => ({ rel: path.relative(SRC, f).replace(/\\/g, "/"), text: readFileSync(f, "utf8") }));

  it("файл с проверкой «в строю» упоминает стажёра или стоит в исключениях с причиной", () => {
    const offenders = files
      .filter((f) => IDIOM.test(f.text) && /isActive/.test(f.text))
      .filter((f) => !MENTIONS.test(f.text) && !REVIEWED[f.rel])
      .map((f) => f.rel);
    expect(offenders, "Новый путь назначения без стажёра: добавьте isTrainee: false (или acceptingLeadsWhere), либо причину в REVIEWED").toEqual([]);
  });

  it("исключения не протухают: файл существует и всё ещё без стажёра", () => {
    const byRel = new Map(files.map((f) => [f.rel, f.text]));
    const stale = Object.keys(REVIEWED).filter((rel) => !byRel.has(rel));
    expect(stale).toEqual([]);
    for (const reason of Object.values(REVIEWED)) expect(reason.length).toBeGreaterThan(10);
  });

  it("оператор приёма звонков — одно правило со стажёром (lib/telephony/incomingOperators.ts, 24.12.2026)", () => {
    // Выборка «кто принимает незнакомые звонки» мимо общего правила забудет стажёра — так было в двух местах из трёх.
    const OPERATOR_PICK = /takesUnknownCalls: true,\s*isActive: true/;
    const offenders = files
      .filter((f) => OPERATOR_PICK.test(f.text) && f.rel !== "lib/telephony/incomingOperators.ts")
      .filter((f) => !/isTrainee: false|REAL_CLIENTS_AGENT_WHERE/.test(f.text))
      .map((f) => f.rel);
    expect(offenders, "Возьмите INCOMING_OPERATOR_WHERE из lib/telephony/incomingOperators.ts").toEqual([]);
    expect(files.find((f) => f.rel === "lib/telephony/incomingOperators.ts")?.text ?? "").toMatch(/REAL_CLIENTS_AGENT_WHERE/);
  });

  it("общая дверь очереди исключает стажёра", () => {
    const text = files.find((f) => f.rel === "services/leads/selection.ts")?.text ?? "";
    expect(text).toMatch(/isTrainee: false/);
  });

  it("сторож сторожит: файл с идиомой и без стажёра ловится", () => {
    const fake = "prisma.agent.findMany({ where: { isActive: true, frozenAt: null } })";
    expect(IDIOM.test(fake) && /isActive/.test(fake) && !MENTIONS.test(fake)).toBe(true);
  });
});

/**
 * СТОРОЖ СЫРОГО SQL: учебные карточки (Client.isTraining) не должны попадать в отчёты. Фильтр по
 * умолчанию в db.ts ловит только запросы Prisma; сырой SQL идёт мимо него. Любой `$queryRaw` со
 * счётом/суммой/группировкой по "Client" обязан сказать `isTraining` или стоять в исключениях.
 */
const RAW_REVIEWED: Record<string, string> = {
  "ai/assistant/tools/addClientNoteTool.ts": "запись заметки в одну карточку, не отчёт",
  "lib/botPauseWatch.ts": "сторож бота по перепискам; у учебных карточек переписок с ботом нет",
  "lib/botSilenceWatch.ts": "сторож молчания бота; у учебных карточек переписок с ботом нет",
  "lib/clientSearchWhere.ts": "поиск карточек, а не счёт; стажёр должен находить свои",
  "lib/clientTransfer.ts": "блокировка и передача одной карточки",
  "lib/dealWrites.ts": "запись сделки одной карточки",
  "lib/duplicateReview.ts": "дубли по телефону; у учебных номер +000, совпасть не может",
  "lib/messageEdits.ts": "правка сообщения клиентом: блокировка одной карточки FOR UPDATE и чтение одной переписки по mid, не отчёт; фильтр снял бы замок, а не выборку",
  "lib/ownerVerificationSources.ts": "блокировка строк карточки FOR UPDATE",
  "lib/sellerCardState.ts": "состояние одной карточки продавца",
  "lib/staffLive.ts": "живой экран одного сотрудника, стажёр видит своё",
  "routes/clients/card.ts": "одна карточка",
  "routes/conversations.ts": "переписки; у учебных карточек их нет",
  "routes/properties/crud.ts": "объект и его продавец, одна запись",
};

describe("сырой SQL по клиентам помнит про учебные карточки", () => {
  const files = walk(SRC).map((f) => ({ rel: path.relative(SRC, f).split(path.sep).join("/"), text: readFileSync(f, "utf8") }));
  it("агрегат по \"Client\" говорит isTraining или стоит в исключениях", () => {
    const offenders = files
      .filter((f) => /\$queryRaw/.test(f.text) && /(FROM|JOIN) "Client"/.test(f.text) && /count\(|sum\(|avg\(|group by/i.test(f.text))
      .filter((f) => !/isTraining/.test(f.text) && !RAW_REVIEWED[f.rel])
      .map((f) => f.rel);
    expect(offenders, "Отчёт сырым SQL по клиентам: допишите c.\"isTraining\" = false или причину в RAW_REVIEWED").toEqual([]);
  });
  it("исключения существуют", () => {
    const have = new Set(files.map((f) => f.rel));
    expect(Object.keys(RAW_REVIEWED).filter((r) => !have.has(r))).toEqual([]);
  });
});

/**
 * ОБХОДЫ ДВЕРИ ЗАПИСИ, КОТОРЫХ СЕГОДНЯ НЕТ (ревью 29.11.2026): сырой UPDATE "Client" с назначением агента и
 * вложенная запись `clients: { connect | set | create }` через сотрудника идут мимо lib/trainee/trainingScope.ts.
 * Появится такой код — он обязан сам проверить стажёра (упомянуть isTrainee) или попасть сюда с причиной.
 */
const BYPASS_REVIEWED: Record<string, string> = {
  "lib/trainee/trainingScope.ts": "сама дверь записи",
};

describe("обходы двери записи стажёра", () => {
  const files = walk(SRC).map((f) => ({ rel: path.relative(SRC, f).split(path.sep).join("/"), text: readFileSync(f, "utf8") }));
  it("нет сырого UPDATE с назначением агента и вложенного connect клиентов без стажёра", () => {
    const offenders = files
      .filter((f) => (/UPDATE "Client"[\s\S]{0,400}"assignedAgentId"/.test(f.text)) || /clients:\s*\{\s*(connect|set|connectOrCreate|create)\b/.test(f.text))
      .filter((f) => !/isTrainee/.test(f.text) && !BYPASS_REVIEWED[f.rel])
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
  it("сторож ловит нарушение", () => {
    expect(/UPDATE "Client"[\s\S]{0,400}"assignedAgentId"/.test('UPDATE "Client" SET "assignedAgentId" = $1')).toBe(true);
    expect(/clients:\s*\{\s*(connect|set|connectOrCreate|create)\b/.test("data: { clients: { connect: [{ id }] } }")).toBe(true);
  });
});
