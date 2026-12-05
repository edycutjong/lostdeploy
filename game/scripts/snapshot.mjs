// Bake the gallery's first paint: pull the real reels from the game server, screenshot every
// real Deploy Preview, and inline the reel data into public/index.html so the page animates a
// real game before the game server has even woken up.
//
//   node scripts/snapshot.mjs --base https://lostdeploy.netlify.app --featured <reelId>
//
// Needs Chrome + puppeteer (PUPPETEER_MODULE=/path/to/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js
// or an installed "puppeteer", CHROME_PATH=...) and cwebp. Each screenshot is taken once per run id
// and never edited.
import { existsSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (k, d = null) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > -1 ? process.argv[i + 1] : d;
};
const base = arg("base", "https://lostdeploy.netlify.app");
const featured = arg("featured");
const reshoot = process.argv.includes("--reshoot");

const res = await fetch(`${base}/api/reels`);
if (!res.ok) throw new Error(`GET /api/reels -> ${res.status}`);
const { reels } = await res.json();

const slim = reels.map((r) => ({
  id: r.id,
  kind: r.kind,
  mode: r.mode,
  playedAt: r.playedAt,
  endedAt: r.endedAt,
  seats: r.seats,
  chains: r.chains.map((ch) => ({
    lost: ch.lost,
    links: ch.links.map((l) => ({
      round: l.round,
      seat: l.seat,
      author: l.author,
      line: l.line,
      by: l.by,
      model: l.model,
      bet: l.bet || null,
      siteTitle: l.siteTitle,
      run: l.run && {
        state: l.run.state,
        id: l.run.id,
        previewUrl: l.run.previewUrl,
        credits: l.run.credits,
        durationMs: l.run.durationMs,
        reason: l.run.reason || null,
        diff: l.run.diff || null,
      },
    })),
  })),
  reveal: r.reveal,
  votes: r.votes || {},
  galleryVotes: r.galleryVotes || {},
}));

const runs = slim.flatMap((r) => r.chains.flatMap((ch) => ch.links.map((l) => l.run).filter((x) => x?.state === "done")));
const shotPath = (id) => join(root, "public/shots", `${id}.webp`);
const missing = runs.filter((r) => reshoot || !existsSync(shotPath(r.id)));
if (missing.length) {
  const mod = await import(process.env.PUPPETEER_MODULE || "puppeteer");
  const puppeteer = mod.default || mod;
  const browser = await puppeteer.launch({ headless: "new", executablePath: process.env.CHROME_PATH || undefined });
  const tmp = mkdtempSync(join(tmpdir(), "ld-shots-"));
  try {
    for (const r of missing) {
      const page = await browser.newPage();
      // 960x600 keeps the site legible at thumbnail size (shown at about 1/3 scale).
      await page.setViewport({ width: 960, height: 600, deviceScaleFactor: 1 });
      const resp = await page.goto(r.previewUrl, { waitUntil: "networkidle0", timeout: 45000 });
      if (resp?.status() !== 200) throw new Error(`${r.previewUrl} -> ${resp?.status()}`);
      await new Promise((ok) => setTimeout(ok, 1500));
      const png = join(tmp, `${r.id}.png`);
      await page.screenshot({ path: png });
      await page.close();
      execFileSync("cwebp", ["-quiet", "-q", "74", "-resize", "640", "400", png, "-o", shotPath(r.id)]);
      console.log("shot", r.id, r.previewUrl);
    }
  } finally {
    await browser.close();
  }
}

const data = {
  generatedAt: new Date().toISOString(),
  source: `${base}/api/reels`,
  featured: featured || slim.find((r) => r.kind === "seed")?.id || slim[0]?.id || null,
  shots: runs.map((r) => r.id).filter((id) => existsSync(shotPath(id))),
  reels: slim,
};
const json = JSON.stringify(data).replace(/</g, "\\u003c");
const htmlPath = join(root, "public/index.html");
const html = readFileSync(htmlPath, "utf8");
const out = html.replace(
  /<!--REELS-DATA-->[\s\S]*?<!--\/REELS-DATA-->/,
  `<!--REELS-DATA--><script id="reels-data" type="application/json">${json}</script><!--/REELS-DATA-->`
);
writeFileSync(htmlPath, out);
console.log(`inlined ${slim.length} reels, ${runs.length} runs, ${data.shots.length} screenshots; featured ${data.featured}`);
