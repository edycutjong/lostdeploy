// The round loop as a pure state machine: reduce(room, event, now) -> { room, effects }.
// No I/O here. The table (table.mjs) runs the effects: start an Agent Runner, ask an AI
// player for a line, set a timer, save the reel.

import { cleanLine, contentWords, measureDrift, wordSurvives, LINE_MAX } from "./text.mjs";

export const PHASE = Object.freeze({
  LOBBY: "lobby",
  WRITE: "write",
  BUILD: "build",
  LOOK: "look",
  REVEAL: "reveal",
  PAUSED: "paused",
});

export const TIMING = Object.freeze({
  lookMs: 20_000, // the 20-second look at the neighbour's site
  firstWriteMs: 120_000, // time to write the opening line
  writeMs: 60_000, // time to write a line after a look
});

export const AI_PLAYERS = Object.freeze([
  { name: "Juniper", persona: "juniper", blurb: "reads every word, reports it straight" },
  { name: "Otto", persona: "otto", blurb: "skims, then exaggerates the loudest detail" },
  { name: "Wren", persona: "wren", blurb: "notices one odd detail and builds everything on it" },
]);

const clone = (x) => structuredClone(x);

export function createRoom({ id, now, hostClientId = null, hostName = "You", chains = 1, rounds = 3, seats = 3 }) {
  if (chains < 1 || chains > seats) throw new Error("chains must be 1..seats");
  if (rounds < 2 || rounds > 5) throw new Error("rounds must be 2..5");
  const seatList = [];
  let ai = 0;
  for (let i = 0; i < seats; i++) {
    if (i === 0 && hostClientId) {
      seatList.push({ kind: "human", name: hostName, clientId: hostClientId });
    } else {
      const p = AI_PLAYERS[ai++ % AI_PLAYERS.length];
      seatList.push({ kind: "ai", name: p.name, persona: p.persona });
    }
  }
  return {
    v: 1,
    id,
    createdAt: now,
    phase: PHASE.LOBBY,
    mode: chains === 1 && rounds === 3 ? "express" : `${chains}x${rounds}`,
    rounds,
    seats: seatList,
    chains: Array.from({ length: chains }, (_, c) => ({ start: c % seats, links: [], lost: false })),
    steps: [],
    cursor: -1,
    deadline: null,
    look: null,
    pending: null, // an AI line that arrived during the look, applied when the look ends
    paused: null,
    reveal: null,
    votes: {},
  };
}

function buildSteps(room) {
  const steps = [];
  const S = room.seats.length;
  for (let r = 0; r < room.rounds; r++) {
    for (let c = 0; c < room.chains.length; c++) {
      steps.push({ chain: c, round: r, seat: (room.chains[c].start + r) % S });
    }
  }
  return steps;
}

export function currentStep(room) {
  return room.cursor >= 0 && room.cursor < room.steps.length ? room.steps[room.cursor] : null;
}

function prevLink(room, step) {
  return room.chains[step.chain].links[step.round - 1] || null;
}

// Enter step `cursor`, skipping steps on chains that are already lost.
function enterStep(room, now, effects) {
  while (room.cursor < room.steps.length) {
    const step = room.steps[room.cursor];
    if (!room.chains[step.chain].lost) break;
    room.cursor++;
  }
  const step = currentStep(room);
  if (!step) return enterReveal(room, now, effects);
  const seat = room.seats[step.seat];
  room.pending = null;
  if (step.round === 0) {
    room.phase = PHASE.WRITE;
    room.look = null;
    if (seat.kind === "ai") {
      room.deadline = null;
      effects.push({ type: "aiFirstLine", cursor: room.cursor, seat: step.seat, persona: seat.persona });
    } else {
      room.deadline = now + TIMING.firstWriteMs;
      effects.push({ type: "timer", at: room.deadline, event: { type: "writeTimeout", cursor: room.cursor } });
    }
    return;
  }
  const prev = prevLink(room, step);
  room.phase = PHASE.LOOK;
  room.look = { chain: step.chain, round: step.round - 1, runId: prev.run.id, url: prev.run.previewUrl, until: now + TIMING.lookMs };
  room.deadline = room.look.until;
  effects.push({ type: "timer", at: room.look.until, event: { type: "lookEnd", cursor: room.cursor } });
  if (seat.kind === "ai") {
    effects.push({ type: "aiLookWrite", cursor: room.cursor, seat: step.seat, persona: seat.persona, runId: prev.run.id });
  }
}

function enterReveal(room, now, effects) {
  room.phase = PHASE.REVEAL;
  room.deadline = null;
  room.look = null;
  room.pending = null;
  room.reveal = computeReveal(room, now);
  effects.push({ type: "saveReel" });
}

export function computeReveal(room, now) {
  const chains = room.chains.map((ch) => {
    const first = ch.links[0]?.line || "";
    const texts = ch.links.map((l) => (l.run?.state === "done" ? l.siteText ?? "" : null));
    const drift = measureDrift(first, texts);
    const bet = ch.links[0]?.bet || null;
    const lastDone = [...ch.links].reverse().find((l) => l.run?.state === "done");
    return {
      firstWords: contentWords(first).map((w) => w.word),
      drift,
      bet: bet ? { word: bet, survived: lastDone ? wordSurvives(bet, lastDone.siteText) : false } : null,
      lost: ch.lost,
    };
  });
  const runs = room.chains.flatMap((ch) => ch.links.map((l) => l.run).filter((r) => r && r.id));
  const credits = runs.reduce((s, r) => s + (typeof r.credits === "number" ? r.credits : 0), 0);
  return { at: now, chains, runCount: runs.length, credits: Math.round(credits * 1e4) / 1e4 };
}

function applyLine(room, now, effects, { seat, text, by, bet = null, model = null }) {
  const step = currentStep(room);
  const line = cleanLine(text);
  const link = {
    round: step.round,
    seat,
    author: room.seats[seat].name,
    line,
    by, // "human" | "ai" | "autofill"
    model,
    bet: step.round === 0 && bet ? cleanLine(bet).split(" ")[0].toLowerCase() : null,
    writtenAt: now,
    run: { state: "queued", id: null, previewUrl: null, credits: null, task: null, steps: [], startedAt: null, endedAt: null },
  };
  room.chains[step.chain].links[step.round] = link;
  room.phase = PHASE.BUILD;
  room.deadline = null;
  room.look = null;
  room.pending = null;
  effects.push({ type: "startRun", cursor: room.cursor, chain: step.chain, round: step.round, line });
}

function advance(room, now, effects) {
  room.cursor++;
  enterStep(room, now, effects);
}

export function reduce(input, event, now) {
  const room = clone(input);
  const effects = [];
  const step = currentStep(room);
  const stale = (e) => typeof e.cursor === "number" && e.cursor !== room.cursor;

  switch (event.type) {
    case "join": {
      if (room.phase !== PHASE.LOBBY) return { room: input, effects, error: "started" };
      if (room.seats.some((s) => s.clientId === event.clientId)) return { room: input, effects };
      const idx = room.seats.findIndex((s) => s.kind === "ai");
      if (idx < 0) return { room: input, effects, error: "full" };
      room.seats[idx] = { kind: "human", name: cleanLine(event.name).slice(0, 20) || `Player ${idx + 1}`, clientId: event.clientId };
      return { room, effects };
    }
    case "leave": {
      // A human leaving the lobby hands the seat back to an AI player.
      if (room.phase !== PHASE.LOBBY) return { room: input, effects };
      const idx = room.seats.findIndex((s) => s.clientId === event.clientId);
      if (idx <= 0) return { room: input, effects };
      const used = new Set(room.seats.map((s) => s.persona).filter(Boolean));
      const p = AI_PLAYERS.find((a) => !used.has(a.persona)) || AI_PLAYERS[0];
      room.seats[idx] = { kind: "ai", name: p.name, persona: p.persona };
      return { room, effects };
    }
    case "start": {
      if (room.phase !== PHASE.LOBBY && room.phase !== PHASE.PAUSED) return { room: input, effects, error: "started" };
      room.steps = buildSteps(room);
      room.cursor = 0;
      room.paused = null;
      room.startedAt = now;
      enterStep(room, now, effects);
      return { room, effects };
    }
    case "pause": {
      // Live play refused (kill switch, cap): an honest stop, never a fake game.
      room.phase = PHASE.PAUSED;
      room.paused = { code: event.code, message: event.message, at: now };
      return { room, effects };
    }
    case "line": {
      if (!step || stale(event)) return { room: input, effects, error: "stale" };
      if (event.seat !== step.seat) return { room: input, effects, error: "not-your-turn" };
      const text = cleanLine(event.text);
      if (!text) return { room: input, effects, error: "empty" };
      if (room.phase === PHASE.LOOK) {
        if (room.seats[step.seat].kind !== "ai") return { room: input, effects, error: "look-first" };
        room.pending = { text, by: event.by || "ai", model: event.model || null };
        return { room, effects };
      }
      if (room.phase !== PHASE.WRITE) return { room: input, effects, error: "not-writing" };
      applyLine(room, now, effects, { seat: step.seat, text, by: event.by || "human", bet: event.bet, model: event.model });
      return { room, effects };
    }
    case "lookEnd": {
      if (!step || stale(event) || room.phase !== PHASE.LOOK) return { room: input, effects };
      const seat = room.seats[step.seat];
      if (room.pending) {
        applyLine(room, now, effects, { seat: step.seat, ...room.pending });
        return { room, effects };
      }
      room.phase = PHASE.WRITE;
      room.look = null;
      if (seat.kind === "human") {
        room.deadline = now + TIMING.writeMs;
        effects.push({ type: "timer", at: room.deadline, event: { type: "writeTimeout", cursor: room.cursor } });
      } else {
        room.deadline = null; // the AI line is still on its way; it lands as a normal "line" event
      }
      return { room, effects };
    }
    case "writeTimeout": {
      if (!step || stale(event) || room.phase !== PHASE.WRITE) return { room: input, effects };
      if (room.seats[step.seat].kind !== "human") return { room: input, effects };
      // The human ran out of time: an AI player fills the line, and the reel says so.
      room.deadline = null;
      room.autofill = { cursor: room.cursor };
      effects.push(
        step.round === 0
          ? { type: "aiFirstLine", cursor: room.cursor, seat: step.seat, persona: "juniper", autofill: true }
          : { type: "aiLookWrite", cursor: room.cursor, seat: step.seat, persona: "juniper", runId: prevLink(room, step).run.id, autofill: true }
      );
      return { room, effects };
    }
    case "runUpdate": {
      const link = room.chains[event.chain]?.links[event.round];
      if (!link || link.run.state === "done" || link.run.state === "lost") return { room: input, effects };
      const p = event.patch || {};
      if (p.id) link.run.id = p.id;
      if (p.state) link.run.state = p.state;
      if (p.task !== undefined) link.run.task = p.task ? String(p.task).slice(0, 160) : null;
      if (Array.isArray(p.steps)) link.run.steps = p.steps.slice(-6).map((s) => String(s).slice(0, 120));
      if (p.startedAt && !link.run.startedAt) link.run.startedAt = p.startedAt;
      if (p.queue !== undefined) link.run.queue = p.queue;
      return { room, effects };
    }
    case "runDone": {
      const link = room.chains[event.chain]?.links[event.round];
      if (!link || stale(event)) return { room: input, effects };
      const r = event.result;
      link.run = {
        ...link.run,
        state: "done",
        id: r.runId,
        previewUrl: r.previewUrl,
        credits: r.credits,
        title: r.title || null,
        durationMs: r.durationMs,
        diff: r.diffStat || null,
        endedAt: now,
        task: null,
        queue: null,
      };
      link.siteTitle = r.siteTitle || null;
      link.siteText = (r.siteText || "").slice(0, 6000);
      advance(room, now, effects);
      return { room, effects };
    }
    case "runLost": {
      const link = room.chains[event.chain]?.links[event.round];
      if (!link || stale(event)) return { room: input, effects };
      link.run = { ...link.run, state: "lost", reason: event.reason || "unknown", id: event.runId || link.run.id, credits: event.credits ?? link.run.credits, endedAt: now, task: null, queue: null };
      room.chains[event.chain].lost = true;
      advance(room, now, effects);
      return { room, effects };
    }
    case "vote": {
      if (room.phase !== PHASE.REVEAL) return { room: input, effects, error: "not-reveal" };
      const link = room.chains[event.chain]?.links[event.round];
      if (!link || link.run?.state !== "done" || event.round === 0) return { room: input, effects, error: "bad-vote" };
      room.votes[event.clientId] = `${event.chain}:${event.round}`;
      return { room, effects };
    }
    default:
      return { room: input, effects, error: "unknown-event" };
  }
}

// After an instance swap the room comes back from storage. These are the effects that
// carry it on from exactly where it stopped.
export function resumeEffects(room, now) {
  const effects = [];
  const step = currentStep(room);
  if (!step) return effects;
  const seat = room.seats[step.seat];
  if (room.phase === PHASE.BUILD) {
    const link = room.chains[step.chain].links[step.round];
    effects.push({ type: "startRun", cursor: room.cursor, chain: step.chain, round: step.round, line: link.line, resumeRunId: link.run.id || null });
  } else if (room.phase === PHASE.LOOK) {
    effects.push({ type: "timer", at: Math.max(now, room.look.until), event: { type: "lookEnd", cursor: room.cursor } });
    if (seat.kind === "ai" && !room.pending) {
      effects.push({ type: "aiLookWrite", cursor: room.cursor, seat: step.seat, persona: seat.persona, runId: room.look.runId });
    }
  } else if (room.phase === PHASE.WRITE) {
    if (seat.kind === "ai" || room.autofill?.cursor === room.cursor) {
      effects.push(
        step.round === 0
          ? { type: "aiFirstLine", cursor: room.cursor, seat: step.seat, persona: seat.persona || "juniper", autofill: seat.kind === "human" }
          : { type: "aiLookWrite", cursor: room.cursor, seat: step.seat, persona: seat.persona || "juniper", runId: prevLink(room, step).run.id, autofill: seat.kind === "human" }
      );
    } else if (room.deadline) {
      effects.push({ type: "timer", at: Math.max(now, room.deadline), event: { type: "writeTimeout", cursor: room.cursor } });
    }
  }
  return effects;
}

// What clients see: no client ids, no full site text.
export function publicRoom(room, viewerClientId = null) {
  return {
    id: room.id,
    phase: room.phase,
    mode: room.mode,
    rounds: room.rounds,
    createdAt: room.createdAt,
    startedAt: room.startedAt || null,
    cursor: room.cursor,
    step: currentStep(room),
    totalSteps: room.steps.length,
    deadline: room.deadline,
    look: room.look,
    paused: room.paused,
    youSeat: viewerClientId ? room.seats.findIndex((s) => s.clientId === viewerClientId) : -1,
    host: viewerClientId ? room.seats[0]?.clientId === viewerClientId : false,
    seats: room.seats.map((s) => ({ kind: s.kind, name: s.name, persona: s.persona || null })),
    chains: room.chains.map((ch) => ({
      lost: ch.lost,
      links: ch.links.map((l) => ({
        round: l.round,
        seat: l.seat,
        author: l.author,
        line: l.line,
        by: l.by,
        model: l.model,
        bet: l.bet,
        siteTitle: l.siteTitle || null,
        run: l.run,
      })),
    })),
    reveal: room.reveal,
    votes: Object.values(room.votes || {}).reduce((acc, k) => ((acc[k] = (acc[k] || 0) + 1), acc), {}),
    yourVote: viewerClientId ? room.votes?.[viewerClientId] || null : null,
    lineMax: LINE_MAX,
  };
}
