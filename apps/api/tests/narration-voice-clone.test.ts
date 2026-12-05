import { afterAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scopeCloneVoices, voiceCloneEnabled } from "@royal-home/shared";
import { prisma } from "../src/db.js";
import { finishClone, findClonedVoiceByName, purgeIdleClones, removeAgentClone, slotsFree } from "../src/lib/narrationVoiceClone.js";
import { parseFreeNarrationTrigger } from "../src/telegram/assistantFreeNarration.js";
import { parseVoiceCloneCommand } from "../src/telegram/voiceCloneBot.js";

/**
 * 29.11.2026: клон голоса сотрудника. Сеть ElevenLabs подменена (ни одного платного вызова). Что важно: чужой голос не
 * создаётся без подготовленной записи и согласия, голос удаляется у ElevenLabs и у нас, сбой удаления не стирает строку
 * (иначе голос повиснет у них навсегда), отключённый сотрудник теряет голос в ночной очистке, чужие клоны не видны.
 */
const runId = randomUUID().slice(0, 8);
const agentIds: string[] = [];
let counter = 0;
async function makeAgent(isActive = true) {
  counter += 1;
  const hash = await bcrypt.hash("test-pass-1", 4);
  const a = await prisma.agent.create({ data: { fullName: `Клон ${runId} ${counter}`, phone: `+99293${runId.replace(/\D/g, "").padEnd(4, "7").slice(0, 4)}${String(counter).padStart(3, "0")}`, role: "AGENT", passwordHash: hash, isActive } });
  agentIds.push(a.id);
  return a.id;
}

interface Call { url: string; method: string }
function fakeEleven(opts: { used?: number; limit?: number; create?: "ok" | "limit" | "down"; del?: "ok" | "fail" | "404" } = {}) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    if (url.endsWith("/v1/user/subscription")) return new Response(JSON.stringify({ voice_limit: opts.limit ?? 10, voice_slots_used: opts.used ?? 1 }), { status: 200 });
    if (url.endsWith("/v1/voices/add")) {
      if (opts.create === "limit") return new Response("voice_limit_reached", { status: 400 });
      if (opts.create === "down") return new Response("oops", { status: 503 });
      return new Response(JSON.stringify({ voice_id: "voice_test_123" }), { status: 200 });
    }
    if (method === "DELETE") return new Response("", { status: opts.del === "fail" ? 500 : opts.del === "404" ? 404 : 200 });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

afterAll(async () => {
  await prisma.agentVoiceClone.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } });
});

describe("фразы клона голоса", () => {
  it("понимает «озвучь моим голосом» и «удали мой голос» на двух языках, обычную просьбу озвучить не трогает", () => {
    expect(parseVoiceCloneCommand("Озвучивай моим голосом")).toBe("start");
    expect(parseVoiceCloneCommand("клонируй мой голос")).toBe("start");
    expect(parseVoiceCloneCommand("удали мой голос")).toBe("delete");
    expect(parseVoiceCloneCommand("овози маро нест кунед")).toBe("delete");
    expect(parseVoiceCloneCommand("Озвучь текст: привет")).toBeNull();
    expect(parseVoiceCloneCommand("озвучь голосом Анны этот текст")).toBeNull();
  });
});

describe("«озвучь текст голосом Имя: …»", () => {
  it("имя голоса до двоеточия берётся из просьбы, текст остаётся словом в слово", () => {
    expect(parseFreeNarrationTrigger("Озвучь текст голосом Анна: Продаётся квартира")).toEqual({ kind: "text", text: "Продаётся квартира", voice: "Анна" });
    expect(parseFreeNarrationTrigger("озвучь голосом Мадина Гулом\nДобрый день")).toEqual({ kind: "text", text: "Добрый день", voice: "Мадина Гулом" });
  });
  it("без имени работает как раньше, слово «голосом» внутри текста голосом не считается", () => {
    expect(parseFreeNarrationTrigger("Озвучь текст: Привет")).toEqual({ kind: "text", text: "Привет" });
    expect(parseFreeNarrationTrigger("Озвучь текст: скажите голосом Анна: добрый день")).toEqual({ kind: "text", text: "скажите голосом Анна: добрый день" });
    expect(parseFreeNarrationTrigger("озвучь голосом Анна привет всем")).toBeNull();
  });
});

describe("рубильник и чужие голоса", () => {
  it("по умолчанию клон выключен", () => {
    expect(voiceCloneEnabled({})).toBe(false);
    expect(voiceCloneEnabled({ voiceCloneEnabled: true })).toBe(true);
  });
  it("в списке человека остаются общие голоса и его собственный клон, чужой убирается", () => {
    const config = { voices: [{ id: "a", name: "Общий" }, { id: "b", name: "Свой", ownerAgentId: "me" }, { id: "c", name: "Чужой", ownerAgentId: "other" }] };
    expect(scopeCloneVoices(config, "me").voices.map((v) => v.id)).toEqual(["a", "b"]);
    expect(scopeCloneVoices(config, null).voices.map((v) => v.id)).toEqual(["a"]);
  });
  it("место в тарифе: неизвестно — считаем свободным, занято всё — нет", () => {
    expect(slotsFree({ limit: null, used: null })).toBe(true);
    expect(slotsFree({ limit: 5, used: 4 })).toBe(true);
    expect(slotsFree({ limit: 5, used: 5 })).toBe(false);
  });
});

describe("создание и удаление клона", () => {
  it("после согласия создаёт голос, запоминает его и стирает временный файл записи", async () => {
    const agentId = await makeAgent();
    const file = path.join(os.tmpdir(), `vclone-test-${runId}.mp3`);
    await fs.writeFile(file, Buffer.from("audio"));
    await prisma.agentVoiceClone.create({ data: { agentId, status: "CREATING", consentAt: new Date(), samplePath: file, sampleSec: 40 } });
    const eleven = fakeEleven();
    const result = await finishClone({ agentId, key: "test-key", audioPath: file, fetcher: eleven.fetcher });
    expect(result).toEqual({ ok: true, voiceId: "voice_test_123" });
    const row = await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId } });
    expect(row.status).toBe("READY");
    expect(row.voiceId).toBe("voice_test_123");
    expect(row.consentAt).not.toBeNull();
    expect(row.samplePath).toBeNull();
    await fs.rm(file, { force: true });
  });

  it("нет мест в тарифе — голос не создаётся, ElevenLabs не просим", async () => {
    const agentId = await makeAgent();
    await prisma.agentVoiceClone.create({ data: { agentId, status: "CREATING", consentAt: new Date() } });
    const eleven = fakeEleven({ used: 10, limit: 10 });
    const result = await finishClone({ agentId, key: "test-key", audioPath: "/nope", fetcher: eleven.fetcher });
    expect(result).toEqual({ ok: false, failure: "SLOTS_FULL" });
    expect(eleven.calls.some((c) => c.url.endsWith("/v1/voices/add"))).toBe(false);
  });

  it("«удали мой голос»: стирается у ElevenLabs и у нас; повтор — «нечего удалять»", async () => {
    const agentId = await makeAgent();
    await prisma.agentVoiceClone.create({ data: { agentId, status: "READY", voiceId: "voice_x", consentAt: new Date() } });
    const eleven = fakeEleven();
    expect(await removeAgentClone(agentId, "test-key", eleven.fetcher)).toBe("DELETED");
    expect(eleven.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/v1/voices/voice_x"))).toBe(true);
    const row = await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId } });
    expect(row.status).toBe("DELETED");
    expect(row.voiceId).toBeNull();
    expect(await removeAgentClone(agentId, "test-key", eleven.fetcher)).toBe("NONE");
  });

  it("ElevenLabs не удалил — строка остаётся с голосом, чтобы повторить, а не потерять его", async () => {
    const agentId = await makeAgent();
    await prisma.agentVoiceClone.create({ data: { agentId, status: "READY", voiceId: "voice_y", consentAt: new Date() } });
    expect(await removeAgentClone(agentId, "test-key", fakeEleven({ del: "fail" }).fetcher)).toBe("FAILED");
    expect((await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId } })).voiceId).toBe("voice_y");
    expect(await removeAgentClone(agentId, null)).toBe("FAILED");
  });
});

describe("ночная очистка", () => {
  it("уходит клон отключённого сотрудника, клон активного и недавнего остаётся", async () => {
    const gone = await makeAgent(false);
    const stays = await makeAgent(true);
    await prisma.agentVoiceClone.create({ data: { agentId: gone, status: "READY", voiceId: "voice_gone", lastUsedAt: new Date() } });
    await prisma.agentVoiceClone.create({ data: { agentId: stays, status: "READY", voiceId: "voice_stays", lastUsedAt: new Date() } });
    const eleven = fakeEleven();
    const removed = await purgeIdleClones("test-key", new Date(), eleven.fetcher);
    expect(removed).toBeGreaterThanOrEqual(1);
    expect((await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId: gone } })).status).toBe("DELETED");
    expect((await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId: stays } })).status).toBe("READY");
  });

  it("клон, которым 30 дней не пользовались, удаляется", async () => {
    const agentId = await makeAgent(true);
    const old = new Date(Date.now() - 31 * 86_400_000);
    await prisma.agentVoiceClone.create({ data: { agentId, status: "READY", voiceId: "voice_old", lastUsedAt: old } });
    await purgeIdleClones("test-key", new Date(), fakeEleven().fetcher);
    expect((await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId } })).status).toBe("DELETED");
  });
});

describe("гонки и удалённые сотрудники (ревью 29.11)", () => {
  it("«удали» во время создания: «готово» не воскрешает голос, созданный голос стирается у ElevenLabs", async () => {
    const agentId = await makeAgent();
    await prisma.agentVoiceClone.create({ data: { agentId, status: "DELETED", consentAt: new Date() } });
    const file = path.join(os.tmpdir(), `vclone-race-${runId}.mp3`);
    await fs.writeFile(file, Buffer.from("audio"));
    const eleven = fakeEleven();
    const result = await finishClone({ agentId, key: "test-key", audioPath: file, fetcher: eleven.fetcher });
    expect(result.ok).toBe(false);
    expect((await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId } })).status).toBe("DELETED");
    expect(eleven.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/v1/voices/voice_test_123"))).toBe(true);
    await fs.rm(file, { force: true });
  });

  it("ночная очистка стирает голос и тогда, когда учётки сотрудника уже нет совсем", async () => {
    const agentId = `gone-${runId}-${Math.random().toString(36).slice(2, 8)}`;
    agentIds.push(agentId);
    await prisma.agentVoiceClone.create({ data: { agentId, status: "READY", voiceId: "voice_gone", consentAt: new Date(), lastUsedAt: new Date() } });
    const eleven = fakeEleven();
    await purgeIdleClones("test-key", new Date(), eleven.fetcher);
    expect((await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId } })).status).toBe("DELETED");
    expect(eleven.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/v1/voices/voice_gone"))).toBe(true);
  });
});

describe("хвосты клона (30.11.2026)", () => {
  it("таймаут при создании: голос всё же создался, сверка со списком голосов его находит и записывает", async () => {
    const agentId = await makeAgent();
    const file = path.join(os.tmpdir(), `vclone-orphan-${runId}.mp3`);
    await fs.writeFile(file, Buffer.from("audio"));
    await prisma.agentVoiceClone.create({ data: { agentId, status: "CREATING", consentAt: new Date(), samplePath: file, sampleSec: 40 } });
    const name = `RH ${agentId.slice(0, 8)}`;
    const fetcher = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/user/subscription")) return new Response(JSON.stringify({ voice_limit: 10, voice_slots_used: 1 }), { status: 200 });
      if (url.endsWith("/v1/voices/add")) throw new Error("timeout");
      if (url.endsWith("/v1/voices") && (init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ voices: [
          { voice_id: "old_one", name, category: "cloned", created_at_unix: Math.floor(Date.now() / 1000) - 3600 },
          { voice_id: "new_one", name, category: "cloned", created_at_unix: Math.floor(Date.now() / 1000) + 1 },
          { voice_id: "other", name: "RH other", category: "cloned", created_at_unix: Math.floor(Date.now() / 1000) + 2 },
          { voice_id: "premade", name, category: "premade", created_at_unix: Math.floor(Date.now() / 1000) + 3 },
        ] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    expect(await finishClone({ agentId, key: "test-key", audioPath: file, fetcher })).toEqual({ ok: true, voiceId: "new_one" });
    const row = await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId } });
    expect(row.status).toBe("READY");
    expect(row.voiceId).toBe("new_one");
    await fs.rm(file, { force: true });
  });

  it("таймаут, а в списке только старый голос с тем же именем: он не берётся", async () => {
    const stale = (async () => new Response(JSON.stringify({ voices: [{ voice_id: "stale_one", name: "RH x", category: "cloned", created_at_unix: 100 }] }), { status: 200 })) as unknown as typeof fetch;
    expect(await findClonedVoiceByName("k", "RH x", stale, 1000)).toBeNull();
    expect(await findClonedVoiceByName("k", "RH x", stale, 100)).toBe("stale_one");
  });

  it("таймаут и в списке голоса нет (или список недоступен): обычный отказ, ничего не придумываем", async () => {
    const empty = (async () => new Response(JSON.stringify({ voices: [] }), { status: 200 })) as unknown as typeof fetch;
    const broken = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect(await findClonedVoiceByName("k", "RH x", empty)).toBeNull();
    expect(await findClonedVoiceByName("k", "RH x", broken)).toBeNull();
  });

  it("ночная очистка не смогла стереть голос у ElevenLabs: строка остаётся, тревога в журнале", async () => {
    const agentId = await makeAgent(false);
    await prisma.agentVoiceClone.create({ data: { agentId, status: "READY", voiceId: "voice_stuck", consentAt: new Date(), lastUsedAt: new Date() } });
    await prisma.errorLog.deleteMany({ where: { dedupKey: "voice-clone-purge-failed" } }).catch(() => undefined);
    await purgeIdleClones("test-key", new Date(), fakeEleven({ del: "fail" }).fetcher);
    expect((await prisma.agentVoiceClone.findUniqueOrThrow({ where: { agentId } })).voiceId).toBe("voice_stuck");
    const { waitFor } = await import("./helpers/waitFor.js");
    await waitFor(async () => (await prisma.errorLog.count({ where: { dedupKey: "voice-clone-purge-failed" } })) > 0);
  });
});
