// "Your turn": the game's 20-second look, played on a site a real Agent Runner already built.
// Costs nothing (no new run): the site is the stored copy of a real Deploy Preview, served
// sandboxed by the game server, and the answer is the line that really started that run.

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const LOOK_MS = 20_000;

// Same word rules as the server's drift meter (netlify/server/lib/text.mjs).
const STOP = new Set(
  (
    "a an and are as at be but by for from has have in into is it its of on or our " +
    "that the their them they this to was were will with you your we us only just " +
    "very really about over under than then there here what when where which who why how " +
    "all any can could would should not no yes one some more most much many so too"
  ).split(" ")
);
function stem(word) {
  let w = word.toLowerCase().replace(/[^a-z]/g, "");
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ies")) w = w.slice(0, -3) + "y";
  else if (w.length > 4 && w.endsWith("es") && /(sh|ch|x|ss)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  return w;
}
function contentWords(line) {
  const seen = new Set();
  const out = [];
  for (const raw of String(line || "").split(/[^A-Za-z']+/)) {
    const w = raw.replace(/'/g, "").toLowerCase();
    if (w.length < 3 || STOP.has(w)) continue;
    const s = stem(w);
    if (s.length < 3 || seen.has(s)) continue;
    seen.add(s);
    out.push({ word: w, stem: s });
  }
  return out;
}
const kept = (truth, guess) => {
  const have = new Set(contentWords(guess).map((w) => w.stem));
  return contentWords(truth).map((w) => ({ word: w.word, alive: have.has(w.stem) }));
};
const chips = (ws) => ws.map((w) => `<span class="word ${w.alive ? "" : "dead"}">${esc(w.word)}</span>`).join("");

let state = null;

function pick(reels, avoid) {
  const pool = [];
  for (const r of reels) {
    r.chains.forEach((ch) =>
      ch.links.forEach((l, i) => {
        if (l.run?.state === "done" && l.run.id !== avoid) pool.push({ reel: r, link: l, next: ch.links[i + 1] || null });
      })
    );
  }
  const withNext = pool.filter((p) => p.next);
  const from = withNext.length ? withNext : pool;
  return from[Math.floor(Math.random() * from.length)] || null;
}

function renderLook(dlg) {
  const { link, reel } = state.item;
  const when = new Date(reel.playedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  $("#lr-body", dlg).innerHTML = `
    <p class="muted small">No new deploy needed: this is a real site an Agent Runner built on ${esc(when)} (run <code>${esc(link.run.id.slice(0, 8))}…</code>). Look for 20 seconds. You won't see it again.</p>
    <div class="lr-frame-wrap">
      <p class="lr-waking" id="lr-waking">Fetching the site&hellip; the game server may take a few seconds to wake.</p>
      <iframe id="lr-frame" title="The site to look at" sandbox="allow-scripts" src="/api/look/${esc(link.run.id)}"></iframe>
    </div>
    <div class="bar lr-bar"><i id="lr-bar"></i></div>
    <p class="lr-timer"><b id="lr-left">20</b> seconds</p>`;
  const frame = $("#lr-frame", dlg);
  frame.addEventListener("load", () => {
    $("#lr-waking", dlg)?.remove();
    const t0 = performance.now();
    const tick = () => {
      if (!state || state.phase !== "look") return;
      const left = Math.max(0, LOOK_MS - (performance.now() - t0));
      $("#lr-bar", dlg).style.transform = `scaleX(${left / LOOK_MS})`;
      $("#lr-left", dlg).textContent = String(Math.ceil(left / 1000));
      if (left <= 0) return renderWrite(dlg);
      state.raf = requestAnimationFrame(tick);
    };
    state.raf = requestAnimationFrame(tick);
  }, { once: true });
}

function renderWrite(dlg) {
  state.phase = "write";
  $("#lr-body", dlg).innerHTML = `
    <form id="lr-form" class="lr-form">
      <label for="lr-guess"><b>Time's up.</b> What was the line that made that site?</label>
      <input id="lr-guess" maxlength="120" autocomplete="off" placeholder="a … that …" required>
      <button class="btn primary" type="submit">Reveal the real line</button>
    </form>`;
  $("#lr-guess", dlg).focus();
  $("#lr-form", dlg).addEventListener("submit", (e) => {
    e.preventDefault();
    renderReveal(dlg, $("#lr-guess", dlg).value.trim());
  });
}

function renderReveal(dlg, guess) {
  state.phase = "reveal";
  const { link, next, reel } = state.item;
  const mine = kept(link.line, guess);
  const theirs = next ? kept(link.line, next.line) : null;
  const n = (ws) => ws.filter((w) => w.alive).length;
  const who = link.by === "human" ? (reel.kind === "test" ? "our build script" : "a player") : `${link.author}, an AI player`;
  $("#lr-body", dlg).innerHTML = `
    <div class="lr-reveal">
      <p class="label">The real line, written by ${esc(who)}</p>
      <p class="lr-truth">&ldquo;${esc(link.line)}&rdquo;</p>
      <p class="label">Your line</p>
      <p class="lr-guess">&ldquo;${esc(guess)}&rdquo;</p>
      <p class="lr-score"><b>${n(mine)}/${mine.length}</b> of its words survived your look ${mine.length ? `<span class="words">${chips(mine)}</span>` : ""}</p>
      ${theirs ? `<p class="lr-score muted">${esc(next.author)} (AI player) saw the same site in the real game and wrote &ldquo;${esc(next.line)}&rdquo;: <b>${n(theirs)}/${theirs.length}</b></p>` : ""}
      <p class="small"><a href="${esc(link.run.previewUrl)}" target="_blank" rel="noopener">Open the real site &#8599;</a> &middot; ${esc(link.siteTitle || "")}</p>
      <div class="row"><button class="btn primary" type="button" id="lr-again">Another site</button><button class="btn ghost" type="button" id="lr-done">Done</button></div>
    </div>`;
  $("#lr-again", dlg).addEventListener("click", () => start(state.reels, link.run.id));
  $("#lr-done", dlg).addEventListener("click", () => dlg.close());
}

function start(reels, avoid = null) {
  const dlg = $("#look-dialog");
  const item = pick(reels, avoid);
  if (!item) return;
  if (state?.raf) cancelAnimationFrame(state.raf);
  state = { reels, item, phase: "look", raf: 0 };
  renderLook(dlg);
  if (!dlg.open) dlg.showModal();
}

export function initLookRound(getReels) {
  const dlg = $("#look-dialog");
  const btn = $("#try-look");
  if (!dlg || !btn) return;
  btn.addEventListener("click", () => start(getReels()));
  $("#lr-close").addEventListener("click", () => dlg.close());
  dlg.addEventListener("close", () => {
    if (state?.raf) cancelAnimationFrame(state.raf);
    state = null;
    $("#lr-body", dlg).innerHTML = "";
  });
}
