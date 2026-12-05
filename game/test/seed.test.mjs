// House games (seed reels), gallery votes and the agent's diff stat.
// The Agent Runner and AI players are stand-ins HERE ONLY; the live site uses the real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTable } from "../netlify/server/lib/table.mjs";
import { createCaps, CONFIG_KEY } from "../netlify/server/lib/caps.mjs";
import { memoryStore } from "../netlify/server/lib/store.mjs";
import { PHASE } from "../netlify/server/lib/game.mjs";
import { diffStat } from "../netlify/server/lib/text.mjs";

const PATCH = `diff --git a/index.html b/index.html
index 0c9f0f6..5dd0bbc 100644
--- a/index.html
+++ b/index.html
@@ -3,3 +3,4 @@
 <head>
-<title>Untitled site</title>
+<title>Fresh Start Laundromat</title>
+<meta name="description" content="x">
`;

function harness(config) {
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const timers = [];
  const store = memoryStore({ [CONFIG_KEY]: config });
  const caps = createCaps({ store, now: () => clock });
  let n = 0;
  const runner = {
    async run(line, { onStatus }) {
      const i = n++;
      const id = `${String(i).padStart(2, "0")}`.repeat(12).replace(/\d/g, (d) => "abcdef0123"[d]);
      onStatus({ state: "running", id });
      return { runId: id, previewUrl: `https://agent-${i}.example`, credits: 1.4, durationMs: 55000, html: `<title>Site ${i}</title><h1>${line}</h1>`, diff: PATCH };
    },
  };
  const players = {
    firstLine: async (persona) => ({ line: `${persona} opens a shop of lost umbrellas`, model: "test" }),
    lookAndWrite: async (persona, html) => ({ line: `${persona} saw ${html.match(/<h1>(.*)<\/h1>/)?.[1] || "?"}`.slice(0, 100), model: "test" }),
    moderate: async () => ({ ok: true }),
  };
  const table = createTable({ store, runner, players, caps, now: () => clock, setTimer: (fn, ms) => (timers.push({ fn, at: clock + ms }), timers.length) });
  const fireTimers = () => {
    timers.sort((a, b) => a.at - b.at);
    while (timers.length) {
      const t = timers.shift();
      clock = Math.max(clock, t.at);
      t.fn();
    }
  };
  return { table, store, fireTimers };
}

const settle = async (table) => {
  for (let i = 0; i < 20; i++) {
    await table.flush();
    await table.idle();
    await new Promise((r) => setImmediate(r));
  }
};

const OPEN = { liveEnabled: true, creditCap: 150, baselineCredits: 82.55, planningCreditsPerRun: 3, dailyRunCap: 12, perIpDailyRunCap: 12 };

test("diffStat counts the agent's added and removed lines per file", () => {
  assert.deepEqual(diffStat(PATCH), { files: ["index.html"], added: 2, removed: 1 });
  assert.equal(diffStat(""), null);
  assert.equal(diffStat(null), null);
});

test("a 3-chain house game plays all 9 runs serially, saves a seed reel with diff stats", async () => {
  const { table, store, fireTimers } = harness(OPEN);
  const room = table.newRoom({ hostClientId: null, chains: 3, rounds: 3, seats: 3, ipHash: "seeder", kind: "seed" });
  assert.ok(room.seats.every((s) => s.kind === "ai"));
  assert.equal((await table.startSeed(room.id))?.error, undefined);
  for (let i = 0; i < 12; i++) {
    await settle(table);
    fireTimers();
  }
  await settle(table);
  const r = table.rooms.get(room.id);
  assert.equal(r.phase, PHASE.REVEAL);
  assert.equal(r.chains.length, 3);
  for (const ch of r.chains) {
    assert.equal(ch.links.length, 3);
    assert.ok(ch.links.every((l) => l.by === "ai" && l.run.state === "done"));
    assert.deepEqual(ch.links[0].run.diff, { files: ["index.html"], added: 2, removed: 1 });
  }
  // Each chain starts with a different AI player.
  assert.equal(new Set(r.chains.map((ch) => ch.links[0].author)).size, 3);
  const reel = await store.get(`reels/${room.id}`);
  assert.equal(reel.kind, "seed");
  assert.equal(reel.reveal.runCount, 9);
  const firstRun = r.chains[0].links[0].run.id;
  assert.equal((await store.get(`diffs/${firstRun}`)).patch, PATCH);
  assert.equal((await store.get("ledger/runs")).runs.length, 9);
});

test("seed games obey the same caps: refused when the switch is off or the daily cap is too small", async () => {
  const off = harness({ ...OPEN, liveEnabled: false });
  const a = off.table.newRoom({ hostClientId: null, chains: 3, rounds: 3, seats: 3, ipHash: "seeder", kind: "seed" });
  assert.equal((await off.table.startSeed(a.id)).error, "killswitch");

  const small = harness({ ...OPEN, dailyRunCap: 6 });
  const b = small.table.newRoom({ hostClientId: null, chains: 3, rounds: 3, seats: 3, ipHash: "seeder", kind: "seed" });
  assert.equal((await small.table.startSeed(b.id)).error, "daily-cap");
});

test("startSeed refuses a normal room (a human seat or a live kind)", async () => {
  const { table } = harness(OPEN);
  const live = table.newRoom({ hostClientId: "judge", hostName: "Judge", ipHash: "x" });
  assert.equal((await table.startSeed(live.id)).error, "not-a-seed-room");
  const aiButLive = table.newRoom({ hostClientId: null, chains: 1, rounds: 3, seats: 3, ipHash: "x", kind: "live" });
  assert.equal((await table.startSeed(aiButLive.id)).error, "not-a-seed-room");
});

test("gallery votes: one per visitor per reel, changeable, never on round 0 or a missing reel", async () => {
  const { table, store } = harness(OPEN);
  const done = (id) => ({ state: "done", id });
  await store.set("reels/abcd1234", {
    id: "abcd1234",
    chains: [{ links: [{ run: done("a") }, { run: done("b") }, { run: { state: "lost" } }] }],
  });
  assert.equal((await table.voteReel("abcd1234", "v1", 0, 0)).error, "bad-vote");
  assert.equal((await table.voteReel("abcd1234", "v1", 0, 2)).error, "bad-vote");
  assert.equal((await table.voteReel("nope0000", "v1", 0, 1)).error, "no-reel");
  assert.deepEqual((await table.voteReel("abcd1234", "v1", 0, 1)).votes, { "0:1": 1 });
  assert.deepEqual((await table.voteReel("abcd1234", "v2", 0, 1)).votes, { "0:1": 2 });
  await store.set("reels/abcd1234", {
    id: "abcd1234",
    chains: [{ links: [{ run: done("a") }, { run: done("b") }, { run: done("c") }] }],
  });
  const changed = await table.voteReel("abcd1234", "v1", 0, 2);
  assert.deepEqual(changed.votes, { "0:1": 1, "0:2": 1 });
  assert.equal(changed.yours, "0:2");
  assert.deepEqual(await table.reelVotes("abcd1234", "v2"), { votes: { "0:1": 1, "0:2": 1 }, yours: "0:1" });
});
