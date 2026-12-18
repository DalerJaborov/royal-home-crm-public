#!/usr/bin/env node
// node --test scripts/ship.test.mjs   (он же npm run test:scripts)
//
// Проверка команды выката `npm run ship` (scripts/ship.mjs) без GitHub и без
// базы: чистые функции — напрямую, сухой прогон — в одноразовом репозитории
// с локальным «origin», как у настоящего клона.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseArgs,
  shipRuntimeProblem,
  needsFullApiRun,
  badModes,
  newMigrations,
  parseRepo,
  requireFullApiRunPassed,
  requireCloudRunPassed,
  cloudBranch,
  findCloudRun,
  requireSourceRunPassed,
  sourceBranch,
  waitForMergeReadiness,
  waitCloudWorkflow,
  waitCloudRunThroughOutages,
  failedOnlyByNetwork,
  NETWORK_STEPS,
  holdProcessUntilSettled,
  statusDescription,
  shipTrailer,
  snapshotState,
  stateDrift,
  github,
  networkErrorCode,
  downloadCloudArtifact,
} from "./ship.mjs";

test("cloud artifact transport retry retains the original run and uses a fresh directory after partial download", async () => {
  const calls = [], waits = []; let count = 0;
  const downloaded = await downloadCloudArtifact({ runId: 123, repo: { owner: "synthetic", repo: "repo" }, token: "test-only-token" }, {
    download: (command, args) => { calls.push({ command, args }); return calls.length === 1
      ? { status: 1, stderr: "error downloading archive: wsarecv: connection reset" } : { status: 0 }; },
    makeDir: () => `/synthetic/download-${++count}`, wait: async ms => { waits.push(ms); }, log: () => {},
  });
  assert.equal(downloaded.result.status, 0); assert.equal(calls.length, 2);
  assert.equal(downloaded.dir, "/synthetic/download-2");
  assert.equal(calls[0].args[2], "123"); assert.equal(calls[1].args[2], "123");
  assert.notEqual(calls[0].args.at(-1), calls[1].args.at(-1)); assert.deepEqual(waits, [1500]);
});
test("cloud artifact missing or forbidden is not retried or turned into success", async () => {
  let calls = 0;
  const downloaded = await downloadCloudArtifact({ runId: 123, repo: { owner: "synthetic", repo: "repo" } }, {
    download: () => { calls++; return { status: 1, stderr: "artifact not found (403)" }; },
    makeDir: () => "/synthetic/missing", wait: async () => { assert.fail("not transient"); }, log: () => {},
  });
  assert.equal(calls, 1); assert.equal(downloaded.result.status, 1);
});
test("cloud artifact transport retries remain bounded and retain failure", async () => {
  let calls = 0;
  const downloaded = await downloadCloudArtifact({ runId: 123, repo: { owner: "synthetic", repo: "repo" } }, {
    download: () => { calls++; return { status: 1, stderr: "TLS handshake timeout" }; },
    makeDir: () => `/synthetic/failure-${calls}`, wait: async () => {}, log: () => {},
  });
  assert.equal(calls, 3); assert.equal(downloaded.result.status, 1);
});

const SHIP = path.join(path.dirname(fileURLToPath(import.meta.url)), "ship.mjs");

test("известная авария Windows Node 24.0–24.15 блокирует выкат до тестов", () => {
  for (const version of ["v24.0.0", "v24.15.0", "v24.15.1"]) {
    assert.match(shipRuntimeProblem("win32", version), /24\.16\+/);
  }
  for (const version of ["v24.16.0", "v24.19.0", "v25.9.0"]) {
    assert.equal(shipRuntimeProblem("win32", version), null);
  }
  assert.equal(shipRuntimeProblem("linux", "v24.15.0"), null);
  assert.equal(shipRuntimeProblem("darwin", "v24.15.0"), null);
  const source = readFileSync(SHIP, "utf8");
  assert.ok(source.indexOf("if (runtimeProblem) blockers.push(runtimeProblem)") < source.indexOf("stage(4,"));
});

test("ключи разбираются, незнакомый — ошибка, а не молчаливый пропуск", () => {
  assert.deepEqual(parseArgs(["--dry-run", "--no-merge", "--pr=42"]), {
    dryRun: true,
    noMerge: true,
    full: false,
    cleanDb: false,
    localTests: false,
    pr: 42,
    help: false,
  });
  assert.equal(parseArgs(["--local-tests"]).localTests, true);
  assert.throws(() => parseArgs(["--skip-tests"]), /незнакомый ключ/);
  assert.throws(() => parseArgs(["--pr=abc"]), /номер правки/);
});

test("правило пачки: только сайт или скрипты — без полного прогона сервера", () => {
  assert.equal(needsFullApiRun(["apps/web/src/pages/Home.tsx", "docs/journal/x.md"]).full, false);
  assert.equal(needsFullApiRun(["apps/api/tests/lead-carousel.test.ts"]).full, true);
  assert.equal(needsFullApiRun(["scripts/health-watch.mjs"]).full, false);
});

test("правило пачки: сервер, общая часть, обвязка тестов, зависимости — полный прогон", () => {
  for (const f of [
    "apps/api/src/lib/leads.ts",
    "apps/api/prisma/schema.prisma",
    "apps/api/tests/helpers/waitFor.ts", // обвязка — задевает все тесты
    "apps/api/tests/runParallel.ts",
    "apps/api/vitest.config.ts",
    "packages/shared/src/money.ts",
    "package-lock.json",
    "package.json",
    "scripts/ship.mjs", // ворота проверяют сами себя
    ".github/workflows/ship-tests.yml",
    ".github/scripts/pull-image.sh",
  ]) {
    assert.equal(needsFullApiRun(["apps/web/src/a.tsx", f]).full, true, f);
  }
});

test("ссылки (120000) и вложенные репозитории (160000) ловятся, обычные файлы — нет", () => {
  const raw = [
    ":000000 100644 0000000 1111111 A\tapps/web/src/a.tsx",
    ":100644 120000 2222222 3333333 T\tapps/api/node_modules",
    ":000000 160000 0000000 4444444 A\t.claude/worktrees/agent-1",
    ":120000 100644 5555555 6666666 T\twas-link-now-file.txt",
  ].join("\n");
  assert.deepEqual(badModes(raw), [
    { path: "apps/api/node_modules", kind: "ссылка (120000)" },
    { path: ".claude/worktrees/agent-1", kind: "вложенный репозиторий (160000)" },
  ]);
});

test("миграции — только migration.sql в своей папке", () => {
  assert.deepEqual(
    newMigrations([
      "apps/api/prisma/migrations/20260924_x/migration.sql",
      "apps/api/prisma/schema.prisma",
      "apps/api/prisma/migrations/migration_lock.toml",
    ]),
    ["apps/api/prisma/migrations/20260924_x/migration.sql"],
  );
});

test("owner/repo из любого вида адреса origin", () => {
  const want = { owner: "jabarovdaler", repo: "royal-home-crm" };
  assert.deepEqual(parseRepo("https://github.com/jabarovdaler/royal-home-crm"), want);
  assert.deepEqual(parseRepo("https://github.com/jabarovdaler/royal-home-crm.git"), want);
  assert.deepEqual(parseRepo("git@github.com:jabarovdaler/royal-home-crm.git"), want);
  assert.deepEqual(parseRepo("http://127.0.0.1:35685/git/jabarovdaler/royal-home-crm"), want);
  // Локальный путь Windows с обратными слэшами (раннер daler-laptop).
  assert.deepEqual(parseRepo("C:\\Users\\x\\jabarovdaler\\royal-home-crm.git"), want);
});

test("описание отметки называет прогон и main и влезает в 140 символов", () => {
  const d = statusDescription({ mainSha: "08cb965c3ebc065406a082aa731884edee1d0c1c", apiTests: 6083, full: true });
  assert.match(d, /6083 тестов, 0 падений/);
  assert.match(d, /main 08cb965c3/);
  assert.ok(d.length <= 140);
  assert.match(statusDescription({ mainSha: "abc", apiTests: 0, full: false }), /правилу пачки/);
});

test("строка-отметка в коммите несёт дерево, main и число тестов одной строкой", () => {
  const t = shipTrailer({ tree: "a".repeat(40), mainSha: "b".repeat(40), apiTests: 6680, full: true });
  assert.equal(t, `Ship-Verified: tree=${"a".repeat(40)} main=${"b".repeat(40)} api-tests=6680 failed=0`);
  assert.match(shipTrailer({ tree: "t", mainSha: "m", apiTests: 0, full: false }), /api-tests=batch failed=0$/);
  assert.ok(!t.includes("\n"));
});

const greenApiReport = () => ({ success: true, numTotalTests: 9, numFailedTests: 0, numFailedTestSuites: 0 });

test("полный ship: принимает только зелёный процесс и зелёный итог runner", () => {
  assert.equal(requireFullApiRunPassed(0, greenApiReport()), 9);
  for (const code of [1, null, undefined]) {
    assert.throws(() => requireFullApiRunPassed(code, greenApiReport()), /запусти полный ship заново/);
  }
  assert.throws(() => requireFullApiRunPassed(0, { ...greenApiReport(), success: false }), /полный прогон.*красный/);
});

test("полный ship: обычные падения и assertions вместе с аварией не обходятся зелёным alone", () => {
  for (const code of [0, 1]) {
    const red = { ...greenApiReport(), success: false, numFailedTests: 1, numFailedTestSuites: 1,
      testResults: [
        { name: "tests/assertion.test.ts", status: "failed", assertionResults: [{ status: "failed" }] },
        { name: "tests/crashed.test.ts", status: "passed", assertionResults: [{ status: "pending" }] },
      ] };
    // Даже если упавший assertion-файл отдельно проходит, исходный итог остаётся red.
    assert.equal(requireFullApiRunPassed(0, greenApiReport()), 9);
    assert.throws(() => requireFullApiRunPassed(code, red), /только диагностикой/);
  }
  for (const patch of [{ numFailedTests: 1 }, { numFailedTestSuites: 1 }]) {
    assert.throws(() => requireFullApiRunPassed(0, { ...greenApiReport(), ...patch }), /красный/);
  }
});

test("полный ship: отсутствующий, пустой и некорректный отчёт не даёт отметку", () => {
  for (const rep of [null, undefined, [], {}, { ...greenApiReport(), numTotalTests: 0 },
    { ...greenApiReport(), numTotalTests: "9" }, { ...greenApiReport(), numTotalTests: NaN },
    { ...greenApiReport(), numFailedTests: undefined }, { ...greenApiReport(), success: "true" }]) {
    assert.throws(() => requireFullApiRunPassed(0, rep), /отчёт некорректен/);
  }
});

test("полный ship: production boundary стоит перед отправкой, без автоматических alone retries", () => {
  const body = readFileSync(SHIP, "utf8");
  const stage6 = body.indexOf("stage(6, cloud ?");
  const gate = body.indexOf("apiTests = requireFullApiRunPassed(r.code, rep)", stage6);
  const cloudGate = body.indexOf("await waitCloudTests(", stage6);
  const sourceGate = body.indexOf("await waitSourceChecks(", stage6);
  const stage7 = body.indexOf("stage(7,", stage6);
  assert.ok(stage6 > 0 && gate > stage6 && stage7 > gate);
  assert.ok(cloudGate > stage6 && stage7 > cloudGate, "облачный вердикт — тоже до отправки");
  assert.ok(sourceGate > stage6 && stage7 > sourceGate, "проверки исходников — тоже до отправки");
  // waitCloudTests кончается тем же requireFullApiRunPassed — через requireCloudRunPassed.
  assert.match(body, /return requireCloudRunPassed\(\{ run: runInfo, reportSha, report, sha \}\);/);
  assert.doesNotMatch(body.slice(stage6, stage7), /failedTestFiles|stillRed|\["vitest", "run"/);
});

test("облако: зелёный прогон своего sha с зелёным отчётом — число тестов", () => {
  const sha = "a".repeat(40);
  const run = { status: "completed", conclusion: "success", head_sha: sha, html_url: "u" };
  assert.equal(requireCloudRunPassed({ run, reportSha: sha + "\n", report: { ...greenApiReport(), sourceChecks: {sha, result: "success"} }, sha }), 9);
  assert.equal(cloudBranch(sha), `ship-tests/${sha}`);
});

test("облако: чужой sha, недоделанный, красный или без отчёта — отметки нет", () => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);
  const ok = { status: "completed", conclusion: "success", head_sha: sha, html_url: "u" };
  const cases = [
    [{ run: { ...ok, status: "in_progress" }, reportSha: sha, report: greenApiReport() }, /не завершён/],
    [{ run: { ...ok, head_sha: other }, reportSha: sha, report: greenApiReport() }, /проверял bbbbbbbbb/],
    [{ run: ok, reportSha: other, report: greenApiReport() }, /отчёт облачного прогона про bbbbbbbbb/],
    [{ run: ok, reportSha: null, report: greenApiReport() }, /отчёт облачного прогона/],
    [{ run: { ...ok, conclusion: "failure" }, reportSha: null, report: null }, /не дошёл до отчёта/],
    [{ run: { ...ok, conclusion: "failure" }, reportSha: sha, report: greenApiReport() }, /failure/],
    [{ run: { ...ok, conclusion: "startup_failure" }, reportSha: sha, report: greenApiReport() }, /--local-tests/],
    [{ run: ok, reportSha: sha, report: null }, /отчёт некорректен/],
    [{ run: ok, reportSha: sha, report: { ...greenApiReport(), success: false } }, /красный/],
    [{ run: null, reportSha: sha, report: greenApiReport() }, /не завершён/],
  ];
  for (const [input, re] of cases) assert.throws(() => requireCloudRunPassed({ ...input, sha }), re);
});

test("cloud release requires source checks for the exact tested commit", () => {
  const sha = "a".repeat(40);
  const run = {status:"completed", conclusion:"success", head_sha:sha};
  for (const sourceChecks of [undefined, {sha:"b".repeat(40),result:"success"}, {sha,result:"failure"}]) {
    assert.throws(() => requireCloudRunPassed({run,reportSha:sha,report:{...greenApiReport(),sourceChecks},sha}), /проверки исходников/);
  }
});

test("find a newly introduced workflow without the main-branch workflow endpoint", () => {
  const sha="a".repeat(40), branch=cloudBranch(sha), startedAt=Date.parse("2026-10-20T12:00:00Z");
  const mine={id:1,path:".github/workflows/ship-tests.yml",head_sha:sha,event:"push",head_branch:branch,created_at:"2026-10-20T12:00:01Z"};
  const unrelated=[{...mine,id:2,path:".github/workflows/ci.yml"},{...mine,id:3,head_sha:"b".repeat(40)},
    {...mine,id:4,event:"pull_request"},{...mine,id:5,head_branch:"other"},{...mine,id:6,created_at:"2026-10-19T12:00:00Z"}];
  assert.equal(findCloudRun(unrelated,{sha,branch,startedAt}),null);
  assert.equal(findCloudRun([...unrelated,mine],{sha,branch,startedAt})?.id,1);
});

function cloudWaitFixture({ appearAfter = 7 * 60_000, finishAfter = 8 * 60_000, unrelated = [] } = {}) {
  const sha = "a".repeat(40), branch = cloudBranch(sha), startedAt = Date.parse("2026-10-21T12:00:00Z");
  let elapsed = 0;
  const logs = [], calls = [], waits = [], cloudRun = { sha, branch, startedAt, id: null };
  const mine = { id: 101, path: ".github/workflows/ship-tests.yml", head_sha: sha, event: "push", head_branch: branch,
    created_at: new Date(startedAt + (Number.isFinite(appearAfter) ? appearAfter : 0)).toISOString(), html_url: "https://github.com/synthetic/repo/actions/runs/101" };
  const gh = { call: async (method, url) => {
    calls.push({ method, url }); assert.equal(method, "GET");
    if (url.includes("actions/runs?")) return { workflow_runs: [...unrelated, ...(elapsed >= appearAfter ? [mine] : [])] };
    if (url.endsWith("/101/jobs?per_page=100")) return { jobs: [] };
    assert.equal(url, "/{repo}/actions/runs/101");
    return { ...mine, status: elapsed >= finishAfter ? "completed" : "in_progress", conclusion: elapsed >= finishAfter ? "success" : null };
  } };
  return { sha, branch, startedAt, cloudRun, mine, logs, calls, waits, elapsed: () => elapsed,
    options: { gh, sha, cloudRun, now: () => startedAt + elapsed,
      sleep: async ms => { waits.push(ms); elapsed += ms; }, log: message => logs.push(message) } };
}

test("cloud workflow accepts the genuine new push appearing after seven minutes and reports waiting honestly", async () => {
  const fixture = cloudWaitFixture();
  const run = await waitCloudWorkflow(fixture.options);
  assert.equal(run.id, 101); assert.equal(run.conclusion, "success"); assert.equal(fixture.elapsed(), 8 * 60_000);
  assert.equal(fixture.cloudRun.id, 101);
  assert(fixture.logs.some(line => /ожидаем появления/.test(line)));
  assert.equal(fixture.logs.filter(line => /прогон https:/.test(line)).length, 1);
});

test("cloud workflow ignores stale, other-commit, other-branch and unrelated workflows while waiting for its late push", async () => {
  const base = cloudWaitFixture().mine;
  const unrelated = [
    { ...base, id: 1, created_at: "2026-10-20T12:00:00Z" },
    { ...base, id: 2, head_sha: "b".repeat(40) }, { ...base, id: 3, head_branch: "other" },
    { ...base, id: 4, path: ".github/workflows/ci.yml" }, { ...base, id: 5, event: "pull_request" },
  ];
  const fixture = cloudWaitFixture({ unrelated });
  assert.equal((await waitCloudWorkflow(fixture.options)).id, 101);
  assert(fixture.calls.every(call => call.url.includes("actions/runs?") || call.url.includes("/101")));
});

test("cloud workflow stops after fifteen minutes without claiming a cause or suggesting a local fallback", async () => {
  const fixture = cloudWaitFixture({ appearAfter: Infinity });
  await assert.rejects(waitCloudWorkflow(fixture.options), error => {
    assert.match(error.message, /15 минут/);
    assert.doesNotMatch(error.message, /billing|биллинг|выключены|local-tests/i);
    return true;
  });
  assert.equal(fixture.elapsed(), 15 * 60_000); assert.equal(fixture.cloudRun.id, null);
  assert(fixture.calls.every(call => call.url.includes("actions/runs?")));
});

test("cloud workflow retains the ninety-minute total bound after a late start", async () => {
  const fixture = cloudWaitFixture({ finishAfter: Infinity });
  await assert.rejects(waitCloudWorkflow(fixture.options), /90 минут/);
  assert.equal(fixture.elapsed(), 90 * 60_000); assert.equal(fixture.cloudRun.id, 101);
});

test("cloud workflow cannot accept a completed response arriving beyond the total deadline", async () => {
  const fixture = cloudWaitFixture({ appearAfter: 0, finishAfter: 0 });
  const originalCall = fixture.options.gh.call;
  fixture.options.gh.call = async (method, url) => {
    if (url === "/{repo}/actions/runs/101") await fixture.options.sleep(90 * 60_000);
    return originalCall(method, url);
  };
  await assert.rejects(waitCloudWorkflow(fixture.options), /90 минут/);
  assert.equal(fixture.elapsed(), 90 * 60_000);
});

const redJob = (name, ...steps) => ({ name, conclusion: "failure",
  steps: [{ name: "Зависимости", conclusion: "success" }, ...steps.map((step) => ({ name: step, conclusion: "failure" }))] });
const TEST_STEP = "Тесты сервера — доля этой машины";

test("облако: обрыв связи отличается от упавшего теста", () => {
  const green = { name: "машина 1", conclusion: "success", steps: [] };
  const total = redJob("итог", "Свести и вынести вердикт");
  assert.equal(failedOnlyByNetwork([green, redJob("машина 2", "Get the source from GitHub"), redJob("машина 3", "Start Postgres"), total]), true);
  assert.equal(failedOnlyByNetwork([redJob("source checks and plan", "Get the source (last try)"), { name: "итог", conclusion: "skipped" }]), true);
  assert.equal(failedOnlyByNetwork([green, redJob("итог", "Отчёты всех машин")]), true);
  for (const jobs of [
    [redJob("машина 2", "Get the source from GitHub"), redJob("машина 3", TEST_STEP), total],
    [redJob("машина 2", TEST_STEP, "Отчёт машины"), total],
    [redJob("source checks and plan", "Run npm run precheck -- --no-tests")],
    [redJob("машина 2", "Зависимости")], [green, total], [{ name: "машина 2", conclusion: "failure" }],
    [{ ...redJob("машина 2", "Start Postgres"), conclusion: "cancelled" }], [green], [], null,
  ]) assert.equal(failedOnlyByNetwork(jobs), false);
});

function outageFixture({ step, healsAt, lostReply = false }) {
  const fixture = cloudWaitFixture({ appearAfter: 0, finishAfter: 0 });
  let attempt = 1, stale = 0;
  const reruns = [];
  const base = fixture.options.gh.call;
  fixture.options.gh.call = async (method, url) => {
    if (method === "POST") {
      assert.equal(url, "/{repo}/actions/runs/101/rerun-failed-jobs"); reruns.push(url); attempt++; stale = lostReply ? 0 : 1;
      if (lostReply) throw new Error("ECONNRESET");
      return null;
    }
    if (url.endsWith(`/101/attempts/${attempt}/jobs?per_page=100`)) return { jobs: [redJob("машина 2", step), redJob("итог", "Свести и вынести вердикт")] };
    const body = await base(method, url);
    if (!url.endsWith("/101")) return body;
    // Первый ответ после перезапуска — ещё прошлая попытка.
    const shown = stale-- > 0 ? attempt - 1 : attempt;
    return { ...body, run_attempt: shown, conclusion: shown >= healsAt ? "success" : "failure" };
  };
  return { fixture, reruns };
}

test("облако: обрыв связи перезапускается сам и не принимает итог прошлой попытки", async () => {
  const { fixture, reruns } = outageFixture({ step: "Get the source from GitHub", healsAt: 2 });
  const run = await waitCloudRunThroughOutages(fixture.options);
  assert.equal(run.conclusion, "success"); assert.equal(run.run_attempt, 2); assert.equal(reruns.length, 1);
});

test("облако: GitHub принял перезапуск, а ответ потерялся — второй раз не просим", async () => {
  const { fixture, reruns } = outageFixture({ step: "Start Postgres", healsAt: 2, lostReply: true });
  assert.equal((await waitCloudRunThroughOutages(fixture.options)).conclusion, "success");
  assert.equal(reruns.length, 1);
});

test("вливание: обязательная проверка правки перезапускается только после обрыва связи", async () => {
  const headSha = "a".repeat(40), mainSha = "b".repeat(40);
  for (const [step, expected] of [["Pull the base image", 1], ["Build API image and verify Prisma without network", 0]]) {
    let time = 0, posts = 0;
    const gh = { call: async (method, url) => {
      if (method === "POST") { assert.equal(url, "/{repo}/actions/runs/7/rerun-failed-jobs"); posts++; return null; }
      if (url.includes("/pulls/")) return { head: { sha: headSha }, base: { sha: mainSha }, mergeable_state: posts ? "clean" : "blocked" };
      if (url.includes("actions/runs?")) return { workflow_runs: [{ id: 7, path: ".github/workflows/ci.yml", status: "completed", conclusion: "failure", created_at: "2026-12-19T00:00:00Z" }] };
      return { jobs: [redJob("precheck", step)] };
    } };
    const waiting = waitForMergeReadiness({ gh, number: 2, headSha, mainSha, now: () => time, sleep: async (ms) => { time += ms; }, timeoutMs: 5 * 60_000 });
    if (expected) await waiting; else await assert.rejects(waiting, /не разрешил вливание/);
    assert.equal(posts, expected);
  }
});

test("облако: упавший тест не перезапускается, а долгий обрыв — не больше двух раз", async () => {
  const red = outageFixture({ step: TEST_STEP, healsAt: 2 });
  assert.equal((await waitCloudRunThroughOutages(red.fixture.options)).conclusion, "failure");
  assert.equal(red.reruns.length, 0);
  const outage = outageFixture({ step: "Start Postgres", healsAt: 99 });
  assert.equal((await waitCloudRunThroughOutages(outage.fixture.options)).conclusion, "failure");
  assert.equal(outage.reruns.length, 2);
});

test("облако: каждый шаг скачивания из списка действительно есть в workflow", () => {
  const source = ["ship-tests.yml", "ci.yml"].map((f) => readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), "utf8")).join("\n");
  for (const name of NETWORK_STEPS) {
    if (name === "Set up job") continue;
    assert(source.includes(name.startsWith("Run ") ? `uses: ${name.slice(4)}` : `name: ${name}`), name);
  }
});

test("cloud workflow also waits for the genuine delayed source-only workflow", async () => {
  const fixture = cloudWaitFixture();
  fixture.cloudRun.branch = sourceBranch(fixture.sha);
  fixture.mine.head_branch = fixture.cloudRun.branch; fixture.mine.path = ".github/workflows/ci.yml";
  assert.equal((await waitCloudWorkflow({ ...fixture.options, workflow: "ci.yml" })).id, 101);
  assert.equal(fixture.elapsed(), 8 * 60_000);
});

test("source-only release requires the exact commit, workflow and successful precheck job", () => {
  const sha="a".repeat(40),run={status:"completed",conclusion:"success",head_sha:sha,path:".github/workflows/ci.yml"};
  const jobs=[{name:"precheck",status:"completed",conclusion:"success"}];
  assert.equal(requireSourceRunPassed({run,jobs,sha}),0);
  assert.equal(sourceBranch(sha),`source-checks/${sha}`);
  for (const altered of [null,{...run,status:"in_progress"},{...run,conclusion:"failure"},{...run,head_sha:"b".repeat(40)},{...run,path:".github/workflows/other.yml"}]) {
    assert.throws(()=>requireSourceRunPassed({run:altered,jobs,sha}),/не пройдена/);
  }
  for (const invalid of [undefined,[],[...jobs,...jobs],[{...jobs[0],conclusion:"skipped"}],[{...jobs[0],conclusion:"failure"}]]) {
    assert.throws(()=>requireSourceRunPassed({run,jobs:invalid,sha}),/precheck/);
  }
});

test("protected main waits for PR checks after source validation without repeating a merge", async () => {
  const headSha="a".repeat(40),mainSha="b".repeat(40),calls=[];
  let reads=0,sleeps=0;
  const gh={call:async(method,url)=>{calls.push(method);return {head:{sha:headSha},base:{sha:mainSha},mergeable_state:++reads===1?"blocked":"clean"};}};
  await waitForMergeReadiness({gh,number:2,headSha,mainSha,sleep:async()=>{sleeps++;},now:()=>0});
  assert.deepEqual(calls,["GET","GET"]);
  assert.equal(sleeps,1);
});

test("merge waiting rejects changed commits, conflicts and unmet protection rules", async () => {
  const headSha="a".repeat(40),mainSha="b".repeat(40);
  for (const current of [
    {head:{sha:"c".repeat(40)},base:{sha:mainSha},mergeable_state:"clean"},
    {head:{sha:headSha},base:{sha:"c".repeat(40)},mergeable_state:"clean"},
    {head:{sha:headSha},base:{sha:mainSha},mergeable_state:"dirty"},
    {head:{sha:headSha},base:{sha:mainSha},mergeable_state:"blocked"},
  ]) {
    await assert.rejects(waitForMergeReadiness({gh:{call:async()=>current},number:2,headSha,mainSha,now:()=>0,timeoutMs:0}));
  }
});

// ── сухой прогон в одноразовом репозитории ──────────────────────────────────

function sh(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "rh-ship-test-"));
  const origin = path.join(dir, "origin.git");
  const work = path.join(dir, "work");
  sh(dir, "init", "--bare", "-b", "main", origin);
  sh(dir, "clone", "-q", origin, work);
  sh(work, "config", "user.email", "t@t");
  sh(work, "config", "user.name", "t");
  sh(work, "checkout", "-q", "-b", "main");
  mkdirSync(path.join(work, "apps", "web", "src"), { recursive: true });
  writeFileSync(path.join(work, "apps", "web", "src", "a.tsx"), "export const a = 1;\n");
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "init");
  sh(work, "push", "-q", "origin", "main");
  sh(work, "checkout", "-q", "-b", "feature");
  return { dir, work };
}

function dryRun(cwd, extra = []) {
  return spawnSync(process.execPath, [SHIP, "--dry-run", ...extra], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: "test-token-not-used", NO_COLOR: "1" },
  });
}

test("сухой прогон: правка сайта — план без полного прогона сервера, код 0, ничего не пушит", () => {
  const { dir, work } = makeRepo();
  try {
    writeFileSync(path.join(work, "apps", "web", "src", "a.tsx"), "export const a = 2;\n");
    sh(work, "commit", "-q", "-am", "сайт");
    const r = dryRun(work);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /полный прогон тестов сервера: нет/);
    assert.match(r.stdout, /сухой прогон: ничего не менялось/);
    assert.equal(sh(work, "ls-remote", "origin", "refs/heads/feature"), "", "сухой прогон не должен пушить");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("сухой прогон: правка сервера — полный прогон; с миграцией — migrate deploy", () => {
  const { dir, work } = makeRepo();
  try {
    const mig = path.join(work, "apps", "api", "prisma", "migrations", "20260924_x");
    mkdirSync(mig, { recursive: true });
    writeFileSync(path.join(mig, "migration.sql"), "SELECT 1;\n");
    sh(work, "add", "-A");
    sh(work, "commit", "-q", "-m", "миграция");
    const r = dryRun(work);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /полный прогон тестов сервера: да, в облаке GitHub/);
    assert.match(r.stdout, /migrate deploy — на базах машин GitHub \(своих миграций в правке: 1\)/);
    assert.match(r.stdout, /полный прогон в облаке GitHub \(ship-tests\.yml/);
    const local = dryRun(work, ["--local-tests"]);
    assert.equal(local.status, 0, local.stdout + local.stderr);
    assert.match(local.stdout, /полный прогон тестов сервера: да, здесь/);
    assert.match(local.stdout, /migrate deploy на тестовую базу \(своих миграций в правке: 1\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("сухой прогон: ссылка в правке — остановка с кодом 1 и названием файла", (t) => {
  const { dir, work } = makeRepo();
  try {
    try {
      symlinkSync("a.tsx", path.join(work, "apps", "web", "src", "link.tsx"));
    } catch (err) {
      // Windows без режима разработчика не даёт создать ссылку — проверять нечего.
      if (err.code === "EPERM") return t.skip("ссылки недоступны в этой системе");
      throw err;
    }
    sh(work, "add", "-A");
    sh(work, "commit", "-q", "-m", "ссылка");
    const r = dryRun(work);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ссылка \(120000\): apps\/web\/src\/link\.tsx/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("сухой прогон: с main и с незакоммиченным — остановка, оба названы", () => {
  const { dir, work } = makeRepo();
  try {
    sh(work, "checkout", "-q", "main");
    writeFileSync(path.join(work, "apps", "web", "src", "a.tsx"), "грязь\n");
    const r = dryRun(work);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ветка «main»/);
    assert.match(r.stderr, /незакоммиченные правки/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("защита main: только правкой, squash, без исключений; обязательного статуса нет — его сторожит сервер", async () => {
  const { protectionPayload } = await import("./protect-main.mjs");
  const p = protectionPayload();
  // Облачные сессии не могут ставить статусы GitHub — обязательная проверка закрыла бы им main.
  assert.equal(p.required_status_checks, null);
  assert.equal(p.enforce_admins, true);
  assert.equal(p.required_linear_history, true);
  assert.equal(p.allow_force_pushes, false);
  assert.equal(p.allow_deletions, false);
  assert.equal(p.required_pull_request_reviews.required_approving_review_count, 0);
});

// ── сторож на сервере выката (ops/auto-deploy.sh, crm_ship_verified) ──────────
// Выбор Dan 24.09: отметку «проверено» проверяет сервер. Сторож — функция bash;
// на Windows `bash` без пути — заглушка WSL (CLAUDE.md), там проверка не идёт.
const AUTO_DEPLOY = path.join(path.dirname(SHIP), "..", "ops", "auto-deploy.sh");

function shipVerified(cwd, rev) {
  return spawnSync(
    "bash",
    ["-c", `CRM_AUTODEPLOY_SOURCE_ONLY=1 . "${AUTO_DEPLOY}" && crm_ship_verified "${rev}"`],
    { cwd, encoding: "utf8" },
  ).status;
}

test("сервер выката пускает только вершину со строкой Ship-Verified своего дерева", (t) => {
  if (process.platform === "win32") return t.skip("bash-сторож проверяется на Linux (сервер выката — Linux)");
  const { dir, work } = makeRepo();
  try {
    const tree = () => sh(work, "rev-parse", "HEAD^{tree}");
    // Влито мимо команды — строки нет.
    writeFileSync(path.join(work, "apps", "web", "src", "a.tsx"), "export const a = 3;\n");
    sh(work, "commit", "-q", "-am", "влито кнопкой");
    assert.notEqual(shipVerified(work, "HEAD"), 0, "без строки — не выкатывать");

    // Влито командой: строка с деревом этого же коммита.
    writeFileSync(path.join(work, "apps", "web", "src", "a.tsx"), "export const a = 4;\n");
    sh(work, "add", "-A");
    const treeNext = sh(work, "write-tree");
    sh(work, "commit", "-q", "-m", `правка (#1)\n\n${shipTrailer({ tree: treeNext, mainSha: "m".repeat(40), apiTests: 5, full: true })}`);
    assert.equal(tree(), treeNext);
    assert.equal(shipVerified(work, "HEAD"), 0, "строка с верным деревом — выкатывать");

    // Строка переехала на другое содержимое (подделка или правка поверх) — не выкатывать.
    writeFileSync(path.join(work, "apps", "web", "src", "a.tsx"), "export const a = 5;\n");
    sh(work, "commit", "-q", "-am", `поверх\n\nShip-Verified: tree=${treeNext} main=x api-tests=5 failed=0`);
    assert.notEqual(shipVerified(work, "HEAD"), 0, "дерево не совпало — не выкатывать");

    // Строка не с начала — не считается.
    sh(work, "commit", "-q", "--allow-empty", "-m", `цитата\n\nсм. Ship-Verified: tree=${tree()}`);
    assert.notEqual(shipVerified(work, "HEAD"), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── OPS10: проверенное и отправляемое — одно и то же ─────────────────────────

test("OPS10: параллельный коммит B поверх проверяемого A после снимка — отправка запрещена", () => {
  const { dir, work } = makeRepo();
  try {
    writeFileSync(path.join(work, "apps", "web", "src", "a.tsx"), "export const a = 2;\n");
    sh(work, "commit", "-q", "-am", "A: проверяемая правка");
    const git = (...args) => sh(work, ...args);

    const verified = snapshotState(git);
    assert.deepEqual(stateDrift(verified, snapshotState(git)), [], "ничего не менялось — расхождения нет");

    // Пока идёт полный прогон, в тот же checkout коммитит другая сессия.
    writeFileSync(path.join(work, "apps", "web", "src", "b.tsx"), "export const b = 1;\n");
    sh(work, "add", "-A");
    sh(work, "commit", "-q", "-m", "B: чужой коммит");

    const problems = stateDrift(verified, snapshotState(git));
    assert.ok(problems.some((p) => /HEAD сдвинулся/.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /дерево изменилось/.test(p)), problems.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OPS10: правка отслеживаемого файла во время проверки — расхождение; неотслеживаемый артефакт сборки — нет", () => {
  const { dir, work } = makeRepo();
  try {
    const git = (...args) => sh(work, ...args);
    const verified = snapshotState(git);

    writeFileSync(path.join(work, "dist-artifact.log"), "мусор сборки\n");
    assert.deepEqual(stateDrift(verified, snapshotState(git)), [], "неотслеживаемое не считается");

    writeFileSync(path.join(work, "apps", "web", "src", "a.tsx"), "правили руками посреди прогона\n");
    const problems = stateDrift(verified, snapshotState(git));
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /отслеживаемые файлы правили во время проверки[\s\S]*a\.tsx/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OPS10: ship пушит и подписывает записанную вершину и дерево, а не «HEAD сейчас»", () => {
  const body = readFileSync(SHIP, "utf8");
  const snap = body.indexOf("const verified = snapshotState(git)");
  const migrations = body.indexOf('stage(4,');
  const tests = body.indexOf('stage(6,');
  const drift = body.indexOf("stateDrift(verified, snapshotState(git))");
  const push = body.indexOf('["push", "origin", `${headSha}:refs/heads/${branch}`]');
  assert.ok(snap > 0 && snap < migrations, "снимок до всех проверок");
  assert.ok(tests > migrations && drift > tests, "сверка после тестов");
  assert.ok(push > drift, "отправка только после сверки");
  assert.doesNotMatch(body, /const headSha = git\("rev-parse", "HEAD"\)/, "вершина не читается заново после тестов");
  assert.match(body, /shipTrailer\(\{ tree: verified\.tree,/);
  assert.doesNotMatch(body, /HEAD:refs\/heads/);
});

// ── повтор сетевых отказов (07.10.2026) ────────────────────────────────────────
// Девять остановок ship подряд, две из них — `fetch failed ECONNABORTED` на первом
// запросе к GitHub ПОСЛЕ зелёного полного прогона: соединение keep-alive за 35 минут
// умерло. Повтора не было, и каждый такой обрыв стоил часа.

/** Отказ связи в том виде, в каком его отдаёт встроенный fetch Node. */
function netError(code) {
  return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });
}
const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const httpErr = (status, message) => ({ ok: false, status, text: async () => JSON.stringify({ message }) });
const quiet = { sleep: async () => {}, log: () => {} };

test("код отказа связи виден на любой глубине cause, ответ сервера за него не считается", () => {
  assert.equal(networkErrorCode(netError("ECONNABORTED")), "ECONNABORTED");
  assert.equal(networkErrorCode(new Error("просто ошибка")), null);
  assert.equal(networkErrorCode({ cause: { cause: { code: "UND_ERR_SOCKET" } } }), "UND_ERR_SOCKET");
  assert.equal(networkErrorCode(netError("ENOENT")), null, "чужой код не выдавать за обрыв связи");
});

test("чтение: обрыв связи повторяется и проходит со второй попытки", async () => {
  const calls = [];
  const gh = github("t", { owner: "o", repo: "r" }, {
    ...quiet,
    fetchImpl: async (url) => {
      calls.push(url);
      if (calls.length === 1) throw netError("ECONNABORTED");
      return ok({ head: { sha: "abc" } });
    },
  });
  assert.deepEqual(await gh.call("GET", "/{repo}/pulls/7"), { head: { sha: "abc" } });
  assert.equal(calls.length, 2);
  assert.equal(calls[0], "https://api.github.com/repos/o/r/pulls/7");
});

test("чтение: обрывы не кончаются — остановка с кодом связи и пометкой network", async () => {
  const gh = github("t", { owner: "o", repo: "r" }, {
    ...quiet,
    fetchImpl: async () => {
      throw netError("UND_ERR_SOCKET");
    },
  });
  await assert.rejects(() => gh.call("GET", "/{repo}/pulls/7"), (err) => {
    assert.match(err.message, /связь оборвалась \(UND_ERR_SOCKET\)/);
    assert.equal(err.network, "UND_ERR_SOCKET");
    return true;
  });
});

test("read recovery survives the observed four connection timeouts without accepting stale data", async () => {
  let calls = 0;
  const waits = [];
  const gh = github("t", { owner: "o", repo: "r" }, {
    sleep: async ms => waits.push(ms), log: () => {},
    fetchImpl: async () => {
      if (++calls <= 4) throw netError("UND_ERR_CONNECT_TIMEOUT");
      return ok({ head_sha: "fresh-exact-head", conclusion: "success" });
    },
  });
  assert.deepEqual(await gh.call("GET", "/{repo}/actions/runs/7"),
    { head_sha: "fresh-exact-head", conclusion: "success" });
  assert.equal(calls, 5);
  assert.equal(waits.length, 4);
  assert.ok(waits.reduce((a, b) => a + b, 0) <= 120000);
});

test("a truncated GET body is retried as a read; HTTP403 is never retried", async () => {
  let calls = 0;
  const gh = github("t", { owner: "o", repo: "r" }, { ...quiet,
    fetchImpl: async () => ++calls === 1
      ? { ok: true, status: 200, text: async () => { throw netError("UND_ERR_BODY_TIMEOUT"); } }
      : ok({ verified: true }) });
  assert.deepEqual(await gh.call("GET", "/{repo}/actions/runs/7"), { verified: true });
  assert.equal(calls, 2);
  let forbidden = 0;
  const denied = github("t", { owner: "o", repo: "r" }, { ...quiet,
    fetchImpl: async () => { forbidden++; return httpErr(403, "Forbidden"); } });
  await assert.rejects(() => denied.call("GET", "/{repo}/actions/runs/7"), /403: Forbidden/);
  assert.equal(forbidden, 1);
});

test("lost PUT response body is not replayed and is marked for merge readback", async () => {
  let calls = 0;
  const gh = github("t", { owner: "o", repo: "r" }, { ...quiet,
    fetchImpl: async () => { calls++; return { ok: true, status: 200,
      text: async () => { throw netError("UND_ERR_BODY_TIMEOUT"); } }; } });
  await assert.rejects(() => gh.call("PUT", "/{repo}/pulls/7/merge", { sha: "exact-head" }),
    error => error.network === "UND_ERR_BODY_TIMEOUT");
  assert.equal(calls, 1);
});

test("explicit zero retries and the total read deadline both fail closed", async t => {
  let calls = 0;
  const gh = github("t", { owner: "o", repo: "r" }, { ...quiet,
    fetchImpl: async () => { calls++; throw netError("UND_ERR_CONNECT_TIMEOUT"); } });
  await assert.rejects(() => gh.call("GET", "/{repo}/actions/runs/7", undefined, { retries: 0 }));
  assert.equal(calls, 1);
  const aborted = AbortSignal.abort();
  t.mock.method(AbortSignal, "timeout", ms => { assert.equal(ms, 120000); return aborted; });
  calls = 0;
  await assert.rejects(() => gh.call("GET", "/{repo}/actions/runs/7"), e => e.network === "ETIMEDOUT");
  assert.equal(calls, 1);
});

test("чтение: 502 повторяется, 404 — нет (ответ сервера, а не обрыв)", async () => {
  let n = 0;
  const flaky = github("t", { owner: "o", repo: "r" }, {
    ...quiet,
    fetchImpl: async () => (++n === 1 ? httpErr(502, "Bad gateway") : ok({ ok: 1 })),
  });
  assert.deepEqual(await flaky.call("GET", "/{repo}/pulls/7"), { ok: 1 });
  assert.equal(n, 2);

  let m = 0;
  const missing = github("t", { owner: "o", repo: "r" }, {
    ...quiet,
    fetchImpl: async () => {
      m += 1;
      return httpErr(404, "Not Found");
    },
  });
  await assert.rejects(() => missing.call("GET", "/{repo}/pulls/7"), /404: Not Found/);
  assert.equal(m, 1, "ответ сервера не повторяется — иначе ship молча ходит по кругу");
});

test("вливание не повторяется само: второй PUT мог бы соврать «не влито» после влитого", async () => {
  const methods = [];
  const gh = github("t", { owner: "o", repo: "r" }, {
    ...quiet,
    fetchImpl: async (_url, init) => {
      methods.push(init.method);
      throw netError("ECONNABORTED");
    },
  });
  await assert.rejects(() => gh.call("PUT", "/{repo}/pulls/7/merge", { sha: "abc" }), (err) => {
    assert.equal(err.network, "ECONNABORTED");
    return true;
  });
  assert.deepEqual(methods, ["PUT"], "ровно одна попытка вливания");
});

// ── Процесс не умирает молча посреди ожидания (18.11.2026, четыре выката с кодом 0 без вливания) ──
test("holdProcessUntilSettled: ожидание на неудерживающем таймере доживает до итога", () => {
  const shipUrl = new URL("./ship.mjs", import.meta.url).href;
  const child = (useHold) => spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { holdProcessUntilSettled } = await import(${JSON.stringify(shipUrl)});
    // Как повисший запрос с AbortSignal.timeout: таймер есть, но процесс он не держит.
    const pending = new Promise((res) => setTimeout(() => res("итог"), 300).unref());
    const run = ${useHold ? "holdProcessUntilSettled(pending)" : "pending"};
    run.then((v) => { console.log("решено:" + v); process.exit(7); });
  `], { encoding: "utf8" });
  // Без защиты Node тихо выходит с кодом 0, не дождавшись итога: ровно сбой 18.11.
  const bare = child(false);
  assert.equal(bare.status, 0);
  assert.doesNotMatch(bare.stdout, /решено/);
  // С защитой процесс живёт, пока обещание не решено.
  const held = child(true);
  assert.equal(held.status, 7, held.stderr);
  assert.match(held.stdout, /решено:итог/);
});

test("holdProcessUntilSettled: отказ пробрасывается и интервал снимается", async () => {
  await assert.rejects(holdProcessUntilSettled(Promise.reject(new Error("стоп"))), /стоп/);
  assert.equal(await holdProcessUntilSettled(Promise.resolve(5)), 5);
});

test("holdProcessUntilSettled: process.exit(0) посреди ожидания даёт код 1 и строку (19.11, #291 на этапе 7)", () => {
  const shipUrl = new URL("./ship.mjs", import.meta.url).href;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { holdProcessUntilSettled } = await import(${JSON.stringify(shipUrl)});
    holdProcessUntilSettled(new Promise(() => {}));
    setTimeout(() => process.exit(0), 50);
  `], { encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /Выкат оборвался/);
});

test("holdProcessUntilSettled: после итога exit не трогает код", () => {
  const shipUrl = new URL("./ship.mjs", import.meta.url).href;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { holdProcessUntilSettled } = await import(${JSON.stringify(shipUrl)});
    holdProcessUntilSettled(Promise.resolve(0)).then((c) => process.exit(c));
  `], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /оборвался/);
});

// 24.11.2026: Wi-Fi переподключился (ENOTFOUND) и запись замка не дошла до соединения
// (UND_ERR_CONNECT_TIMEOUT) — оба раза ship падал без повтора.
test("ENOTFOUND — отказ связи: чтение повторяется, а не падает сырым TypeError", async () => {
  let n = 0;
  const gh = github("t", { owner: "o", repo: "r" }, { ...quiet,
    fetchImpl: async () => { if (++n === 1) throw netError("ENOTFOUND"); return ok({ x: 1 }); } });
  assert.deepEqual(await gh.call("GET", "/{repo}/pulls/7"), { x: 1 });
  assert.equal(n, 2);
});

test("запись, не дошедшая до соединения, повторяется; оборванная после — нет", async () => {
  let n = 0;
  const pre = github("t", { owner: "o", repo: "r" }, { ...quiet,
    fetchImpl: async () => { if (++n < 3) throw netError("UND_ERR_CONNECT_TIMEOUT"); return ok({ done: true }); } });
  assert.deepEqual(await pre.call("POST", "/{repo}/git/refs", { ref: "refs/ship/lock", sha: "s" }), { done: true });
  assert.equal(n, 3);

  let m = 0;
  const post = github("t", { owner: "o", repo: "r" }, { ...quiet,
    fetchImpl: async () => { m += 1; throw netError("ECONNRESET"); } });
  await assert.rejects(() => post.call("PUT", "/{repo}/pulls/7/merge", {}), (err) => err.network === "ECONNRESET");
  assert.equal(m, 1, "обрыв после отправки не повторяем: вливание могло уже случиться");
});
