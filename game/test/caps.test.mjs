import { test } from "node:test";
import assert from "node:assert/strict";
import { createCaps, CONFIG_KEY, LEDGER_KEY, hashIp } from "../netlify/server/lib/caps.mjs";
import { memoryStore } from "../netlify/server/lib/store.mjs";

const NOW = Date.parse("2026-12-06T10:00:00Z");
const cfg = (o = {}) => ({ liveEnabled: true, creditCap: 150, baselineCredits: 100, planningCreditsPerRun: 3, dailyRunCap: 9, perIpDailyRunCap: 3, ...o });
const ip = hashIp("203.0.113.7", "s");

test("no config = fail closed (kill switch)", async () => {
  const caps = createCaps({ store: memoryStore(), now: () => NOW });
  const r = await caps.reserve(ip, 3);
  assert.equal(r.ok, false);
  assert.equal(r.code, "killswitch");
  assert.match(r.message, /played for real/);
});

test("kill switch off refuses, on allows", async () => {
  const store = memoryStore({ [CONFIG_KEY]: cfg({ liveEnabled: false }) });
  const caps = createCaps({ store, now: () => NOW });
  assert.equal((await caps.reserve(ip, 3)).code, "killswitch");
  await store.set(CONFIG_KEY, cfg());
  assert.equal((await caps.reserve(ip, 3)).ok, true);
});

test("per-IP cap: one express game (3 runs) per visitor per day", async () => {
  const caps = createCaps({ store: memoryStore({ [CONFIG_KEY]: cfg() }), now: () => NOW });
  assert.equal((await caps.reserve(ip, 3)).ok, true);
  const second = await caps.reserve(ip, 3);
  assert.equal(second.ok, false);
  assert.equal(second.code, "ip-cap");
  assert.equal((await caps.reserve(hashIp("198.51.100.2", "s"), 3)).ok, true);
});

test("global daily cap", async () => {
  const caps = createCaps({ store: memoryStore({ [CONFIG_KEY]: cfg({ dailyRunCap: 6, perIpDailyRunCap: 99, creditCap: 999 }) }), now: () => NOW });
  assert.equal((await caps.reserve("a", 3)).ok, true);
  assert.equal((await caps.reserve("b", 3)).ok, true);
  assert.equal((await caps.reserve("c", 3)).code, "daily-cap");
});

test("credit cap counts baseline + ledger + reservations + planned runs", async () => {
  // 100 baseline + 3 runs x 3 planned = 109 <= 110 ok; a second game would be 118 > 110.
  const caps = createCaps({ store: memoryStore({ [CONFIG_KEY]: cfg({ creditCap: 110, perIpDailyRunCap: 99 }) }), now: () => NOW });
  assert.equal((await caps.reserve("a", 3)).ok, true);
  assert.equal((await caps.reserve("b", 3)).code, "credit-cap");
});

test("record books measured credits and auto-flips the kill switch near the cap", async () => {
  const store = memoryStore({ [CONFIG_KEY]: cfg({ creditCap: 112, perIpDailyRunCap: 99 }) });
  const caps = createCaps({ store, now: () => NOW });
  assert.equal((await caps.reserve("a", 3)).ok, true);
  await caps.record({ runId: "r1", credits: 1.6462476 });
  const ledger = await store.get(LEDGER_KEY);
  assert.equal(ledger.totalCredits, 1.6462);
  assert.equal(ledger.runs[0].estimated, false);
  // 100 + 1.65 + 6 reserved + 9 planned > 112 -> switch flips itself off
  const c = await store.get(CONFIG_KEY);
  assert.equal(c.liveEnabled, false);
  assert.equal(c.autoOffReason, "credit-cap");
});

test("a lost run with unknown cost is booked at the planning estimate, flagged", async () => {
  const store = memoryStore({ [CONFIG_KEY]: cfg({ creditCap: 999 }) });
  const caps = createCaps({ store, now: () => NOW });
  await caps.record({ runId: "r2", credits: null });
  const ledger = await store.get(LEDGER_KEY);
  assert.equal(ledger.totalCredits, 3);
  assert.equal(ledger.runs[0].estimated, true);
});

test("release returns unused reservations", async () => {
  const store = memoryStore({ [CONFIG_KEY]: cfg({ creditCap: 999, perIpDailyRunCap: 99 }) });
  const caps = createCaps({ store, now: () => NOW });
  const r = await caps.reserve("a", 3);
  await caps.release({ day: r.day, runs: 2 });
  const daily = await store.get(`daily/${r.day}`);
  assert.equal(daily.reservedCredits, 3);
});

test("ip hashes are salted and never the raw address", () => {
  assert.notEqual(hashIp("203.0.113.7", "a"), hashIp("203.0.113.7", "b"));
  assert.ok(!hashIp("203.0.113.7", "a").includes("203"));
});
