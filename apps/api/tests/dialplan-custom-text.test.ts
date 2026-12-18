import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REDIAL_ACK_CONTEXT,
  REDIAL_ACK_VAR,
  REDIAL_CLIENT_VAR,
  REDIAL_CONNECT_CONTEXT,
  REDIAL_CONNECT_EXTEN,
  REDIAL_EXT_VAR,
  REDIAL_MISSED_ARG,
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
 * Путь «робот соединяет клиента с агентом» (19.12.2026, автодозвон «сначала клиент»). Ставится на станцию руками;
 * имена в файле и в CRM (redialConnect.ts) обязаны совпадать, иначе CRM сочтёт путь установленным, а станция
 * не поймёт переменных.
 */
describe("extensions_custom.conf: royalhome-redial-connect", () => {
  const connect = conf.slice(conf.indexOf(`[${REDIAL_CONNECT_CONTEXT}]`), conf.indexOf(`[${REDIAL_ACK_CONTEXT}]`));
  const ack = conf.slice(conf.indexOf(`[${REDIAL_ACK_CONTEXT}]`), conf.indexOf("[royalhome-agent-wait]"));
  const dials = connect.split("\n").filter((l) => l.includes(",Dial("));

  it("обе секции есть, вход — расширение CRM", () => {
    expect(connect.length).toBeGreaterThan(50);
    expect(ack.length).toBeGreaterThan(50);
    expect(connect).toContain(`exten => ${REDIAL_CONNECT_EXTEN},1,`);
  });
  it("запись с номером клиента и агента в имени файла, как у исходящего (findRecording: out-, номер, -ext-)", () => {
    expect(connect).toContain(`FILTER(0123456789,\${${REDIAL_CLIENT_VAR}})`);
    expect(connect).toContain("__RH_REC=out-${RH_RC_NUM}-${" + REDIAL_EXT_VAR + "}-${STRFTIME(${EPOCH},,%Y%m%d-%H%M%S)}-${UNIQUEID}");
    expect(connect).toContain("MixMonitor(${STRFTIME(${EPOCH},,%Y/%m/%d)}/${RH_REC}.wav,b)");
    expect(connect).not.toContain("CALLERID(num)");
  });
  it("агент подтверждает кнопкой 1, без опций g/t/T: переводов кнопками нет, конец разговора кладёт обоих", () => {
    expect(dials).toHaveLength(2);
    for (const d of dials) {
      const opts = /Dial\([^,]+,\$\{RH_T\},([^U]*)U\(/.exec(d)?.[1] ?? "x";
      expect(opts).toBe("m(royalhome)");
      expect(d).toContain(`U(${REDIAL_ACK_CONTEXT}^\${RH_RC_ID}^\${RH_WHISPER})`);
    }
    expect(ack).toContain(`n(ok),Set(${REDIAL_ACK_VAR}=\${ARG1})`);
    expect(ack).toContain("Set(GOSUB_RESULT=CONTINUE)");
    expect(ack).toContain('GotoIf($["${RH_DIGIT}" = "1"]?ok)');
  });
  it("агент не подтвердил: клиента берёт робот, НЕ автоответчик и не очередь", () => {
    const missed = walkBranch(connect, "missed");
    expect(missed.some((l) => l.includes(`Stasis(royalhome-live-voice,${REDIAL_MISSED_ARG})`))).toBe(true);
    expect(connect).not.toMatch(/Record\(|Queue\(|vmreal|voicemail/);
  });
  it("переменные перевода — те же, что кладёт CRM (routeVariables)", () => {
    for (const v of ["RH_ROUTE_TARGET", "RH_ROUTE_MOBILE", "RH_ROUTE_TIMEOUT", "RH_WHISPER"]) expect(connect).toContain(`\${${v}}`);
    expect(connect).toContain("Dial(Local/${RH_ROUTE_TARGET}@from-internal/n,");
  });
});
