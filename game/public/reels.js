// Lost in Deploy: the gallery. First paint renders from reel data inlined in index.html
// (a snapshot of real games, see scripts/snapshot.mjs), so it never waits for the game
// server to wake. Newer games are merged in from /api/reels once the server answers.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (id) => (id ? `${id.slice(0, 8)}…` : "");
const fmtDay = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const fmtWhen = (ms) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
const host = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url || "";
  }
};
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const KIND = {
  seed: { label: "House game", note: "all three seats AI players" },
  live: { label: "Live game", note: "line 1 written by a visitor" },
  test: { label: "Launch test", note: "line 1 written by our build script" },
};
const byLabel = (reel, l) => {
  if (l.by === "autofill") return "ran out of time, AI filled in";
  if (l.by === "human") return reel.kind === "test" ? "build script" : "human";
  return "AI player";
};
const initial = (name) => esc((name || "?").slice(0, 1).toUpperCase());

// ---------------- data ----------------
const inline = (() => {
  try {
    return JSON.parse($("#reels-data")?.textContent || "{}");
  } catch {
    return {};
  }
})();
let reels = inline.reels || [];
const shotFor = (runId) => (inline.shots || []).includes(runId) ? `/shots/${runId}.webp` : null;

export function playDays() {
  return [...new Set(reels.map((r) => fmtDay(r.playedAt)))];
}
export function allReels() {
  return reels;
}
export function reelCount() {
  return reels.length;
}

// ---------------- site thumbnail ----------------
function siteThumb(link) {
  const r = link.run || {};
  if (r.state !== "done") {
    return `<div class="thumb lost-thumb"><b>The message got lost in deploy.</b><small>${esc(r.reason || "no preview")}${r.id ? ` · run ${esc(short(r.id))}` : ""}</small></div>`;
  }
  const shot = shotFor(r.id);
  const alt = `Screenshot: ${link.siteTitle || "the site"} (${host(r.previewUrl)})`;
  const media = shot
    ? `<img src="${shot}" alt="${esc(alt)}" width="640" height="400" decoding="async">`
    : `<iframe tabindex="-1" loading="lazy" title="${esc(link.siteTitle || "site")}" sandbox="allow-scripts" src="/api/look/${esc(r.id)}"></iframe>`;
  return `<a class="thumb" href="${esc(r.previewUrl)}" target="_blank" rel="noopener" title="Open the real site: ${esc(host(r.previewUrl))}">${media}<span class="thumb-url">${esc(host(r.previewUrl))} <span aria-hidden="true">↗</span></span></a>`;
}

const diffBadge = (r) =>
  r?.state === "done"
    ? `<button class="diff-btn" type="button" data-diff="${esc(r.id)}" title="See the agent's own diff (getAgentRunnerDiff)">${r.diff ? `<ins>+${r.diff.added}</ins> <del>−${r.diff.removed}</del> ${esc(r.diff.files.join(", "))}` : "what the agent changed"}</button>`
    : "";

// ---------------- theatre: a real game, replayed ----------------
let theatre = { reel: null, chain: 0, token: 0, paused: false };

function theatreMarkup(reel) {
  const tabs = reel.chains
    .map((ch, c) => {
      const first = ch.links[0];
      return `<button class="th-tab" type="button" data-chain="${c}" aria-pressed="${c === 0}">
        <span class="avatar sm ${esc(reel.seats[first?.seat]?.persona || "")}">${initial(first?.author)}</span>
        <span>&ldquo;${esc((first?.line || "").slice(0, 42))}${(first?.line || "").length > 42 ? "…" : ""}&rdquo;</span></button>`;
    })
    .join("");
  const k = KIND[reel.kind] || KIND.live;
  return `<div class="th-head">
      <p class="th-kicker"><span class="rec" aria-hidden="true"></span> <span class="k-long">Fast-forward replay of a real game, real run times &middot; </span><span class="k-short">Real game, fast-forward &middot; </span><b>${esc(fmtWhen(reel.playedAt))}</b><span class="k-more"> &middot; ${reel.reveal?.runCount ?? 0} Agent Runner deploys &middot; ${esc(k.label)}<span class="k-note">, ${esc(k.note)}</span></span></p>
      <div class="th-controls">
        ${reel.chains.length > 1 ? `<div class="th-tabs" role="group" aria-label="Chains in this game">${tabs}</div>` : ""}
        <button class="btn ghost small" id="th-pause" type="button">Pause</button>
      </div>
    </div>
    <ol class="th-strip" id="th-strip"></ol>
    <div class="th-drift" id="th-drift" aria-live="polite"></div>`;
}

function stripMarkup(reel, c) {
  const ch = reel.chains[c];
  return ch.links
    .map((l, i) => {
      const seat = reel.seats[l.seat] || {};
      const r = l.run || {};
      const secs = r.durationMs ? Math.round(r.durationMs / 1000) : null;
      const prev = ch.links[i - 1];
      return `<li class="th-step" data-i="${i}">
        ${i > 0 ? `<div class="th-look" aria-hidden="true"><span class="eye">◉</span> 20-second look at site ${i}, never the words</div>` : ""}
        <div class="th-line">
          <small><span class="avatar sm ${esc(seat.persona || "")}">${initial(l.author)}</span> ${esc(l.author)} &middot; ${esc(byLabel(reel, l))}${i > 0 && prev ? " &middot; only saw the site" : ""}</small>
          <p class="typed"><span class="sr-only">&ldquo;${esc(l.line)}&rdquo;</span><span aria-hidden="true" data-text="${esc(l.line)}">&ldquo;${esc(l.line)}&rdquo;</span></p>
        </div>
        <div class="th-build">
          <span class="th-bar"><i></i></span>
          <small><code title="run ${esc(r.id)}">run ${esc(short(r.id))}</code> ${r.state === "done" ? `&middot; built in ${secs ?? "?"} s` : "&middot; lost"}${r.credits != null ? ` &middot; ${Number(r.credits).toFixed(2)} credits` : ""}</small>
        </div>
        <div class="th-site">${siteThumb(l)}
          <div class="th-site-meta"><b>${esc(l.siteTitle || (r.state === "done" ? "Untitled" : ""))}</b>${diffBadge(r)}</div>
        </div>
      </li>`;
    })
    .join("");
}

function driftMarkup(reel, c, upto) {
  const d = reel.reveal?.chains?.[c];
  if (!d) return "";
  const step = d.drift?.[Math.max(0, Math.min(upto, d.drift.length - 1))];
  const alive = new Set(step?.alive || []);
  const chips = (d.firstWords || []).map((w) => `<span class="word ${upto < 0 || alive.has(w) ? "" : "dead"}">${esc(w)}</span>`).join("");
  const path = (d.drift || []).map((s, i) => `<b class="${i <= upto ? "" : "dim"}">${s.alive.length}/${s.total}</b>`).join(`<span class="arr">→</span>`);
  return `<span class="label">Words from line 1 still alive</span><span class="words">${chips}</span><span class="path">${path}</span>`;
}

function setStep(strip, i, state) {
  const li = strip.children[i];
  if (!li) return;
  li.dataset.state = state;
  if ((state === "looking" || state === "typing") && strip.scrollWidth > strip.clientWidth + 4) {
    strip.scrollTo({ left: li.offsetLeft - (strip.clientWidth - li.clientWidth) / 2, behavior: reduced.matches ? "auto" : "smooth" });
  }
}

async function typeLine(li, token) {
  const span = $(".typed span[data-text]", li);
  const full = span.dataset.text;
  for (let n = 0; n <= full.length; n += Math.max(1, Math.round(full.length / 28))) {
    if (token !== theatre.token) return;
    span.textContent = `“${full.slice(0, n)}`;
    await sleep(34);
  }
  span.textContent = `“${full}”`;
}

async function waitWhilePaused(token) {
  while (theatre.paused && token === theatre.token) await sleep(150);
}

async function playChain(token) {
  const { reel, chain: c } = theatre;
  const strip = $("#th-strip");
  const drift = $("#th-drift");
  strip.innerHTML = stripMarkup(reel, c);
  strip.scrollLeft = 0;
  strip.style.setProperty("--cols", reel.chains[c].links.length);
  strip.dataset.cols = String(reel.chains[c].links.length);
  drift.innerHTML = driftMarkup(reel, c, -1);
  $$(".th-tab").forEach((t) => t.setAttribute("aria-pressed", String(Number(t.dataset.chain) === c)));
  const links = reel.chains[c].links;
  if (reduced.matches) {
    links.forEach((_, i) => setStep(strip, i, "live"));
    drift.innerHTML = driftMarkup(reel, c, links.length - 1);
    return;
  }
  links.forEach((_, i) => setStep(strip, i, i === 0 ? (links[0].run?.state === "done" ? "live" : "lost") : "waiting"));
  $$(".typed span[data-text]", strip).forEach((sp, i) => {
    if (i > 0) sp.textContent = "";
  });
  drift.innerHTML = driftMarkup(reel, c, 0);
  await sleep(1400);
  for (let i = 1; i < links.length; i++) {
    const li = strip.children[i];
    if (i > 0) {
      setStep(strip, i - 1, "looked");
      setStep(strip, i, "looking");
      await sleep(1700);
    }
    await waitWhilePaused(token);
    if (token !== theatre.token) return;
    setStep(strip, i, "typing");
    await typeLine(li, token);
    await sleep(250);
    await waitWhilePaused(token);
    if (token !== theatre.token) return;
    setStep(strip, i, "building");
    await sleep(2100);
    if (token !== theatre.token) return;
    setStep(strip, i, links[i].run?.state === "done" ? "live" : "lost");
    drift.innerHTML = driftMarkup(reel, c, i);
    await sleep(900);
  }
  setStep(strip, links.length - 1, "live");
  for (let t = 0; t < 40; t++) {
    await sleep(150);
    await waitWhilePaused(token);
    if (token !== theatre.token) return;
  }
  theatre.chain = (c + 1) % reel.chains.length;
  playChain(token);
}

export function showInTheatre(reel, chain = 0) {
  const el = $("#theatre");
  if (!el || !reel) return;
  theatre = { reel, chain, token: theatre.token + 1, paused: false };
  el.innerHTML = theatreMarkup(reel);
  el.hidden = false;
  $("#th-pause").addEventListener("click", (e) => {
    theatre.paused = !theatre.paused;
    e.currentTarget.textContent = theatre.paused ? "Play" : "Pause";
    el.classList.toggle("paused", theatre.paused);
  });
  $$(".th-tab", el).forEach((t) =>
    t.addEventListener("click", () => {
      theatre.token++;
      theatre.chain = Number(t.dataset.chain);
      theatre.paused = false;
      $("#th-pause").textContent = "Pause";
      playChain(theatre.token);
    })
  );
  if (reduced.matches) $("#th-pause").hidden = true;
  playChain(theatre.token);
}

// ---------------- gallery list ----------------
function voteKeyStore(reelId) {
  return `ld-vote-${reelId}`;
}
function mergedVotes(r) {
  const out = { ...(r.votes || {}) };
  for (const [k, n] of Object.entries(r.galleryVotes || {})) out[k] = (out[k] || 0) + n;
  return out;
}

function reelBlock(r, idx = 9) {
  const k = KIND[r.kind] || KIND.live;
  const votes = mergedVotes(r);
  const mine = localStorage.getItem(voteKeyStore(r.id));
  const rows = r.chains
    .map((ch, c) => {
      const cells = ch.links
        .map((l, i) => {
          const key = `${c}:${i}`;
          const vote = i > 0 && l.run?.state === "done"
            ? `<button class="vote ${mine === key ? "on" : ""}" type="button" data-reel="${esc(r.id)}" data-chain="${c}" data-round="${i}" aria-pressed="${mine === key}">Best mutation${votes[key] ? ` · ${votes[key]}` : ""}</button>`
            : "";
          return `<li class="cell">
            <p class="cell-line"><span class="avatar xs ${esc(r.seats[l.seat]?.persona || "")}">${initial(l.author)}</span> &ldquo;${esc(l.line)}&rdquo;</p>
            ${siteThumb(l)}
            <div class="cell-meta"><b>${esc(l.siteTitle || "")}</b><small><code class="full-id">run ${esc(l.run?.id || "")}</code>${l.run?.durationMs ? ` · ${Math.round(l.run.durationMs / 1000)} s` : ""}</small>${diffBadge(l.run)}${vote}</div>
          </li>`;
        })
        .join("");
      const d = r.reveal?.chains?.[c];
      const lastAlive = d?.drift?.[d.drift.length - 1];
      return `<div class="chain-row">
        <div class="chain-label"><span class="label">Chain ${c + 1}</span>${lastAlive ? `<b>${lastAlive.alive.length}/${lastAlive.total}</b><small>words of line 1 survived</small>` : ""}</div>
        <ol class="cells" style="--cols:${ch.links.length}">${cells}</ol>
      </div>`;
    })
    .join("");
  return `<article class="reel" id="reel-${esc(r.id)}">
    <header class="reel-head">
      <div>
        <span class="kind kind-${esc(r.kind || "live")}">${esc(k.label)}</span>
        <h3>&ldquo;${esc(r.chains[0]?.links[0]?.line || "")}&rdquo;${r.chains.length > 1 ? ` <small>+ ${r.chains.length - 1} more chain${r.chains.length > 2 ? "s" : ""}</small>` : ""}</h3>
        <p class="muted small">Played ${esc(fmtWhen(r.playedAt))} &middot; ${esc(k.note)} &middot; ${r.reveal?.runCount ?? 0} real Agent Runner deploys${r.reveal?.credits != null ? ` &middot; ${Number(r.reveal.credits).toFixed(2)} credits` : ""}</p>
      </div>
      <div class="reel-actions">
        <button class="btn small" type="button" data-replay="${esc(r.id)}">Replay</button>
        <button class="btn ghost small" type="button" data-share="${esc(r.id)}">Copy link</button>
      </div>
    </header>
    ${rows}
  </article>`;
}

function renderList() {
  const list = $("#reel-list");
  if (!list) return;
  if (!reels.length) {
    list.innerHTML = `<p class="muted">No reels yet. The first live game lands here.</p>`;
    return;
  }
  list.innerHTML = reels.map((r, i) => reelBlock(r, i)).join("");
  const n = $("#reel-count");
  if (n) n.textContent = `${reels.length} ${reels.length === 1 ? "game" : "games"} · ${reels.reduce((a, r) => a + (r.reveal?.runCount || 0), 0)} real deploys`;
}

// ---------------- diff peek ----------------
async function openDiff(runId) {
  const dlg = $("#diff-dialog");
  const body = $("#diff-body");
  $("#diff-run").textContent = runId;
  body.innerHTML = `<p class="muted">Fetching the agent's diff… (the game server may need a few seconds to wake)</p>`;
  dlg.showModal();
  try {
    const res = await fetch(`/api/diff/${runId}`);
    if (!res.ok) throw new Error(String(res.status));
    const text = await res.text();
    const lines = text.split("\n");
    const shown = lines.slice(0, 600);
    body.innerHTML = `<pre class="diff">${shown
      .map((ln) => {
        const cls = ln.startsWith("+++") || ln.startsWith("---") || ln.startsWith("diff ") || ln.startsWith("index ") ? "meta" : ln.startsWith("@@") ? "hunk" : ln.startsWith("+") ? "add" : ln.startsWith("-") ? "del" : "";
        return `<span class="${cls}">${esc(ln) || " "}</span>`;
      })
      .join("\n")}</pre>${lines.length > shown.length ? `<p class="muted small">Showing the first ${shown.length} of ${lines.length} lines. <a href="/api/diff/${esc(runId)}" target="_blank" rel="noopener">Full diff ↗</a></p>` : ""}`;
  } catch {
    body.innerHTML = `<p class="error">The diff couldn't be loaded right now. The site itself is still live: every thumbnail links to it.</p>`;
  }
}

// ---------------- wiring ----------------
function wire() {
  document.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-diff],[data-replay],[data-share],.vote,#diff-close");
    if (!t) return;
    if (t.id === "diff-close") return $("#diff-dialog").close();
    if (t.dataset.diff) return openDiff(t.dataset.diff);
    if (t.dataset.replay) {
      const r = reels.find((x) => x.id === t.dataset.replay);
      showInTheatre(r);
      history.replaceState(null, "", `/?reel=${r.id}`);
      $("#theatre").scrollIntoView({ behavior: reduced.matches ? "auto" : "smooth", block: "start" });
      return;
    }
    if (t.dataset.share) {
      const url = `${location.origin}/?reel=${t.dataset.share}`;
      try {
        await navigator.clipboard.writeText(url);
        t.textContent = "Link copied";
      } catch {
        t.textContent = url;
      }
      setTimeout(() => (t.textContent = "Copy link"), 2200);
      return;
    }
    if (t.classList.contains("vote")) {
      const { reel, chain, round } = t.dataset;
      t.disabled = true;
      try {
        const res = await fetch(`/api/reels/${reel}/vote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chain: Number(chain), round: Number(round) }) });
        const out = await res.json();
        if (res.ok) {
          localStorage.setItem(voteKeyStore(reel), out.yours);
          const r = reels.find((x) => x.id === reel);
          if (r) r.galleryVotes = out.votes;
          renderList();
        }
      } finally {
        t.disabled = false;
      }
    }
  });
}

let featuredReel = null;
export function restartFeatured() {
  if (featuredReel) showInTheatre(featuredReel);
}

export function initGallery() {
  wire();
  const want = new URLSearchParams(location.search).get("reel");
  const featured = reels.find((r) => r.id === want) || reels.find((r) => r.id === inline.featured) || reels[0];
  featuredReel = featured;
  if (featured) showInTheatre(featured);
  renderList();
  reduced.addEventListener?.("change", () => theatre.reel && showInTheatre(theatre.reel, theatre.chain));
  // Newer games (and fresh vote counts) from the game server, without blocking first paint.
  fetch("/api/reels")
    .then((r) => (r.ok ? r.json() : null))
    .then((body) => {
      if (!body?.reels?.length) return;
      const byId = new Map(reels.map((r) => [r.id, r]));
      for (const r of body.reels) byId.set(r.id, { ...byId.get(r.id), ...r });
      reels = [...byId.values()].sort((a, b) => b.playedAt - a.playedAt);
      renderList();
    })
    .catch(() => {});
}
