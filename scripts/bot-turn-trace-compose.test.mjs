import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const compose = path.join(ROOT, "docker-compose.prod.yml");
const source = readFileSync(compose, "utf8");

/**
 * Докачка Docker Compose реально проверяет конфиг — на машине, где `docker` есть
 * (CI, сервер). С 28.11.2026 владелец убрал Docker с локальных машин разработки
 * (WSL вис при нехватке памяти) — на них `docker` бинарника просто нет, и это не
 * поломка конфига. Без различения `t.skip` красил бы ЛЮБОЙ `npm run ship` отсюда,
 * хотя `docker-compose.prod.yml` мог быть не тронут вовсе (найдено 19.12.2026 на
 * несвязанной правке дневного предела трат ИИ). Та же мысль, что у `skipNoBash` в
 * `scripts/ops-scripts.test.mjs` — пропускаем только само отсутствие docker,
 * настоящую поломку конфига (`status !== 0`) по-прежнему красим.
 */
function render(t, overrides = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "rh-trace-compose-"));
  assert.ok(path.resolve(directory).startsWith(`${path.resolve(tmpdir())}${path.sep}`));
  const envFile = path.join(directory, "fixture.env");
  const required = [...new Set([...source.matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g)].map((match) => match[1]))];
  const referenced = [...new Set([...source.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((match) => match[1]))];
  const fake = Object.fromEntries(referenced.map((key) => [key, required.includes(key) ? "fake-required-compose-fixture-0000" : ""]));
  const env = { ...process.env };
  // Compose sees ONLY fixture values, never ambient CRM/provider secrets or a
  // real .env.production. Rendered JSON stays in memory and isn't logged.
  for (const key of referenced) delete env[key];
  writeFileSync(envFile, Object.entries({ ...fake, ...overrides }).map(([key, value]) => `${key}=${value}`).join("\n"));
  try {
    const result = spawnSync("docker", ["compose", "--env-file", envFile, "-f", compose, "config", "--format", "json"], { cwd: directory, env, encoding: "utf8", timeout: 30000, windowsHide: true });
    if (result.error?.code === "ENOENT") {
      t.skip("Docker не установлен на этой машине (решение владельца 28.11.2026 — локально без Docker)");
      return null;
    }
    assert.equal(result.error, undefined, "Docker Compose must be installed for this configuration gate");
    assert.equal(result.status, 0, "Fixture-only Compose config must validate");
    try { return JSON.parse(result.stdout).services; } catch { throw Error("Compose returned malformed configuration JSON"); }
  } finally { unlinkSync(envFile); rmdirSync(directory); }
}
test("trace flags default OFF with no HMAC key in both API and worker", (t) => {
  const services = render(t);
  if (!services) return;
  for (const name of ["api", "worker"]) {
    assert.equal(services[name].environment.BOT_TURN_TRACE_ENABLED, "0");
    assert.equal(services[name].environment.BOT_TURN_TRACE_HMAC_KEY, "");
    assert.equal(services[name].environment.BOT_TURN_TRACE_TEXT_ENABLED, "0");
    assert.equal(services[name].environment.BOT_PROPERTY_CONTEXT_ENABLED, "0");
  }
});
test("metadata-only activation and one separate fake key reach API and worker", (t) => {
  const key = "fictional-compose-trace-key-test-only-0000";
  const services = render(t, { BOT_TURN_TRACE_ENABLED: "1", BOT_TURN_TRACE_HMAC_KEY: key });
  if (!services) return;
  for (const name of ["api", "worker"]) {
    assert.equal(services[name].environment.BOT_TURN_TRACE_ENABLED, "1");
    assert.equal(services[name].environment.BOT_TURN_TRACE_HMAC_KEY, key);
    assert.equal(services[name].environment.BOT_TURN_TRACE_TEXT_ENABLED, "0");
  }
});

test("fact-only property flag is an independent opt-in for API and worker", (t) => {
  const services = render(t, { BOT_PROPERTY_CONTEXT_ENABLED: "1" });
  if (!services) return;
  for (const name of ["api", "worker"]) {
    assert.equal(services[name].environment.BOT_PROPERTY_CONTEXT_ENABLED, "1");
    assert.equal(services[name].environment.BOT_TURN_TRACE_ENABLED, "0");
  }
});

test("backup reporting defaults to no credential and stays out of web/postgres", (t) => {
  const services = render(t);
  if (!services) return;
  for (const name of ["api", "worker"]) assert.equal(services[name].environment.BACKUP_REPORT_API_KEY, "");
  for (const name of ["web", "postgres"]) assert.equal(services[name].environment?.BACKUP_REPORT_API_KEY, undefined);
});

test("backup reporting receives only its explicit separate fixture credential", (t) => {
  const key = "test-backup-report-compose-only-0000";
  const services = render(t, { BACKUP_REPORT_API_KEY: key });
  if (!services) return;
  for (const name of ["api", "worker"]) {
    assert.equal(services[name].environment.BACKUP_REPORT_API_KEY, key);
    assert.notEqual(services[name].environment.JWT_ACCESS_SECRET, key);
    assert.equal(services[name].environment.BOT_TURN_TRACE_HMAC_KEY, "");
  }
});

test("media execution gates reach API and worker, PREVIEW by default", (t) => {
  // Every kind read by apps/api/src/lib/mediaExecution.ts must be wired through
  // Compose, otherwise LIVE in .env.production silently stays PREVIEW (12.11.2026).
  const gate = readFileSync(path.join(ROOT, "apps/api/src/lib/mediaExecution.ts"), "utf8");
  const kinds = [...gate.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]).filter((k) => /^[A-Z_]+$/.test(k) && k !== "LIVE" && k !== "PREVIEW");
  assert.ok(kinds.includes("NARRATION"));
  const defaults = render(t);
  if (!defaults) return;
  const live = render(t, Object.fromEntries(kinds.map((k) => [`CRM_${k}_EXECUTION_MODE`, "LIVE"])));
  if (!live) return;
  for (const name of ["api", "worker"]) for (const kind of kinds) {
    assert.equal(defaults[name].environment[`CRM_${kind}_EXECUTION_MODE`], "PREVIEW", `${name} ${kind}`);
    assert.equal(live[name].environment[`CRM_${kind}_EXECUTION_MODE`], "LIVE", `${name} ${kind}`);
  }
});
