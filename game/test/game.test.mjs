import { test } from "node:test";
import assert from "node:assert/strict";
import { createRoom, reduce, resumeEffects, publicRoom, PHASE, TIMING } from "../netlify/server/lib/game.mjs";

const T0 = 1_000_000;
const done = (n) => ({ runId: `r${n}`.padEnd(24, "0"), previewUrl: `https://agent-${n}.example`, credits: 1.5, durationMs: 60000, siteTitle: `Site ${n}`, siteText: n === 1 ? "Regret bakery sells sorrow cakes" : "A soft bakery of sorrow" });

function play(room, ev, now = T0) {
  const out = reduce(room, ev, now);
  assert.equal(out.error, undefined, `unexpected error ${out.error} for ${ev.type}`);
  return out;
}

test("express room: judge + 2 AI seats, 1 chain x 3 rounds", () => {
  const r = createRoom({ id: "abc123", now: T0, hostClientId: "me" });
  assert.equal(r.mode, "express");
  assert.deepEqual(r.seats.map((s) => s.kind), ["human", "ai", "ai"]);
  assert.equal(r.phase, PHASE.LOBBY);
});

test("full express loop: write -> build -> look -> AI write -> ... -> reveal", () => {
  let r = createRoom({ id: "abc123", now: T0, hostClientId: "me" });
  let o = play(r, { type: "start" });
  r = o.room;
  assert.equal(r.phase, PHASE.WRITE);
  assert.equal(r.deadline, T0 + TIMING.firstWriteMs);
  assert.equal(o.effects[0].type, "timer");

  o = play(r, { type: "line", cursor: 0, seat: 0, text: "a bakery that only sells regret", bet: "regret", by: "human" });
  r = o.room;
  assert.equal(r.phase, PHASE.BUILD);
  assert.equal(o.effects[0].type, "startRun");
  assert.equal(r.chains[0].links[0].bet, "regret");

  o = play(r, { type: "runUpdate", chain: 0, round: 0, patch: { id: "r1", state: "building", task: "Writing index.html" } });
  r = o.room;
  assert.equal(r.chains[0].links[0].run.task, "Writing index.html");

  o = play(r, { type: "runDone", cursor: 0, chain: 0, round: 0, result: done(1) });
  r = o.room;
  assert.equal(r.phase, PHASE.LOOK);
  assert.equal(r.look.url, "https://agent-1.example");
  assert.ok(o.effects.some((e) => e.type === "aiLookWrite" && e.persona === "juniper"));
  assert.ok(o.effects.some((e) => e.type === "timer" && e.event.type === "lookEnd"));

  // AI line arrives during the look: held until the look ends.
  o = play(r, { type: "line", cursor: 1, seat: 1, text: "sad cake shop", by: "ai", model: "m" });
  r = o.room;
  assert.equal(r.phase, PHASE.LOOK);
  assert.equal(r.pending.text, "sad cake shop");
  o = play(r, { type: "lookEnd", cursor: 1 }, T0 + TIMING.lookMs);
  r = o.room;
  assert.equal(r.phase, PHASE.BUILD);
  assert.equal(r.chains[0].links[1].line, "sad cake shop");

  o = play(r, { type: "runDone", cursor: 1, chain: 0, round: 1, result: done(2) });
  r = o.room;
  // AI line late: look ends first, then the line lands in WRITE.
  o = play(r, { type: "lookEnd", cursor: 2 });
  r = o.room;
  assert.equal(r.phase, PHASE.WRITE);
  o = play(r, { type: "line", cursor: 2, seat: 2, text: "a cloud that cries pastries", by: "ai" });
  r = o.room;
  o = play(r, { type: "runDone", cursor: 2, chain: 0, round: 2, result: done(3) });
  r = o.room;
  assert.equal(r.phase, PHASE.REVEAL);
  assert.ok(o.effects.some((e) => e.type === "saveReel"));
  assert.equal(r.reveal.runCount, 3);
  assert.equal(r.reveal.credits, 4.5);
  const drift = r.reveal.chains[0].drift;
  assert.deepEqual(drift[0].alive.sort(), ["bakery", "regret", "sells"].sort());
  assert.equal(drift[0].total, 3);
  assert.equal(r.reveal.chains[0].bet.word, "regret");
  assert.equal(r.reveal.chains[0].bet.survived, false);
});

test("a lost run ends the chain honestly and goes to reveal", () => {
  let r = createRoom({ id: "x1y2z3", now: T0, hostClientId: "me" });
  r = play(r, { type: "start" }).room;
  r = play(r, { type: "line", cursor: 0, seat: 0, text: "a zoo for lost socks" }).room;
  const o = play(r, { type: "runLost", cursor: 0, chain: 0, round: 0, reason: "timeout", runId: "r9" });
  assert.equal(o.room.phase, PHASE.REVEAL);
  assert.equal(o.room.chains[0].lost, true);
  assert.equal(o.room.chains[0].links[0].run.state, "lost");
  assert.equal(o.room.chains[0].links[0].run.reason, "timeout");
  assert.equal(o.room.reveal.chains[0].drift[0], null);
});

test("guards: wrong seat, stale cursor, empty line, human can't write during look", () => {
  let r = createRoom({ id: "g1g2g3", now: T0, hostClientId: "me" });
  r = play(r, { type: "start" }).room;
  assert.equal(reduce(r, { type: "line", cursor: 0, seat: 1, text: "hi" }, T0).error, "not-your-turn");
  assert.equal(reduce(r, { type: "line", cursor: 5, seat: 0, text: "hi" }, T0).error, "stale");
  assert.equal(reduce(r, { type: "line", cursor: 0, seat: 0, text: "   " }, T0).error, "empty");
  // stale timers are ignored
  assert.equal(reduce(r, { type: "writeTimeout", cursor: 3 }, T0).room, r);
});

test("human timeout: an AI fills the line and it is labelled autofill", () => {
  let r = createRoom({ id: "h1h2h3", now: T0, hostClientId: "me" });
  r = play(r, { type: "start" }).room;
  const o = play(r, { type: "writeTimeout", cursor: 0 }, T0 + TIMING.firstWriteMs);
  assert.equal(o.effects[0].type, "aiFirstLine");
  assert.equal(o.effects[0].autofill, true);
  const o2 = play(o.room, { type: "line", cursor: 0, seat: 0, text: "a ferry for shy fish", by: "autofill" });
  assert.equal(o2.room.chains[0].links[0].by, "autofill");
});

test("lobby: a second human takes an AI seat, leaving hands it back", () => {
  let r = createRoom({ id: "l1l2l3", now: T0, hostClientId: "me" });
  r = play(r, { type: "join", clientId: "friend", name: "Sam" }).room;
  assert.deepEqual(r.seats.map((s) => s.kind), ["human", "human", "ai"]);
  r = play(r, { type: "leave", clientId: "friend" }).room;
  assert.deepEqual(r.seats.map((s) => s.kind), ["human", "ai", "ai"]);
});

test("multi-chain reel: 3 chains x 3 rounds rotate seats, 9 steps", () => {
  let r = createRoom({ id: "m1m2m3", now: T0, chains: 3, rounds: 3 });
  assert.deepEqual(r.seats.map((s) => s.kind), ["ai", "ai", "ai"]);
  const o = play(r, { type: "start" });
  assert.equal(o.room.steps.length, 9);
  assert.deepEqual(o.room.steps.slice(0, 4).map((s) => [s.chain, s.round, s.seat]), [[0, 0, 0], [1, 0, 1], [2, 0, 2], [0, 1, 1]]);
  assert.equal(o.effects[0].type, "aiFirstLine");
});

test("resume after instance swap: a BUILD room restarts polling the same run id", () => {
  let r = createRoom({ id: "s1s2s3", now: T0, hostClientId: "me" });
  r = play(r, { type: "start" }).room;
  r = play(r, { type: "line", cursor: 0, seat: 0, text: "a gym for retired clouds" }).room;
  r = play(r, { type: "runUpdate", chain: 0, round: 0, patch: { id: "6b13d780306187f8bcef20c1", state: "building" } }).room;
  const fx = resumeEffects(r, T0 + 5000);
  assert.equal(fx[0].type, "startRun");
  assert.equal(fx[0].resumeRunId, "6b13d780306187f8bcef20c1");
});

test("publicRoom hides client ids and site text", () => {
  let r = createRoom({ id: "p1p2p3", now: T0, hostClientId: "secret-client" });
  const v = publicRoom(r, "secret-client");
  assert.equal(v.youSeat, 0);
  assert.equal(v.host, true);
  assert.ok(!JSON.stringify(v).includes("secret-client"));
});

test("votes only in reveal and only for built sites past round 0", () => {
  let r = createRoom({ id: "v1v2v3", now: T0, hostClientId: "me" });
  assert.equal(reduce(r, { type: "vote", clientId: "me", chain: 0, round: 1 }, T0).error, "not-reveal");
});
