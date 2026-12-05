// Lost in Deploy client: home + reels, and the live table over WebSocket.
import { allReels, initGallery, playDays, restartFeatured } from "./reels.js";
import { initLookRound } from "./lookround.js";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (id) => (id ? `${id.slice(0, 8)}…` : "");
const fmtDate = (ms) => new Date(ms).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

const clientId = (() => {
  let id = localStorage.getItem("ld-client");
  if (!id) {
    id = crypto.randomUUID().replace(/-/g, "");
    localStorage.setItem("ld-client", id);
  }
  return id;
})();

let room = null;
let ws = null;
let wsTimer = null;
let tickTimer = null;
let lastError = null;
let draft = { text: "", bet: "" };

// ---------- cold start ----------
// The "Waking the table…" card only shows for actions the player is waiting on (opening a
// table); background calls (status, reels) never cover the gallery.
async function api(path, opts, { overlay = false } = {}) {
  const slow = overlay ? setTimeout(() => ($("#waking").hidden = false), 600) : null;
  try {
    const res = await fetch(path, opts);
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    clearTimeout(slow);
    $("#waking").hidden = true;
  }
}

let liveOpen = null;
// Closed is the default (it is what the static HTML says); the button only opens a table
// once the server has said the live table is open.
function closedText(live = {}) {
  const days = playDays();
  const when = days.length ? ` on ${days.join(" and ")}` : "";
  return live.code && !["killswitch", "not-configured"].includes(live.code) && live.message
    ? live.message
    : `Live games are paused while the site is judged: on our Free Netlify plan every real game spends credits and agent runs go one at a time. Every reel below was played for real${when}; each card is the actual site an Agent Runner built.`;
}
let statusPromise = null;
function setClosed(live) {
  const msg = $("#live-msg");
  msg.innerHTML = `<span class="lm-long"></span><span class="lm-short">Live games are paused while judged (Free plan: credits per game, one agent run at a time). Every reel below was played for real.</span>`;
  msg.querySelector(".lm-long").textContent = closedText(live);
}
async function refreshStatus() {
  const { body } = await api("/api/status");
  const live = body.live || { open: false };
  liveOpen = !!live.open;
  const pill = $("#live-pill");
  pill.textContent = live.open ? "Live table open" : "Live games paused";
  pill.className = `pill ${live.open ? "on" : "off"}`;
  const msg = $("#live-msg");
  msg.hidden = live.open;
  $("#cta-note").hidden = !live.open;
  if (!live.open) setClosed(live);
  $("#play").textContent = live.open ? "Play Express" : "Watch a real game";
  // Closed: the zero-credit look round is the one thing a visitor can actually play, so it leads.
  $("#play").classList.toggle("primary", !!live.open);
  $("#try-look").classList.toggle("primary", !live.open);
  return live;
}

// ---------- room ----------
async function openRoom(id) {
  $("#home").hidden = true;
  $("#room").hidden = false;
  $("#room-code").textContent = id;
  history.replaceState(null, "", `/?room=${id}`);
  const { status, body } = await api(`/api/rooms/${id}?client=${clientId}`, undefined, { overlay: true });
  if (status !== 200) {
    $("#stage").innerHTML = `<div class="card warn">That table doesn't exist any more. <a href="/">Start a new one</a>.</div>`;
    return;
  }
  room = body.room;
  render();
  connect(id);
}

function connect(id) {
  clearTimeout(wsTimer);
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws?room=${id}&client=${clientId}`);
  ws.addEventListener("open", () => {
    lastError = null;
    $("#phase").classList.remove("offline");
  });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.t === "room") {
      room = msg.room;
      render();
    } else if (msg.t === "error") {
      lastError = msg.message || errorText(msg.code);
      render();
    }
  });
  ws.addEventListener("close", (ev) => {
    if (ev.code === 4004) return;
    $("#phase").classList.add("offline");
    // 1012 = the server is swapping instances: reconnect straight away.
    wsTimer = setTimeout(() => connect(id), ev.code === 1012 ? 0 : 1500);
  });
}
setInterval(() => ws?.readyState === 1 && ws.send(JSON.stringify({ t: "ping" })), 20000);

const send = (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o));

function errorText(code) {
  return (
    {
      "not-your-turn": "It's not your turn.",
      "look-first": "Look first: you can write when the 20 seconds are up.",
      empty: "Write something first.",
      started: "This game has already started.",
      full: "This table is full.",
      "host-only": "Only the host can start the game.",
    }[code] || "Something went wrong. Try again."
  );
}

const PHASE_LABEL = {
  lobby: "Waiting to start",
  write: "Writing",
  build: "An Agent Runner is building",
  look: "The 20-second look",
  reveal: "Reveal",
  paused: "Paused",
};

function seatName(i) {
  return room.seats[i]?.name || `Seat ${i + 1}`;
}

function render() {
  if (!room) return;
  const step = room.step;
  $("#phase").textContent = `${PHASE_LABEL[room.phase] || room.phase}${step ? ` · round ${step.round + 1} of ${room.rounds}` : ""}`;
  $("#seats").innerHTML = room.seats
    .map((s, i) => {
      const active = step && step.seat === i && room.phase !== "reveal";
      return `<div class="seat ${s.kind} ${active ? "active" : ""} ${room.youSeat === i ? "you" : ""}">
        <span class="avatar ${esc(s.persona || "human")}">${esc(s.name[0] || "?")}</span>
        <span><b>${esc(s.name)}</b>${room.youSeat === i ? " (you)" : ""}<small>${s.kind === "ai" ? "AI player" : "human"}</small></span>
      </div>`;
    })
    .join("");
  renderStage();
  renderTrack();
  clearInterval(tickTimer);
  if (room.deadline || room.phase === "build") tickTimer = setInterval(tick, 250);
  tick();
}

function tick() {
  const el = document.querySelector("[data-countdown]");
  if (el && room.deadline) {
    const left = Math.max(0, room.deadline - Date.now());
    el.textContent = `${Math.ceil(left / 1000)}s`;
    const bar = document.querySelector("[data-bar]");
    if (bar) bar.style.transform = `scaleX(${left / Number(bar.dataset.total)})`;
  }
  const el2 = document.querySelector("[data-elapsed]");
  if (el2 && el2.dataset.since) el2.textContent = `${Math.floor((Date.now() - Number(el2.dataset.since)) / 1000)}s`;
}

function renderStage() {
  const stage = $("#stage");
  const step = room.step;
  const mine = step && room.youSeat === step.seat;
  const err = lastError ? `<p class="error">${esc(lastError)}</p>` : "";

  if (room.phase === "lobby") {
    stage.innerHTML = room.host
      ? `<div class="card"><h2>Your table is ready.</h2>
          <p>Two AI players, Juniper and Otto, fill the empty seats. Friends with the invite link can take a seat before you start.</p>
          <button class="btn primary" id="start">Start the game</button>${err}</div>`
      : room.youSeat >= 0
        ? `<div class="card"><h2>You're seated.</h2><p>Waiting for the host to start.</p></div>`
        : `<div class="card"><h2>Join this table</h2><form id="join" class="row"><input name="name" maxlength="20" placeholder="Your name" required><button class="btn primary">Take a seat</button></form>${err}</div>`;
    $("#start")?.addEventListener("click", () => send({ t: "start" }));
    $("#join")?.addEventListener("submit", (e) => {
      e.preventDefault();
      send({ t: "join", name: new FormData(e.target).get("name") });
    });
    return;
  }

  if (room.phase === "paused") {
    stage.innerHTML = `<div class="card warn"><h2>The factory is closed right now.</h2><p>${esc(room.paused?.message)}</p><a class="btn" href="/#reels">Watch the reels</a></div>`;
    return;
  }

  if (room.phase === "write") {
    if (mine) {
      const first = step.round === 0;
      stage.innerHTML = `<div class="card write">
        <h2>${first ? "Write the opening line." : "What was that site? Pass it on."}</h2>
        <p class="muted">${first ? "One line, like a business, place or product that shouldn't exist. No real people or brands." : "Describe what you saw, in one line. The next player only sees the site your line becomes."}</p>
        <form id="line-form">
          <input id="line" name="line" maxlength="${room.lineMax}" autocomplete="off" placeholder="${first ? "a bakery that only sells regret" : "a place that…"}" value="${esc(draft.text)}" required>
          ${first ? `<div class="bet"><span>Bet on a word that survives all ${room.rounds} rounds:</span><div id="bet-words" class="chips"></div></div>` : ""}
          <div class="row"><button class="btn primary">Send it to the factory</button><span class="timer" data-countdown></span></div>
        </form>${err}</div>`;
      const input = $("#line");
      input.focus();
      const paintBet = () => {
        const box = $("#bet-words");
        if (!box) return;
        const words = [...new Set(input.value.toLowerCase().split(/[^a-z']+/).filter((w) => w.length >= 3))];
        if (!words.includes(draft.bet)) draft.bet = "";
        box.innerHTML = words.map((w) => `<button type="button" class="chip ${w === draft.bet ? "on" : ""}" data-w="${esc(w)}">${esc(w)}</button>`).join("") || `<small class="muted">Your words appear here.</small>`;
        box.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => ((draft.bet = b.dataset.w), paintBet())));
      };
      input.addEventListener("input", () => ((draft.text = input.value), paintBet()));
      paintBet();
      $("#line-form").addEventListener("submit", (e) => {
        e.preventDefault();
        lastError = null;
        send({ t: "line", text: input.value, bet: draft.bet || null });
        draft = { text: "", bet: "" };
      });
    } else {
      const s = room.seats[step.seat];
      stage.innerHTML = `<div class="card"><h2><span class="typing"><i></i><i></i><i></i></span> ${esc(s.name)} is writing&hellip;</h2>
        <p class="muted">${s.kind === "ai" ? "An AI player, through Netlify AI Gateway." : "Waiting for their line."}</p></div>`;
    }
    return;
  }

  if (room.phase === "look") {
    const look = room.look;
    const s = room.seats[step.seat];
    stage.innerHTML = `<div class="card look">
      <div class="look-head"><h2>${mine ? "You have 20 seconds. Remember it." : `${esc(s.name)} is looking at the last site.`}</h2><span class="timer" data-countdown></span></div>
      <div class="bar"><i data-bar data-total="20000"></i></div>
      <iframe class="look-frame" title="Live copy of the previous site" sandbox="allow-scripts" src="/api/look/${esc(look.runId)}"></iframe>
      <p class="muted small">A live copy of <a href="${esc(look.url)}" target="_blank" rel="noopener">${esc(look.url)}</a>, the real Deploy Preview from agent run <code>${esc(short(look.runId))}</code>. ${mine ? "" : "AI players read the page text; they never see the line behind it."}</p></div>`;
    return;
  }

  if (room.phase === "build") {
    const link = room.chains[step.chain].links[step.round];
    const run = link.run || {};
    stage.innerHTML = `<div class="card build">
      <h2>The factory is building &ldquo;${esc(link.line)}&rdquo;</h2>
      <div class="run-panel">
        <div class="run-row"><span class="spinner"></span><b>${esc(run.state === "busy" ? "Waiting for the run slot" : run.state || "queued")}</b>
          ${run.id ? `<code>agent run ${esc(short(run.id))}</code>` : ""}
          ${run.startedAt ? `<span class="elapsed" data-elapsed data-since="${run.startedAt}"></span>` : ""}</div>
        ${run.task ? `<p class="task">${esc(run.task)}</p>` : ""}
        ${run.queue ? `<p class="muted small">${esc(run.queue)}</p>` : ""}
        ${(run.steps || []).length ? `<ul class="steps">${run.steps.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
      </div>
      <p class="muted small">A Netlify Agent Runner (claude-haiku-5-5, low effort) is turning one line into a full page on a blank single-file starter. Our measured runs took 57 to 64 seconds.</p>
      ${step.round === 0 && link.bet ? `<p class="bet-note">Your bet: <b>${esc(link.bet)}</b> survives to the last site.</p>` : ""}
    </div>`;
    return;
  }

  if (room.phase === "reveal") {
    const rv = room.reveal || {};
    const ch = rv.chains?.[0];
    const drift = (ch?.drift || []).map((d, i) => (d ? `<span class="drift-step"><b>${d.alive.length}/${d.total}</b> words alive after site ${i + 1}</span>` : `<span class="drift-step lost">lost</span>`)).join("");
    stage.innerHTML = `<div class="card reveal">
      <h2>How far did it drift?</h2>
      <p class="first-words">Opening line words: ${(ch?.firstWords || []).map((w) => `<span class="chip">${esc(w)}</span>`).join(" ")}</p>
      <div class="drift">${drift}</div>
      ${ch?.bet ? `<p class="bet-note ${ch.bet.survived ? "won" : "lost"}">Bet on <b>${esc(ch.bet.word)}</b>: ${ch.bet.survived ? "it survived all the way. You win." : "it got lost in deploy."}</p>` : ""}
      <p class="muted small">Played ${esc(fmtDate(room.startedAt || room.createdAt))} &middot; ${rv.runCount ?? 0} real agent runs &middot; ${rv.credits ?? 0} Netlify credits measured. Vote for the best mutation below.</p>
      <div class="row"><button class="btn" id="share">Copy this reel's link</button><a class="btn primary" href="/">Play again</a></div>
    </div>`;
    $("#share")?.addEventListener("click", () => navigator.clipboard?.writeText(location.href));
  }
}

function renderTrack() {
  if (!room.chains.some((ch) => ch.links.length)) {
    $("#track").innerHTML = "";
    return;
  }
  const tracks = room.chains.map((ch, c) => {
    const parts = [];
    ch.links.forEach((l, i) => {
      const by = l.by === "autofill" ? "ran out of time, an AI filled in" : l.by === "ai" ? "AI player" : "human";
      parts.push(`<div class="node line-node"><small>${esc(l.author)} &middot; ${esc(by)}</small><p>&ldquo;${esc(l.line)}&rdquo;</p></div>`);
      const r = l.run || {};
      const voteKey = `${c}:${i}`;
      if (r.state === "done") {
        parts.push(`<div class="node site-node">
          <div class="thumb"><iframe tabindex="-1" loading="lazy" title="${esc(l.siteTitle || "site")}" sandbox="allow-scripts" src="/api/look/${esc(r.id)}"></iframe></div>
          <b>${esc(l.siteTitle || "Untitled")}</b>
          <a href="${esc(r.previewUrl)}" target="_blank" rel="noopener">Open the real site &#8599;</a>
          <small><code>run ${esc(short(r.id))}</code> &middot; ${r.credits != null ? `${Number(r.credits).toFixed(2)} credits` : "credits pending"} ${r.durationMs ? `&middot; ${Math.round(r.durationMs / 1000)}s` : ""}</small>
          ${room.phase === "reveal" && i > 0 ? `<button class="btn small ${room.yourVote === voteKey ? "on" : ""}" data-vote="${c}:${i}">Best mutation${room.votes?.[voteKey] ? ` · ${room.votes[voteKey]}` : ""}</button>` : ""}
        </div>`);
      } else if (r.state === "lost") {
        parts.push(`<div class="node site-node lost"><b>The message got lost in deploy.</b><small>${esc(r.reason || "")}${r.id ? ` &middot; run ${esc(short(r.id))}` : ""}</small></div>`);
      } else {
        parts.push(`<div class="node site-node pending"><span class="spinner"></span><small>${esc(r.state || "queued")}</small></div>`);
      }
    });
    const label = room.chains.length > 1 ? `<p class="label chain-tag">Chain ${c + 1}</p>` : "";
    return `${label}<div class="track-wrap"><div class="track">${parts.join(`<span class="wire" aria-hidden="true"></span>`)}</div></div>`;
  });
  $("#track").innerHTML = tracks.join("");
  document.querySelectorAll("[data-vote]").forEach((b) =>
    b.addEventListener("click", () => {
      const [chain, round] = b.dataset.vote.split(":").map(Number);
      send({ t: "vote", chain, round });
    })
  );
}

// ---------- boot ----------
$("#play").addEventListener("click", async () => {
  // Unknown (server still waking) counts as closed: the replay is the answer, no waiting.
  if (liveOpen !== true) {
    restartFeatured();
    $("#theatre").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    return;
  }
  $("#play").disabled = true;
  const { status, body } = await api("/api/rooms", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId, name: "You" }) }, { overlay: true });
  $("#play").disabled = false;
  if (status !== 201) {
    $("#live-msg").hidden = false;
    $("#live-msg").textContent = body.message || "Couldn't open a table. Try again.";
    return;
  }
  openRoom(body.room.id);
});
$("#copy-link").addEventListener("click", () => navigator.clipboard?.writeText(location.href));

const params = new URLSearchParams(location.search);
if (params.get("room")) openRoom(params.get("room"));
else initGallery();
initLookRound(allReels);
setClosed();
statusPromise = refreshStatus();
statusPromise.catch(() => {
  liveOpen = false;
});
