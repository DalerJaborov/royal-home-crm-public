import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REDIAL_ACK_CONTEXT,
  REDIAL_ACK_VAR,
  REDIAL_BRIDGED_CONTEXT,
  REDIAL_CLIENT_VAR,
  REDIAL_CONFIRM_CONTEXT,
  REDIAL_CONNECT_CONTEXT,
  REDIAL_CONNECT_EXTEN,
  REDIAL_EXT_VAR,
  REDIAL_MISSED_RU_VAR,
  REDIAL_MISSED_TG_VAR,
  REDIAL_PRESS_VAR,
  REDIAL_ROBOT_CONTEXT,
  REDIAL_ROBOT_EXTEN,
  REDIAL_STAGE_VAR,
  REDIAL_STATION_CONTEXTS,
} from "../src/lib/telephony/redialConnect.js";

/**
 * Текстовые сторожа файла диалплана станции (ops/asterisk/extensions_custom.conf).
 * Станция в тестах не поднимается — проверяем, что правки аудита 03.10.2026 на месте
 * и их не унесёт следующая правка файла.
 */
const conf = readFileSync(resolve(__dirname, "../../../ops/asterisk/extensions_custom.conf"), "utf8").replace(/\r\n/g, "\n");
const inbound = conf.slice(conf.indexOf("[royalhome-inbound]"), conf.indexOf("[royalhome-agent-route]"));
const route = conf.slice(conf.indexOf("[royalhome-agent-route]"), conf.indexOf("[royalhome-agent-wait]"));

/**
 * Строки диалплана, которые станция выполнит, войдя в метку `label` секции: подряд,
 * с переходом по безусловному Goto(метка), до первого Hangup(). Комментарии и пустые
 * строки пропускаются. Условные переходы (GotoIf) не раскрываются — тест, которому
 * важно их отсутствие, проверяет это сам.
 */
function walkBranch(section: string, label: string): string[] {
  const lines = section.split("\n").filter((l) => /^\s*(exten|same)\s*=>/.test(l));
  const at = (name: string) => lines.findIndex((l) => l.includes(`n(${name}),`));
  let i = at(label);
  if (i < 0) throw new Error(`метка ${label} не найдена`);
  const out: string[] = [];
  for (let hops = 0; i >= 0 && i < lines.length && hops < 200; hops += 1) {
    const line = lines[i];
    out.push(line);
    if (line.includes("Hangup()")) break;
    const jump = /[,(]Goto\((\w+)\)\s*$/.exec(line);
    i = jump ? at(jump[1]) : i + 1;
  }
  return out;
}

describe("extensions_custom.conf", () => {
  it("офисный аппарат перед очередью — в репозитории, до Queue", () => {
    expect(inbound).toContain("ROYALHOME/office_first/ext");
    expect(inbound.indexOf("office_first/ext")).toBeLessThan(inbound.indexOf("Queue(1000,tr,,,"));
    expect(inbound).toContain("(queuego)");
  });

  it("запись не дублируется: каждый MixMonitor под проверкой REC_STATUS", () => {
    const lines = conf
      .split("\n")
      .filter((l) => l.startsWith("exten =>") && l.includes("MixMonitor("));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toContain('"${REC_STATUS}"');
  });

  it("запасная очередь агентского пути ставит NODEST перед Queue", () => {
    const i = route.indexOf(" same => n,Queue(1000,tr)");
    expect(route.slice(0, i).trimEnd().endsWith("Set(__NODEST=1000)")).toBe(true);
  });

  it("имя файла автоответчика: только цифры, пусто — unknown, в обоих контекстах", () => {
    expect(conf).not.toMatch(/vm-\$\{STRFTIME[^\n]*-\$\{CALLERID\(num\)\}/);
    expect(conf.match(/FILTER\(0123456789,\$\{CALLERID\(num\)\}\)/g)).toHaveLength(2);
    expect(conf.match(/Set\(RH_VMNUM=unknown\)/g)).toHaveLength(2);
  });

  /**
   * КЛИЕНТ АГЕНТА РОБОТУ НЕ ДОСТАЁТСЯ (владелец 11.10.2026: «робот НЕ отвечает
   * клиентам агента — даже если агент не отвечает, он сам перезвонит»). Заменяет тест
   * 03.10 «known_client идёт к консультанту с аргументом known». Ветку проходим так,
   * как её пройдёт станция: строка за строкой, по безусловным Goto, до Hangup().
   */
  it("ветки knownclient и agent-route.voicemail доходят до автоответчика без Stasis", () => {
    const knownBranch = walkBranch(inbound, "knownclient");
    const vmBranch = walkBranch(route, "voicemail");
    for (const branch of [knownBranch, vmBranch]) {
      expect(branch.some((l) => l.includes("Record("))).toBe(true);
      expect(branch.filter((l) => /Stasis\(|GotoIf\(/.test(l))).toEqual([]);
    }
    expect(inbound).toContain('"known_client"]?knownclient');
    // Аргументов «known»/«missed» станция консультанту больше не шлёт вовсе.
    expect(conf).not.toMatch(/royalhome-live-voice,(known|missed)\)/);
    expect(conf).not.toContain("RH_AIARG=known");
    expect(conf).not.toContain("RH_AIARG=missed");
  });

  it("возврат к консультанту остался только у его собственного перевода (RH_ROUTE_FALLBACK=ai)", () => {
    expect(route).toContain('"${RH_ROUTE_FALLBACK}" = "ai"]?ai)');
    expect(walkBranch(route, "ai").some((l) => l.includes("Stasis(royalhome-live-voice,returned)"))).toBe(true);
  });

  it("у агентского автоответчика после приветствия тот же сигнал, что у входящего", () => {
    expect(route.match(/Playback\(beep\)\)\n same => n,Record/g)).toHaveLength(1);
  });
});

/**
 * Путь «робот соединяет клиента с агентом» (19.12.2026, автодозвон «сначала клиент», ревью PR #626). Ставится на
 * станцию руками; имена в файле и в CRM (redialConnect.ts) обязаны совпадать, иначе CRM сочтёт путь
 * установленным, а станция не поймёт переменных.
 */
describe("extensions_custom.conf: автодозвон «сначала клиент»", () => {
  const section = (name: string) => {
    const from = conf.indexOf(`[${name}]`);
    const next = conf.indexOf("\n[", from + 1);
    return conf.slice(from, next < 0 ? undefined : next);
  };
  const robot = section(REDIAL_ROBOT_CONTEXT);
  const connect = section(REDIAL_CONNECT_CONTEXT);
  const confirm = section(REDIAL_CONFIRM_CONTEXT);
  const ack = section(REDIAL_ACK_CONTEXT);
  const bridged = section(REDIAL_BRIDGED_CONTEXT);
  const lines = (sec: string) => sec.split("\n").filter((l) => /^\s*(exten|same)\s*=>/.test(l));

  it("все пять секций есть в файле — ровно те, что проверяет CRM", () => {
    for (const name of REDIAL_STATION_CONTEXTS) expect(conf).toContain(`\n[${name}]\n`);
    expect(connect).toContain(`exten => ${REDIAL_CONNECT_EXTEN},1,`);
    expect(confirm).toContain(`exten => ${REDIAL_CONNECT_EXTEN},1,`);
  });
  it("робот входит через диалплан: Stasis внутри контекста, после него — отбой", () => {
    expect(robot).toContain(`exten => ${REDIAL_ROBOT_EXTEN},1,`);
    expect(lines(robot).map((l) => l.replace(/^\s*(exten => \w+,1|same => n),/, ""))).toEqual([
      "NoOp(RoyalHome: автодозвон, робот на линии)",
      "Stasis(royalhome-live-voice)",
      "Hangup()",
    ]);
  });
  it("запись с номером клиента и агента, как у исходящего (findRecording: out-, номер, -ext-); FreePBX второй файл не пишет", () => {
    expect(connect).toContain(`FILTER(0123456789,\${${REDIAL_CLIENT_VAR}})`);
    expect(connect).toContain("__RH_REC=out-${RH_RC_NUM}-${" + REDIAL_EXT_VAR + "}-${STRFTIME(${EPOCH},,%Y%m%d-%H%M%S)}-${UNIQUEID}");
    expect(connect).toContain("MixMonitor(${STRFTIME(${EPOCH},,%Y/%m/%d)}/${RH_REC}.wav,b)");
    expect(connect).toContain("Set(__REC_STATUS=RECORDING)");
    expect(connect).not.toContain("CALLERID(num)");
  });
  it("клиент звонит в цепочку подтверждения с музыкой; соединение — только после ответа Local (кнопка 1)", () => {
    const dials = lines(connect).filter((l) => l.includes(",Dial("));
    expect(dials).toHaveLength(1);
    expect(dials[0]).toContain(`Dial(Local/${REDIAL_CONNECT_EXTEN}@${REDIAL_CONFIRM_CONTEXT}/n,`);
    expect(dials[0]).toContain(`m(royalhome)gU(${REDIAL_BRIDGED_CONTEXT}^\${RH_RC_ID})`);
    expect(dials[0]).not.toMatch(/[,)][tT]/);
    // Ответ Local = соединили: дальше только отбой. Любой другой итог — фраза клиенту.
    expect(connect).toContain('GotoIf($["${DIALSTATUS}" = "ANSWER" & "${DB(rhrc/${UNIQUEID})}" = "1"]?done)');
    expect(walkBranch(connect, "done")).toEqual([" same => n(done),Hangup()"]);
  });
  it("агенту звонит Local (мобильный или аппарат), подсказка и «нажмите один» — на его плече (U)", () => {
    const dials = lines(confirm).filter((l) => l.includes(",Dial("));
    expect(dials).toHaveLength(2);
    expect(dials.some((l) => l.includes("Dial(Local/${RH_RC_TARGET}@from-internal/n,${RH_RC_T},"))).toBe(true);
    for (const d of dials) {
      expect(d).toContain(`U(${REDIAL_ACK_CONTEXT}^\${RH_RC_WHISPER}^\${RH_RC_PRESS})`);
      expect(d).not.toContain("m(");
    }
    // Всё, что нужно внутри Local, передаётся наследуемыми переменными (__).
    for (const v of ["RH_RC_ID", "RH_RC_TARGET", "RH_RC_MOBILE", "RH_RC_T", "RH_RC_WHISPER", "RH_RC_PRESS"]) {
      expect(connect).toContain(`Set(__${v}=`);
    }
  });
  it("подтверждение: свой звук «нажмите один» из CRM, не английский press-1; нет звука — не соединяем", () => {
    expect(ack).not.toContain("press-1");
    expect(ack).toContain("Read(RH_DIGIT,royalhome/whisper/${ARG2},1,,1,6)");
    expect(ack).toContain('GotoIf($["${ARG2}" = ""]?no)');
    expect(ack).toContain("GotoIf($[!${STAT(e,/var/lib/asterisk/sounds/royalhome/whisper/${ARG2}.wav)}]?no)");
    expect(ack).toContain('GotoIf($["${RH_DIGIT}" = "1"]?ok)');
    expect(ack).toContain("n(no),Set(GOSUB_RESULT=CONTINUE)");
  });
  it("момент соединения: id канала клиента для CRM — на Local, в royalhome-redial-bridged", () => {
    expect(bridged).toContain(`Set(${REDIAL_ACK_VAR}=\${ARG1})`);
    expect(ack).not.toContain(REDIAL_ACK_VAR);
  });
  it("агент снял и сбросил на подсказке — не разговор: соединение только с отметкой «нажал 1», отметка убирается", () => {
    // Отказ не должен проваливаться в ветку ok: между ними свой Return.
    expect(ack).toContain("n(no),Set(GOSUB_RESULT=CONTINUE)\n same => n,Return()");
    expect(ack).toContain("n(ok),Set(DB(rhrc/${RH_RC_ID})=1)\n same => n,Return()");
    expect(ack.match(/Set\(DB\(rhrc/g)).toHaveLength(1);
    expect(bridged).toContain(`ExecIf($["\${DB(rhrc/\${ARG1})}" = "1"]?Set(${REDIAL_ACK_VAR}=\${ARG1}))`);
    expect(connect).toContain("exten => h,1,NoOp(RoyalHome: отбой на автодозвоне)\n same => n,Set(RH_RC_OK=${DB_DELETE(rhrc/${UNIQUEID})})");
  });
  it("не соединили: записанная фраза tg и ru, стадии для CRM; ни робота, ни автоответчика, ни очереди", () => {
    const missed = walkBranch(connect, "missed");
    const text = missed.join("\n");
    expect(text).toContain(`Set(${REDIAL_STAGE_VAR}=missed)`);
    expect(text).toContain(`Playback(royalhome/whisper/\${${REDIAL_MISSED_TG_VAR}})`);
    expect(text).toContain(`Playback(royalhome/whisper/\${${REDIAL_MISSED_RU_VAR}})`);
    expect(text.indexOf(REDIAL_MISSED_TG_VAR)).toBeLessThan(text.indexOf(REDIAL_MISSED_RU_VAR));
    expect(text).toContain(`Set(${REDIAL_STAGE_VAR}=said)`);
    expect(text).not.toContain("Stasis(");
    for (const sec of [connect, confirm, ack]) expect(sec).not.toMatch(/Record\(|Queue\(|vmreal|voicemail|Stasis\(/);
  });
  it("переменные перевода — те же, что кладёт CRM (routeVariables + redialConnectVariables)", () => {
    for (const v of ["RH_ROUTE_TARGET", "RH_ROUTE_MOBILE", "RH_ROUTE_TIMEOUT", "RH_WHISPER", REDIAL_PRESS_VAR, REDIAL_EXT_VAR]) {
      expect(connect).toContain(`\${${v}}`);
    }
  });
});
