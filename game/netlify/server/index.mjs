// Lost in Deploy: the game server. A plain Netlify Server handler (no framework adapter).
// Static files (public/) are served by the CDN first; this handles /api/* and /ws.

import { createHash, timingSafeEqual } from "node:crypto";
import { getWebSockets, onShutdown, upgradeWebSocket } from "@netlify/server";
import { blobsStore } from "./lib/store.mjs";
import { createCaps, hashIp } from "./lib/caps.mjs";
import { createRunner } from "./lib/runner.mjs";
import { createPlayers } from "./lib/players.mjs";
import { createTable, newId } from "./lib/table.mjs";

const startedAt = new Date().toISOString();
const log = (...a) => console.log("[lostdeploy]", ...a);

const store = await blobsStore("lostdeploy");
const caps = createCaps({ store });
const token = process.env.NETLIFY_RUNNER_TOKEN || "";
const runner = createRunner({ token, log });
const players = createPlayers({ env: process.env, log });
const table = createTable({ store, runner, players, caps, log });
const SALT = process.env.IP_SALT || "lostdeploy";

onShutdown(async () => {
  await table.drain();
  for (const socket of getWebSockets()) {
    try {
      socket.close(1012, "Server restarting");
    } catch {
      /* already closed */
    }
  }
});

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

// Room-creation throttle per visitor (rooms are free, runs are capped separately).
const roomBuckets = new Map();
function allowRoom(ipHash) {
  const nowMs = Date.now();
  const b = (roomBuckets.get(ipHash) || []).filter((t) => nowMs - t < 3_600_000);
  if (b.length >= 12) return false;
  b.push(nowMs);
  roomBuckets.set(ipHash, b);
  return true;
}

// The seed endpoint is invisible (404) unless the caller holds SEED_KEY (a site env var).
function seedKeyOk(given) {
  const key = process.env.SEED_KEY || "";
  if (key.length < 24 || !given) return false;
  const a = createHash("sha256").update(key).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

const LOOK_CSP =
  "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:";

async function liveStatus(ipHash) {
  if (!token) return { open: false, code: "not-configured", message: "Live runs aren't switched on for this deploy. Every reel on this page was played for real." };
  return caps.status(ipHash);
}

function handleSocket(req, url, ipHash) {
  const roomId = url.searchParams.get("room") || "";
  const clientId = (url.searchParams.get("client") || "").slice(0, 64);
  const { socket, response } = upgradeWebSocket(req, { idleTimeout: 30 });
  const sock = { clientId, send: (s) => socket.send(s) };
  const reply = (o) => {
    try {
      socket.send(JSON.stringify(o));
    } catch {
      /* closed */
    }
  };

  socket.onopen = async () => {
    const room = await table.load(roomId);
    if (!room) {
      reply({ t: "error", code: "no-room", message: "That table doesn't exist (or it has been cleared)." });
      socket.close(4004, "no room");
      return;
    }
    table.attach(roomId, sock);
  };
  socket.onclose = () => table.detach(roomId, sock);
  socket.onmessage = async (ev) => {
    const raw = typeof ev.data === "string" ? ev.data : "";
    if (raw.length > 2000) return reply({ t: "error", code: "too-big" });
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.t === "ping") return reply({ t: "pong", at: Date.now() });
    if (!clientId) return reply({ t: "error", code: "no-client" });
    let out;
    if (msg.t === "join") out = table.dispatch(roomId, { type: "join", clientId, name: msg.name });
    else if (msg.t === "leave") out = table.dispatch(roomId, { type: "leave", clientId });
    else if (msg.t === "start") {
      if (!token) out = table.dispatch(roomId, { type: "pause", code: "not-configured", message: (await liveStatus(ipHash)).message });
      else out = await table.start(roomId, clientId);
    } else if (msg.t === "line") out = await table.submitLine(roomId, clientId, { text: msg.text, bet: msg.bet });
    else if (msg.t === "vote") out = table.dispatch(roomId, { type: "vote", clientId, chain: msg.chain | 0, round: msg.round | 0 });
    if (out?.error) reply({ t: "error", code: out.error, message: out.message || null });
  };
  return response;
}

export default async (req, context) => {
  const url = new URL(req.url);
  const path = url.pathname;
  const ipHash = hashIp(context?.ip, SALT);

  if (path === "/ws") {
    if (req.headers.get("upgrade") !== "websocket") return new Response("WebSocket only", { status: 426 });
    return handleSocket(req, url, ipHash);
  }

  if (path === "/api/health") return json({
      ok: true,
      instanceStartedAt: startedAt,
      region: context?.server?.region || null,
      // Presence only, never values.
      runnerConfigured: !!token,
      aiGatewayConfigured: !!(process.env.GOOGLE_GEMINI_BASE_URL || process.env.NETLIFY_AI_GATEWAY_URL),
    });

  if (path === "/api/status" && req.method === "GET") {
    const live = await liveStatus(ipHash);
    return json({ live, queue: table.queueDepth(), instanceStartedAt: startedAt });
  }

  if (path === "/api/rooms" && req.method === "POST") {
    if (!allowRoom(ipHash)) return json({ error: "slow-down", message: "Too many tables from this connection. Try again in a bit." }, 429);
    let body = {};
    try {
      body = await req.json();
    } catch {
      /* empty body is fine */
    }
    const clientId = String(body.clientId || "").slice(0, 64) || newId(12);
    const room = table.newRoom({ hostClientId: clientId, hostName: String(body.name || "You").slice(0, 20), ipHash });
    return json({ room: table.view(room.id, clientId), clientId }, 201);
  }

  let m = path.match(/^\/api\/rooms\/([A-Za-z0-9]{4,16})$/);
  if (m && req.method === "GET") {
    const room = await table.load(m[1]);
    if (!room) return json({ error: "no-room" }, 404);
    return json({ room: table.view(m[1], url.searchParams.get("client")) });
  }

  // The 20-second look: a stored copy of the real preview's HTML, served sandboxed
  // (agent previews refuse to be framed outside *.netlify.com). Only runs this game made.
  m = path.match(/^\/api\/look\/([a-f0-9]{24})$/);
  if (m) {
    const site = await store.get(`sites/${m[1]}`);
    if (!site?.html) return new Response("Not found", { status: 404 });
    return new Response(site.html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": LOOK_CSP,
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=86400, immutable",
        "x-original-url": site.url,
      },
    });
  }

  // "What the agent changed": the run's own diff from getAgentRunnerDiff, for runs this game made.
  m = path.match(/^\/api\/diff\/([a-f0-9]{24})$/);
  if (m) {
    if (!(await store.get(`sites/${m[1]}`))) return new Response("Not found", { status: 404 });
    let d = await store.get(`diffs/${m[1]}`);
    if (!d?.patch && token) {
      const patch = await runner.diff(m[1]).catch(() => null);
      if (patch) {
        d = { patch, at: Date.now() };
        await store.set(`diffs/${m[1]}`, d);
      }
    }
    if (!d?.patch) return new Response("Diff not available", { status: 404 });
    return new Response(d.patch, {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400, immutable", "x-content-type-options": "nosniff" },
    });
  }

  // House games that seed the gallery: all three seats AI, same caps and kill switch as live play.
  if (path === "/api/seed" && req.method === "POST") {
    if (!seedKeyOk(req.headers.get("x-seed-key"))) return json({ error: "not-found" }, 404);
    if (!token) return json({ error: "not-configured" }, 503);
    let body = {};
    try {
      body = await req.json();
    } catch {
      /* defaults */
    }
    const chains = Math.min(3, Math.max(1, body.chains | 0 || 3));
    const rounds = Math.min(5, Math.max(2, body.rounds | 0 || 3));
    const room = table.newRoom({ hostClientId: null, chains, rounds, seats: 3, ipHash, kind: "seed" });
    const out = await table.startSeed(room.id);
    if (out?.error) return json({ error: out.error, message: out.message || null, room: room.id }, 409);
    return json({ room: room.id, chains, rounds }, 201);
  }

  if (path === "/api/reels" && req.method === "GET") {
    const index = (await store.get("reels/_index")) || [];
    const reels = [];
    for (const id of index.slice(0, 24)) {
      const r = await store.get(`reels/${id}`);
      if (r) reels.push({ ...r, galleryVotes: (await table.reelVotes(id)).votes });
    }
    return json({ reels }, 200, { "cache-control": "public, max-age=30" });
  }

  m = path.match(/^\/api\/reels\/([A-Za-z0-9]{4,16})\/vote$/);
  if (m && req.method === "POST") {
    let body = {};
    try {
      body = await req.json();
    } catch {
      /* invalid */
    }
    const out = await table.voteReel(m[1], ipHash, body.chain | 0, body.round | 0);
    if (out.error) return json(out, out.error === "no-reel" ? 404 : 400);
    return json(out);
  }

  m = path.match(/^\/api\/reels\/([A-Za-z0-9]{4,16})$/);
  if (m) {
    const r = await store.get(`reels/${m[1]}`);
    if (!r) return json({ error: "no-reel" }, 404);
    const v = await table.reelVotes(m[1], ipHash);
    return json({ reel: { ...r, galleryVotes: v.votes }, yourVote: v.yours });
  }

  return json({ error: "not-found" }, 404);
};

export const config = {
  path: ["/api/*", "/ws"],
};
