// E2E smoke: serve the static game shell (public/) with no Netlify Server behind it, open it in Chrome,
// and check the home page replays the real reels from the data inlined in the page.
// Usage: CHROME_PATH=/path/to/chrome node scripts/e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = new URL('../public/', import.meta.url).pathname;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain', '.md': 'text/markdown', '.webmanifest': 'application/manifest+json' };

const server = createServer(async (req, res) => {
  let p = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (p.endsWith('/')) p += 'index.html';
  try {
    const body = await readFile(join(ROOT, p));
    res.writeHead(200, { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end('not found'); }
}).listen(0);
const url = `http://127.0.0.1:${server.address().port}/`;

const chrome = process.env.CHROME_PATH
  ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome');
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
const errors = [];
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`); if (!ok) failed++; };

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  // /api/* 404s here by design (no Server); only uncaught page errors count as failures.
  page.on('pageerror', (e) => errors.push(e.message));
  const resp = await page.goto(url, { waitUntil: 'networkidle0' });
  check('index.html served', resp.status() === 200, String(resp.status()));
  await page.waitForFunction(() => document.querySelectorAll('#reel-list > *').length >= 3, { timeout: 15000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 2500));
  const s = await page.evaluate(() => ({
    reels: document.querySelectorAll('#reel-list > *').length,
    count: document.getElementById('reel-count')?.textContent.trim(),
    theatre: document.getElementById('theatre')?.innerText.replace(/\s+/g, ' ').trim().length ?? 0,
    links: [...document.querySelectorAll('#theatre a[href^="https://"], #reel-list a[href^="https://"]')].length,
    inlined: (() => { try { return JSON.parse(document.getElementById('reels-data').textContent).length ?? Object.keys(JSON.parse(document.getElementById('reels-data').textContent)).length; } catch { return 0; } })(),
  }));
  check('reel gallery rendered', s.reels >= 3, `${s.reels} reels`);
  check('reel count shown', /\d/.test(s.count ?? ''), s.count);
  check('reel data inlined in the page', s.inlined > 0, `${s.inlined} entries`);
  check('first reel replays in the theatre', s.theatre > 40, `${s.theatre} chars`);
  check('real site links present', s.links > 0, `${s.links} links`);
  check('no uncaught page errors', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
