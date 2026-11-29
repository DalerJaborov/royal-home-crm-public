// 29.11.2026: the customer provider snapshot is time-bound (validUntil). v3 expired
// on 01.01.2027 → every customer turn HELD (runtime_archive_unavailable). v4 renews
// the window with Google's 01.01.2027 prices. Pure: no DB, no provider I/O.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CUSTOMER_AGENT_RENEWED_GEMINI_FLASH_RATES, createCustomerAgentMediaProviderSnapshot, createCustomerAgentMediaProviderSnapshotV3,
  createCustomerAgentProviderSnapshot, customerAgentCurrentProviderDaysLeft, customerAgentProviderBudgetPolicy, customerAgentProviderIdentities,
  customerAgentProviderSnapshotSchema, customerAgentWorstCaseReserve, decodeCustomerAgentProviderSnapshot, isCustomerAgentProviderRenewal,
  loadCustomerAgentProviderSnapshot } from "../src/ai/customerAgentProviderConfig.js";
import { calculateProviderCost, providerUsdUnits } from "../src/ai/providerBudget.js";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
// Hashes of the archives stored on prod. NEVER update: a change means an archive
// would no longer verify and its pinned turns would be HELD.
const ARCHIVED = {
  v1: { snapshotHash: "f451996ea9092cf3800bfcda6d04839a7ecc0652af5a7c94c084ddec8e9d24d3",
    providerProfileHash: "398878a8bbfcc0ca9dba786f373af56661878b430e296eea6a4f4c3bc7a5409f",
    providerPolicyHash: "917e1bd0fe9816f2b95e099fb5c4ab9eed91839ba6f1e3b36e51ff77f6e59551" },
  v2: { snapshotHash: "2a30c35659698d0cff7f493b37855d089fbfc9e2cc322a7c10d2eea91474da3b",
    providerProfileHash: "62d51dccddcef2e77ef4220b2327a71a6883d520833d4d3eb2b3c25bc091090d",
    providerPolicyHash: "bc13463c229bd6cd4a29aefe732c00cc4dfca74a0331bc4a202681ab222238bd" },
  v3: { snapshotHash: "7174e856c54127e433609f38702c8b9b2e6bf3144bf6e56e1f6629b497fdac8f",
    providerProfileHash: "8161ba020db52df40d1f16c5f2d6b6b069c4323295179b48710d41b25b277645",
    providerPolicyHash: "e877dcc36e76a70083d81ecbba501e1b434801b047f40bd0357f5a956904298f" },
};
const inOldWindow = Date.parse("2026-12-15T12:00:00Z");

describe("archived v1–v3 still decode and verify by their original hashes and window", () => {
  it.each([
    ["v1", () => fixture("customer-agent-provider-usage-v1.json")],
    ["v2", () => fixture("customer-agent-provider-usage-v2.json")],
    ["v2 factory", () => createCustomerAgentProviderSnapshot()],
    ["v3", () => fixture("customer-agent-provider-media-v3.json")],
    ["v3 factory", () => createCustomerAgentMediaProviderSnapshotV3()],
  ] as const)("%s", (name, raw) => {
    const key = name.slice(0, 2) as keyof typeof ARCHIVED, value = decodeCustomerAgentProviderSnapshot(raw());
    expect(customerAgentProviderIdentities(value)).toEqual(ARCHIVED[key]);
    expect(loadCustomerAgentProviderSnapshot(value, { ...ARCHIVED[key], nowMs: inOldWindow }).version).toBe(Number(key[1]));
    expect(() => loadCustomerAgentProviderSnapshot(value, { ...ARCHIVED[key], nowMs: Date.parse("2027-01-01T00:00:00Z") })).toThrow(/validity/);
    expect(value.budget.pricingRevision).toBe("google-standard-reference-20261015-through-20261231-v1");
  });
  it("an archive cannot be renewed in place: new dates or prices on v1–v3 are rejected", () => {
    const v3 = structuredClone(createCustomerAgentMediaProviderSnapshotV3()), v4 = createCustomerAgentMediaProviderSnapshot();
    expect(customerAgentProviderSnapshotSchema.safeParse({ ...v3, wire: { ...v3.wire, validUntil: v4.wire.validUntil } }).success).toBe(false);
    expect(customerAgentProviderSnapshotSchema.safeParse({ ...v3, budget: { ...v3.budget, pricingRevision: v4.budget.pricingRevision } }).success).toBe(false);
    expect(customerAgentProviderSnapshotSchema.safeParse({ ...v3, budget: v4.budget }).success).toBe(false);
    const v2 = createCustomerAgentProviderSnapshot();
    expect(customerAgentProviderSnapshotSchema.safeParse({ ...v2, wire: { ...v2.wire, validFrom: v4.wire.validFrom, validUntil: v4.wire.validUntil } }).success).toBe(false);
  });
});

describe("v4 renewal", () => {
  const v3 = createCustomerAgentMediaProviderSnapshotV3(), v4 = createCustomerAgentMediaProviderSnapshot();
  it("differs from v3 ONLY in identity, window, price list and the derived reserve", () => {
    const strip = (value: typeof v3) => {
      const copy = structuredClone(value) as Record<string, any>;
      for (const key of ["version", "configRevision"]) delete copy[key];
      delete copy.profile.profileRevision; for (const row of copy.profile.capabilities) delete row.revision;
      for (const key of ["validFrom", "validUntil"]) delete copy.wire[key];
      for (const key of ["pricingRevision", "maxAttemptUsd", "maxOperationUsd", "rates"]) delete copy.budget[key];
      return copy;
    };
    expect(strip(v4)).toEqual(strip(v3));
    expect(v4.budget.rates.map(({ inputUsdPerMillion, outputUsdPerMillion, thinkingUsdPerMillion, cacheReadUsdPerMillion, ...rest }) => rest))
      .toEqual(v3.budget.rates.map(({ inputUsdPerMillion, outputUsdPerMillion, thinkingUsdPerMillion, cacheReadUsdPerMillion, ...rest }) => rest));
    expect({ version: v4.version, configRevision: v4.configRevision, profileRevision: v4.profile.profileRevision, wire: [v4.wire.validFrom, v4.wire.validUntil] })
      .toEqual({ version: 4, configRevision: "royal-customer-g36-media-20261129-v4", profileRevision: "royal-customer-g36-media-20261129-v4",
        wire: ["2026-11-28T00:00:00Z", "2027-07-01T00:00:00Z"] });
    expect(v4.budget.rates[0]).toMatchObject(CUSTOMER_AGENT_RENEWED_GEMINI_FLASH_RATES);
  });
  it("reserve uses the archived formula: same 0.032256/0.129024 for the old rates, worst-case attempt for the new", () => {
    expect(customerAgentWorstCaseReserve(v3.budget.rates[0])).toEqual({ maxAttemptUsd: v3.budget.maxAttemptUsd, maxOperationUsd: v3.budget.maxOperationUsd });
    const policy = customerAgentProviderBudgetPolicy(v4), out = v4.wire.maxOutputTokens;
    const usage = { source: "reported" as const, completeness: "complete" as const, inputTokens: v4.wire.maxCountedInputTokens,
      outputTokens: out / 2, thinkingTokens: out / 2, cacheReadTokens: 0, audioInputTokens: null, audioOutputTokens: null, searchUnits: null };
    const cost = calculateProviderCost(policy, { model: v4.wire.model, api: "generateContent", adapter: "tools" }, usage);
    expect(providerUsdUnits(policy.maxAttemptUsd)).toBe(cost);
    expect(providerUsdUnits(policy.maxOperationUsd)).toBe(cost! * BigInt(policy.maxAttempts));
    expect(providerUsdUnits(policy.maxAttemptUsd)).toBeGreaterThanOrEqual(providerUsdUnits(v3.budget.maxAttemptUsd));
    expect(policy.maxDailyUsd).toBeNull();
    expect(policy.policyKey).toBe(customerAgentProviderBudgetPolicy(v3).policyKey);
    // Drifted reserve is rejected, not silently accepted.
    expect(customerAgentProviderSnapshotSchema.safeParse({ ...v4, budget: { ...v4.budget, maxAttemptUsd: v3.budget.maxAttemptUsd } }).success).toBe(false);
  });
  it("verifies in its own window only, and never under an archived hash pair", () => {
    const identity = customerAgentProviderIdentities(v4);
    expect(loadCustomerAgentProviderSnapshot(v4, { ...identity, nowMs: Date.parse("2027-03-01T00:00:00Z") })).toEqual(v4);
    for (const time of [Date.parse("2026-11-27T23:59:59.999Z"), Date.parse("2027-07-01T00:00:00Z")])
      expect(() => loadCustomerAgentProviderSnapshot(v4, { ...identity, nowMs: time })).toThrow(/validity/);
    expect(() => loadCustomerAgentProviderSnapshot(v4, { ...ARCHIVED.v3, nowMs: inOldWindow })).toThrow(/mismatch/);
    expect(Object.values(ARCHIVED).some(pin => pin.providerPolicyHash === identity.providerPolicyHash || pin.providerProfileHash === identity.providerProfileHash)).toBe(false);
  });
  it("renewal predicate accepts only the exact v3 → v4 hash pair", () => {
    const from = customerAgentProviderIdentities(v3), to = customerAgentProviderIdentities(v4);
    expect(isCustomerAgentProviderRenewal(from, to)).toBe(true);
    expect(isCustomerAgentProviderRenewal(to, from)).toBe(false);
    expect(isCustomerAgentProviderRenewal(customerAgentProviderIdentities(createCustomerAgentProviderSnapshot()), to)).toBe(false);
    expect(isCustomerAgentProviderRenewal({ ...from, providerPolicyHash: "f".repeat(64) }, to)).toBe(false);
    expect(isCustomerAgentProviderRenewal(from, { ...to, providerProfileHash: "f".repeat(64) })).toBe(false);
    expect(isCustomerAgentProviderRenewal(to, to)).toBe(false);
  });
});

describe("expiry sentinel: the next renewal is due a month BEFORE customers go silent", () => {
  it("helper is exact on fixed clocks", () => {
    expect(customerAgentCurrentProviderDaysLeft(Date.parse("2027-06-01T00:00:00Z"))).toBe(30);
    expect(customerAgentCurrentProviderDaysLeft(Date.parse("2027-06-01T00:00:00.001Z"))).toBeLessThan(30);
    expect(customerAgentCurrentProviderDaysLeft(Date.parse("2027-07-01T00:00:00Z"))).toBe(0);
  });
  it("the factory production registers from keeps ≥ 30 days of validity today", () => {
    // Red here = add the next snapshot version (new window + current Google prices),
    // the v3→v4 pattern in customerAgentProviderConfig.ts. Do not edit an archive.
    const left = customerAgentCurrentProviderDaysLeft(Date.now());
    expect(left, `customer provider snapshot expires in ${left.toFixed(1)} days`).toBeGreaterThanOrEqual(30);
    expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(createCustomerAgentMediaProviderSnapshot().wire.validFrom));
  });
  it("production code registers only from the current factory (one door)", () => {
    const root = new URL("../src/", import.meta.url), offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "generated") walk(path); continue; }
        if (!/\.ts$/.test(entry.name) || entry.name === "customerAgentProviderConfig.ts") continue;
        const text = readFileSync(path, "utf8");
        // Archival factories (v2 text, v3 media) expire 01.01.2027; registering from them would revive the bomb.
        for (const match of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*customerAgentProviderConfig\.js["']/g)) {
          const imported = match[1].split(",").map(spec => spec.trim().split(/\s+as\s+/)[0]).filter(Boolean);
          if (imported.some(name => name === "createCustomerAgentProviderSnapshot" || name === "createCustomerAgentMediaProviderSnapshotV3")) offenders.push(path);
        }
        if (/\bcustomerAgentProviderConfig\.js["']\s*\)/.test(text)) offenders.push(`${path} (dynamic import)`);
      }
    };
    walk(fileURLToPath(root));
    expect(offenders).toEqual([]);
  });
});
