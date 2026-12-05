// Integration: the whole table (reducer + effects + caps + storage) plays one Express game.
// The Agent Runner and the AI players are stand-ins HERE ONLY; the live site uses the real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTable } from "../netlify/server/lib/table.mjs";
import { createCaps, CONFIG_KEY, LEDGER_KEY } from "../netlify/server/lib/caps.mjs";
import { memoryStore } from "../netlify/server/lib/store.mjs";
import { PHASE, TIMING } from "../netlify/server/lib/game.mjs";
import { LostInDeploy } from "../netlify/server/lib/runner.mjs";

function harness({ failRound = -1, config = { liveEnabled: true, creditCap: 150, baselineCredits: 82.55, planningCreditsPerRun: 3, dailyRunCap: 9, perIpDailyRunCap: 3 } } = {}) {
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const timers = [];
  const store = memoryStore({ [CONFIG_KEY]: config });
  const caps = createCaps({ store, now: () => clock });
  let n = 0;
  const runner = {
    async run(line, { onStatus }) {
      const i = n++;
      const id = String(i).repeat(24).slice(0, 24).replace(/\d/g, (d) => "abcdef0123"[d]);
      onStatus({ state: "running", id });
      if (i === failRound) throw new LostInDeploy("preview-build-failed", { runId: id, credits: 2.1 });
      return { runId: id, previewUrl: `https://agent-${i}.example`, credits: 1.5, durationMs: 60000, html: `<title>Site ${i}</title><h1>${line}</h1>` };
    },
  };
  const players = {
    firstLine: async () => ({ line: "a museum of almost", model: "test" }),
    lookAndWrite: async (persona, html) => ({ line: `${persona} saw ${html.match(/<h1>(.*)<\/h1>/)?.[1] || "?"}`.slice(0, 100), model: "test" }),
    moderate: async (line) => (/badword/.test(line) ? { ok: false, reason: "no" } : { ok: true }),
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
  return { table, store, fireTimers, tick: (ms) => (clock += ms) };
}

const settle = async (table) => {
  for (let i = 0; i < 20; i++) {
    await table.flush();
    await table.idle();
    await new Promise((r) => setImmediate(r));
  }
};

test("one Express game end to end: judge line -> 3 serial runs -> 2 AI looks -> reveal -> reel saved", async () => {
  const { table, store, fireTimers } = harness();
  const room = table.newRoom({ hostClientId: "judge", hostName: "Judge", ipHash: "iphash1" });
  const sent = [];
  table.attach(room.id, { clientId: "judge", send: (s) => sent.push(JSON.parse(s)) });

  assert.equal((await table.start(room.id, "judge")).error, undefined);
  assert.equal(table.rooms.get(room.id).phase, PHASE.WRITE);

  const rejected = await table.submitLine(room.id, "judge", { text: "badword shop" });
  assert.equal(rejected.error, "rejected");

  await table.submitLine(room.id, "judge", { text: "a bakery that only sells regret", bet: "regret" });
  for (let round = 1; round < 3; round++) {
    await settle(table);
    assert.equal(table.rooms.get(room.id).phase, PHASE.LOOK, `round ${round} look`);
    fireTimers(); // the 20-second look ends
    await settle(table);
  }
  await settle(table);
  const r = table.rooms.get(room.id);
  assert.equal(r.phase, PHASE.REVEAL);
  assert.equal(r.chains[0].links.length, 3);
  assert.deepEqual(r.chains[0].links.map((l) => l.by), ["human", "ai", "ai"]);
  assert.equal(r.chains[0].links[1].line, "juniper saw a bakery that only sells regret");
  assert.ok(r.chains[0].links.every((l) => l.run.state === "done" && l.run.previewUrl));

  const reel = await store.get(`reels/${room.id}`);
  assert.equal(reel.chains[0].links.length, 3);
  assert.deepEqual(await store.get("reels/_index"), [room.id]);
  const ledger = await store.get(LEDGER_KEY);
  assert.equal(ledger.runs.length, 3);
  assert.equal(ledger.totalCredits, 4.5);
  assert.ok(sent.some((m) => m.t === "room" && m.room.phase === "reveal"));
  assert.ok(!JSON.stringify(sent).includes("iphash1"));
  // Stored look copies exist for every run, for the sandboxed 20-second look.
  for (const l of r.chains[0].links) assert.ok((await store.get(`sites/${l.run.id}`)).html);
});

test("kill switch off: Start is refused honestly and nothing runs", async () => {
  const { table, store } = harness({ config: { liveEnabled: false } });
  const room = table.newRoom({ hostClientId: "judge", ipHash: "h" });
  const out = await table.start(room.id, "judge");
  assert.equal(out.error, "killswitch");
  assert.equal(table.rooms.get(room.id).phase, PHASE.PAUSED);
  assert.match(table.rooms.get(room.id).paused.message, /played for real/);
  assert.equal(await store.get(LEDGER_KEY), null);
});

test("a lost run shows as lost, its cost is still booked, unused reservations are released", async () => {
  const { table, store } = harness({ failRound: 0 });
  const room = table.newRoom({ hostClientId: "judge", ipHash: "h" });
  await table.start(room.id, "judge");
  await table.submitLine(room.id, "judge", { text: "a gym for retired clouds" });
  await settle(table);
  const r = table.rooms.get(room.id);
  assert.equal(r.phase, PHASE.REVEAL);
  assert.equal(r.chains[0].links[0].run.state, "lost");
  const ledger = await store.get(LEDGER_KEY);
  assert.equal(ledger.totalCredits, 2.1);
  const day = (await store.list("daily/"))[0];
  assert.equal((await store.get(day)).reservedCredits, 0);
});

test("only the host can start; only the seat in turn can write", async () => {
  const { table } = harness();
  const room = table.newRoom({ hostClientId: "judge", ipHash: "h" });
  assert.equal((await table.start(room.id, "intruder")).error, "host-only");
  await table.start(room.id, "judge");
  assert.equal((await table.submitLine(room.id, "intruder", { text: "hello" })).error, "not-your-turn");
});

test("instance swap: a fresh table resumes a stored mid-game room", async () => {
  const h = harness();
  const room = h.table.newRoom({ hostClientId: "judge", ipHash: "h" });
  await h.table.start(room.id, "judge");
  await h.table.flush();
  // New instance, same storage: loading the room re-arms the judge's write timer.
  const caps = createCaps({ store: h.store });
  const timers = [];
  const t2 = createTable({ store: h.store, runner: {}, players: {}, caps, now: () => Date.parse("2026-12-06T10:00:05Z"), setTimer: (fn, ms) => timers.push(ms) });
  const loaded = await t2.load(room.id);
  assert.equal(loaded.phase, PHASE.WRITE);
  assert.equal(timers.length, 1);
  assert.ok(timers[0] <= TIMING.firstWriteMs);
});
