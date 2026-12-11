<div align="center">
  <h1>Lost in Deploy 📞</h1>
  <p><em>Telephone, but every message is a real website an AI just built.</em></p>
  <img src="game/public/og.jpg" alt="Lost in Deploy social card: one real chain, where &quot;a ferry that only transports ghosts of lost socks&quot; became &quot;a magic lamp that does your laundry and finds lost socks&quot; over 5 real Agent Runner sites" width="100%">

  <br/>

  [![Live Demo](https://img.shields.io/badge/🚀_Live-Demo-06b6d4?style=for-the-badge)](https://lostdeploy.edycu.dev)
  [![Built for Netlify Unwrapped](https://img.shields.io/badge/Netlify-Unwrapped_2026_·_Games-8b5cf6?style=for-the-badge)](https://www.netlify.com/unwrapped/)

  <br/>

  ![Netlify Agent Runners](https://img.shields.io/badge/Netlify-Agent_Runners-00C7B7?style=flat&logo=netlify&logoColor=white)
  ![Netlify Server](https://img.shields.io/badge/Netlify-Server_+_WebSocket-00C7B7?style=flat&logo=netlify&logoColor=white)
  ![Netlify Blobs](https://img.shields.io/badge/Netlify-Blobs-00C7B7?style=flat&logo=netlify&logoColor=white)
  ![Node](https://img.shields.io/badge/Node-24-339933?style=flat&logo=node.js&logoColor=white)
  [![License](https://img.shields.io/badge/License-MIT-yellow)](LICENSE)
  [![CI/CD](https://github.com/edycutjong/lostdeploy/actions/workflows/ci.yml/badge.svg)](https://github.com/edycutjong/lostdeploy/actions/workflows/ci.yml)
  [![Release](https://img.shields.io/github/v/release/edycutjong/lostdeploy?sort=semver)](https://github.com/edycutjong/lostdeploy/releases/latest)

</div>

---

**I built Lost in Deploy for the Games week of Netlify Unwrapped 2026, and the game is the Agent Runner: you write one line, an Agent Runner turns it into a real website, the next player gets 20 seconds to look at that site and describe it in one line, and that line starts the next run.** Like the party game Telephone, the message drifts. Here every step is a live Deploy Preview you can click.

> **Status:** built during Netlify Unwrapped 2026 (Week 1, Games) but **not submitted**: the Week 1 form closed before the entry was filed. It is not a judged entry.

## 📸 See it in Action

Open **https://lostdeploy.edycu.dev** (also served at https://lostdeploy.netlify.app). The first screen shows one real chain as a ladder: every line beside the real site an Agent Runner built from it, with the key words of line 1 that survived and the ones that were gone by the last site. Below it, a gallery animates a pre-played reel: a chain of real preview URLs, each one a working site the Agent Runner built from the line before it. Every reel shows the day it was played, its run ids and its preview URLs.

The page ships four reels (three "house games" the game played with all-AI seats, and one launch test). Together they hold 26 real runs and 26 real Deploy Previews. Screenshots of those previews are in [`game/public/shots/`](game/public/shots/).

## 💡 The Problem & Solution

### The Problem
Agent Runners are usually shown as a way to ship one change. I wanted a setting where the *drift* between a sentence and the thing built from it is the fun part, and where every output is evidence you can open, not a mock.

### The Solution
A lobby game on Netlify Server. A judge (or a friend) writes line 1, AI players fill empty seats, and each line becomes one Agent Runner run against a locked single-file starter. The preview URL comes back, the next player looks at it for 20 seconds without seeing the prompt, and writes the next line. The reveal is a reel of the whole chain with the lines side by side.

## 🏗️ Architecture & Tech Stack

```
browser ──WebSocket──▶ Netlify Server (game/netlify/server)
                         │  table.mjs   lobby + rounds, state written to Blobs after every change
                         │  caps.mjs    kill switch, daily cap, per-IP cap, credit ledger
                         │  runner.mjs  Agent Runners API  ──▶  factory site (factory/index.html)
                         │  players.mjs AI players via Netlify AI Gateway
                         └─ Netlify Blobs (store `lostdeploy`: rooms, reels, config, ledger)
static CDN shell (game/public): gallery + reels baked into index.html at deploy time
```

| Layer | What it is |
|---|---|
| Engine | Netlify Agent Runners: Claude `claude-haiku-5-5`, effort `low`, mode `normal`, against a locked one-file starter |
| Lobby | Netlify Server, a plain handler with no framework adapter, over WebSocket |
| Persistence | Netlify Blobs (rooms, reels, kill switch, run ledger) |
| AI players | Netlify AI Gateway, a flash-lite Gemini model with a fallback chain |
| First paint | Static HTML with the reels inlined, so the gallery animates with no server call |

## 🏆 Netlify Agent Runners Integration

The engine uses five Agent Runners API calls, all in [`game/netlify/server/lib/runner.mjs`](game/netlify/server/lib/runner.mjs):

| Call | Used for |
|---|---|
| `POST /sites/{factory}/agent_runners` | one run per message (prompt, agent, model, effort, mode, locked `deploy_id`) |
| `GET /agent_runners/{id}` | state, and the Deploy Preview URL when it is ready |
| `GET /agent_runners/{id}/sessions` | measured `total_credits_cost` per run, booked in the ledger |
| `POST /agent_runners/{id}/stop` | free the one run slot on a timeout |
| `GET /agent_runners/{id}/diff` | the "what the agent changed" peek in each reel |

The agent's constraints (edit only `index.html`, no external assets, no trademarks or characters, English, one pass) travel in the run prompt. There is no AGENTS.md in the factory site.

Measured on the locked starter on 2026-12-05 ([`evidence/run-ledger.md`](evidence/run-ledger.md)): create to public preview in 41 to 62 s for the 26 runs the game made, and 0.92 to 1.71 inference credits each.

## 📊 Engineering Rigor

| Metric | Value |
|---|---|
| Unit and integration tests | 42 passing (`node:test`, `game/test/`) |
| Agent Runner runs made | 31 in total (5 day-0 probes, 26 through the game), 40.32 inference credits ([ledger](evidence/run-ledger.md)) |
| Runs lost | 0 of the 26 game runs |
| Preview links in the gallery | 26 of 26 returned 200 when checked on 2026-12-05 |

### Honest limits (7)
1. **Free plan = one Agent Runner at a time.** A second start while one run was active was refused with HTTP 429 `concurrency_limit_reached` ([`evidence/concurrency-refusal.txt`](evidence/concurrency-refusal.txt)). So the chains run one run after another, and live play is one chain: the judge writes line 1, two AI players continue, three serial runs. The launch test took 212 s end to end with a scripted first line; the page budgets about 5 minutes for a person typing.
2. **The reels are the judged path, and they are replayed.** The gallery replay is labelled "fast-forward"; the times shown are the real ones. Live play can be switched off, and the page says so in plain text when it is.
3. **Live runs are capped and default to OFF.** A kill switch (the Blobs key `config/live`, missing means off), a daily run cap, a per-IP cap and a credit ledger guard the shared credit pool. The server flips itself off before the budget would be passed.
4. **The AI players are small models.** They look at the preview's HTML, not a screenshot, and repeat themes (ghosts, gyms) across games.
5. **One factory starter.** Every site is one `index.html` with inline CSS and JS; there is no multi-file build.
6. **The Netlify API token lives in a site environment variable.** It is a plain site environment variable (the Free plan did not let me scope it), so anyone on the team can see it. It is not in this repo.
7. **The account's live credit balance is not readable through the public API.** The ledger counts inference credits the API reports; the per-run compute meter is not exposed.

## 🚀 Getting Started

### Prerequisites
Node 24, the Netlify CLI (deploy with `npx netlify-cli@27.23.0`, as below), and a Netlify account with a factory site whose base deploy is [`factory/index.html`](factory/index.html). The factory site id and base deploy id are set in `FACTORY` in [`runner.mjs`](game/netlify/server/lib/runner.mjs); change them to your own.

### Installation
```bash
cd game && npm install
npx netlify-cli@27.23.0 deploy --site <game-site-id>      # a draft; add --prod for production
```
Set `NETLIFY_RUNNER_TOKEN` (and `IP_SALT`) as site environment variables, then flip the kill switch with `netlify blobs:set lostdeploy config/live '<json>'`. See [`game/netlify/server/lib/caps.mjs`](game/netlify/server/lib/caps.mjs) for the config shape.

## 🧪 Testing & CI

```bash
cd game && npm test     # 42 tests
cd game && node scripts/e2e.mjs   # static shell in Chrome: the real reels replay from data inlined in the page
```

### CI/CD pipeline — 6 stages (`.github/workflows/ci.yml`)

| Stage | What runs | Fails when |
|---|---|---|
| 1 · Quality | `node --check` on every server/script module, `npm test` | a module does not parse, or any of the 42 tests fails |
| 2 · Security | gitleaks over full history, `npm audit --omit=dev` | a secret is found, or a high/critical advisory exists |
| 3 · Build | checks the static publish directory `game/public/` | the shell or inlined reel data is missing, or it exceeds 2 MB |
| 4 · E2E | `game/scripts/e2e.mjs`: the shell in headless Chrome, no Server behind it | the reels do not render and replay, or the page throws |
| 5 · Performance | Lighthouse CI, desktop, 3 runs (`game/.lighthouserc.json`) | performance < 80, accessibility < 90, best practices < 90 |
| 6 · Release Gate | `main` only, after stages 1–5 pass | any stage failed |

**Releases are automatic.** After a green run on `main`, `.github/workflows/release.yml` tags the next semantic version and publishes a GitHub Release: `BREAKING` or a `type!:` subject bumps major, a subject starting `feat`/`Add` bumps minor, anything else bumps patch, `[skip release]` skips it. The Netlify site is deployed by hand, never from CI.

## 📁 Project Structure

```
game/netlify/server/   Netlify Server handler + lib (table, caps, runner, players, store)
game/public/           static shell: index.html, reels.js, lookround.js, shots/, og.jpg
game/scripts/          snapshot.mjs bakes real reels + screenshots into first paint
game/test/             node:test suites
factory/               the locked one-file starter every run edits
evidence/              measured run ledger + the 429 concurrency refusal
```

## 📽️ Demo Materials

Live: https://lostdeploy.edycu.dev (also https://lostdeploy.netlify.app)

## 📄 License

MIT, see [LICENSE](LICENSE).
