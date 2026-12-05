// The table: holds rooms in server memory, runs the reducer's effects, fans state out
// over WebSockets, and writes every change to storage so an instance swap loses nothing.

import { randomBytes } from "node:crypto";
import { createRoom, publicRoom, reduce, resumeEffects, PHASE, currentStep } from "./game.mjs";
import { diffStat, htmlTitle, htmlToText } from "./text.mjs";
import { LostInDeploy } from "./runner.mjs";

export const newId = (n = 6) => randomBytes(n).toString("base64url").replace(/[-_]/g, "x");

export function createTable({ store, runner, players, caps, now = Date.now, setTimer = setTimeout, log = () => {} }) {
  const rooms = new Map(); // id -> room
  const sockets = new Map(); // id -> Set<{ send, clientId }>
  const roomMeta = new Map(); // id -> { ip, day, reservedRuns, startedRuns }
  const timers = new Set();
  const inflight = new Set(); // promises the shutdown hook waits for
  let runQueue = Promise.resolve(); // the team has ONE agent run slot: runs go strictly one at a time
  let queueDepth = 0;
  let saving = Promise.resolve();
  let closed = false; // set on shutdown: the next instance owns the rooms from here

  const track = (p) => {
    inflight.add(p);
    p.finally(() => inflight.delete(p));
    return p;
  };

  function persist(room) {
    saving = saving.then(() => store.set(`rooms/${room.id}`, room)).catch((e) => log("persist failed", e.message));
    return track(saving);
  }

  function broadcast(room) {
    const set = sockets.get(room.id);
    if (!set) return;
    for (const s of set) {
      try {
        s.send(JSON.stringify({ t: "room", room: publicRoom(room, s.clientId) }));
      } catch {
        /* closed */
      }
    }
  }

  async function load(id) {
    if (rooms.has(id)) return rooms.get(id);
    const room = await store.get(`rooms/${id}`);
    if (!room) return null;
    if (rooms.has(id)) return rooms.get(id);
    rooms.set(id, room);
    if (room.meta) roomMeta.set(id, room.meta);
    // Picked up after an instance swap: carry on from exactly where it stopped.
    runEffects(room, resumeEffects(room, now()));
    return room;
  }

  function dispatch(id, event) {
    if (closed) return { error: "closed" };
    const room = rooms.get(id);
    if (!room) return { error: "no-room" };
    const out = reduce(room, event, now());
    if (out.room !== room) {
      out.room.meta = roomMeta.get(id) || out.room.meta || null;
      rooms.set(id, out.room);
      persist(out.room);
      broadcast(out.room);
      runEffects(out.room, out.effects);
    }
    return out;
  }

  function runEffects(room, effects) {
    for (const fx of effects) {
      switch (fx.type) {
        case "timer": {
          const t = setTimer(() => {
            timers.delete(t);
            dispatch(room.id, fx.event);
          }, Math.max(0, fx.at - now()));
          timers.add(t);
          break;
        }
        case "aiFirstLine":
          track(
            players.firstLine(fx.persona).then((r) =>
              dispatch(room.id, { type: "line", cursor: fx.cursor, seat: fx.seat, text: r.line, by: fx.autofill ? "autofill" : "ai", model: r.model })
            )
          );
          break;
        case "aiLookWrite":
          track(
            siteHtml(fx.runId)
              .then((html) => players.lookAndWrite(fx.persona, html || ""))
              .then((r) =>
                dispatch(room.id, { type: "line", cursor: fx.cursor, seat: fx.seat, text: r.line, by: fx.autofill ? "autofill" : "ai", model: r.model })
              )
          );
          break;
        case "startRun":
          enqueueRun(room.id, fx);
          break;
        case "saveReel":
          track(saveReel(room.id));
          break;
      }
    }
  }

  function enqueueRun(id, fx) {
    queueDepth++;
    dispatch(id, { type: "runUpdate", chain: fx.chain, round: fx.round, patch: { state: "queued", queue: queueDepth > 1 ? `${queueDepth - 1} run(s) ahead in the factory` : null } });
    const job = async () => {
      queueDepth--;
      const meta = roomMeta.get(id);
      if (meta && !fx.resumeRunId) meta.startedRuns = (meta.startedRuns || 0) + 1;
      try {
        const res = await runner.run(fx.line, {
          resumeRunId: fx.resumeRunId,
          onStatus: (patch) => dispatch(id, { type: "runUpdate", chain: fx.chain, round: fx.round, patch }),
        });
        if (closed) return;
        await store.set(`sites/${res.runId}`, { html: res.html, url: res.previewUrl, at: now() });
        if (res.diff) await store.set(`diffs/${res.runId}`, { patch: res.diff, at: now() });
        siteCache.set(res.runId, res.html);
        await caps.record({ runId: res.runId, credits: res.credits, roomId: id, day: meta?.day });
        dispatch(id, {
          type: "runDone",
          cursor: fx.cursor,
          chain: fx.chain,
          round: fx.round,
          result: { ...res, html: undefined, diff: undefined, diffStat: diffStat(res.diff), siteTitle: htmlTitle(res.html), siteText: htmlToText(res.html) },
        });
      } catch (e) {
        const lost = e instanceof LostInDeploy ? e : new LostInDeploy(`error-${e.message}`);
        log("run lost", lost.reason);
        if (closed) return;
        if (lost.runId) await caps.record({ runId: lost.runId, credits: lost.credits, roomId: id, day: meta?.day, estimated: lost.credits == null });
        dispatch(id, { type: "runLost", cursor: fx.cursor, chain: fx.chain, round: fx.round, reason: lost.reason, runId: lost.runId, credits: lost.credits });
      }
    };
    runQueue = runQueue.then(job, job);
    track(runQueue);
  }

  const siteCache = new Map();
  async function siteHtml(runId) {
    if (!runId) return null;
    if (siteCache.has(runId)) return siteCache.get(runId);
    const s = await store.get(`sites/${runId}`);
    if (s?.html) siteCache.set(runId, s.html);
    return s?.html || null;
  }

  async function saveReel(id) {
    const room = rooms.get(id);
    if (!room || room.phase !== PHASE.REVEAL) return;
    const meta = roomMeta.get(id);
    if (meta?.reservedRuns) {
      await caps.release({ day: meta.day, runs: meta.reservedRuns - (meta.startedRuns || 0) });
      meta.reservedRuns = meta.startedRuns || 0;
    }
    const reel = { id: room.id, playedAt: room.startedAt, endedAt: now(), ...publicRoom(room), kind: meta?.kind || "live" };
    delete reel.youSeat;
    delete reel.host;
    delete reel.yourVote;
    await store.set(`reels/${room.id}`, reel);
    const index = (await store.get("reels/_index")) || [];
    if (!index.includes(room.id)) index.unshift(room.id);
    await store.set("reels/_index", index.slice(0, 200));
  }

  async function startGame(id, room) {
    if (room.phase !== PHASE.LOBBY && room.phase !== PHASE.PAUSED) return { error: "started" };
    const meta = roomMeta.get(id) || {};
    const runsNeeded = room.chains.length * room.rounds;
    const gate = await caps.reserve(meta.ipHash, runsNeeded);
    if (!gate.ok) {
      dispatch(id, { type: "pause", code: gate.code, message: gate.message });
      return { error: gate.code, message: gate.message };
    }
    meta.day = gate.day;
    meta.reservedRuns = runsNeeded;
    roomMeta.set(id, meta);
    return dispatch(id, { type: "start" });
  }

  let votesChain = Promise.resolve();
  const lockVotes = (fn) => {
    const p = votesChain.then(fn, fn);
    votesChain = p.catch(() => {});
    return p;
  };
  const tally = (v) => Object.values(v.by || {}).reduce((acc, k) => ((acc[k] = (acc[k] || 0) + 1), acc), {});

  return {
    rooms,
    newRoom({ hostClientId, hostName, chains = 1, rounds = 3, seats = 3, ipHash, kind = "live" }) {
      const id = newId(6);
      const room = createRoom({ id, now: now(), hostClientId, hostName, chains, rounds, seats });
      roomMeta.set(id, { ipHash, kind, day: null, reservedRuns: 0, startedRuns: 0 });
      room.meta = roomMeta.get(id);
      rooms.set(id, room);
      persist(room);
      return room;
    },
    load,
    dispatch,
    view: (id, clientId) => (rooms.get(id) ? publicRoom(rooms.get(id), clientId) : null),

    // Host presses Start: the caps decide, before a single credit is spent.
    async start(id, clientId) {
      const room = await load(id);
      if (!room) return { error: "no-room" };
      if (room.seats[0]?.clientId !== clientId) return { error: "host-only" };
      return startGame(id, room);
    },

    // A house game (all three seats AI) that seeds a gallery reel. Same caps, same switch,
    // same runs as any live game; only the host check differs (there is no human host).
    async startSeed(id) {
      const room = await load(id);
      if (!room) return { error: "no-room" };
      if (roomMeta.get(id)?.kind !== "seed" || room.seats.some((s) => s.kind !== "ai")) return { error: "not-a-seed-room" };
      return startGame(id, room);
    },

    // Gallery vote for the best mutation of a finished reel: one vote per visitor (salted IP
    // hash) per reel, changeable. Counts only; voters are never exposed.
    voteReel(reelId, voter, chain, round) {
      return lockVotes(async () => {
        const reel = await store.get(`reels/${reelId}`);
        if (!reel) return { error: "no-reel" };
        const link = reel.chains?.[chain]?.links?.[round];
        if (!link || round < 1 || link.run?.state !== "done") return { error: "bad-vote" };
        const v = (await store.get(`votes/${reelId}`)) || { by: {} };
        v.by[voter] = `${chain}:${round}`;
        await store.set(`votes/${reelId}`, v);
        return { votes: tally(v), yours: v.by[voter] };
      });
    },
    async reelVotes(reelId, voter) {
      const v = (await store.get(`votes/${reelId}`)) || { by: {} };
      return { votes: tally(v), yours: voter ? v.by[voter] || null : null };
    },
    // A human's line is screened before it can become a public website.
    async submitLine(id, clientId, { text, bet }) {
      const room = await load(id);
      if (!room) return { error: "no-room" };
      const step = currentStep(room);
      if (!step || room.seats[step.seat]?.clientId !== clientId) return { error: "not-your-turn" };
      if (room.phase !== PHASE.WRITE) return { error: "not-writing" };
      const cursor = room.cursor;
      const mod = await players.moderate(String(text || ""));
      if (!mod.ok) return { error: "rejected", message: mod.reason };
      return dispatch(id, { type: "line", cursor, seat: step.seat, text, bet, by: "human" });
    },

    attach(id, sock) {
      if (!sockets.has(id)) sockets.set(id, new Set());
      sockets.get(id).add(sock);
      const room = rooms.get(id);
      if (room) sock.send(JSON.stringify({ t: "room", room: publicRoom(room, sock.clientId) }));
    },
    detach(id, sock) {
      sockets.get(id)?.delete(sock);
    },
    siteHtml,
    queueDepth: () => queueDepth,

    // Instance shutting down: flush every write; clients reconnect to the next instance.
    // Runs in flight are NOT awaited: the next instance resumes them by run id.
    async drain() {
      for (const t of timers) clearTimeout(t);
      await saving;
      closed = true;
    },
    async flush() {
      await Promise.allSettled([...inflight]);
      await saving;
    },
    idle: () => runQueue,
  };
}
