// Live-play guard rails. Every live game spends real Netlify credits from one shared team
// pool, so nothing starts unless all of these agree:
//   1. the kill switch (stored in Netlify Blobs, flipped with `netlify blobs:set`, no deploy),
//   2. the credit cap (baseline spend outside the app + this app's measured run ledger
//      + the planned cost of the runs about to start must stay under the cap),
//   3. a global daily run cap, and 4. a per-visitor daily run cap (salted IP hash).
// Missing config fails CLOSED: no config, no live runs.

import { createHash } from "node:crypto";

export const CONFIG_KEY = "config/live";
export const LEDGER_KEY = "ledger/runs";
const dayKey = (day) => `daily/${day}`;

export const SAFE_DEFAULTS = Object.freeze({
  liveEnabled: false,
  creditCap: 0,
  baselineCredits: 0,
  planningCreditsPerRun: 3,
  dailyRunCap: 0,
  perIpDailyRunCap: 0,
});

export const MESSAGES = Object.freeze({
  killswitch:
    "Live games are paused to keep the site up for judging. Every reel on this page was played for real; each link is the actual site an Agent Runner built.",
  "credit-cap":
    "Live games are paused: this game runs on a free Netlify plan, and the credit set aside for live play is used up. Every reel on this page was played for real.",
  "daily-cap": "Today's live games are all played. The table opens again tomorrow (UTC). Every reel on this page was played for real.",
  "ip-cap": "You've played today's live games from this connection. Thanks for playing! The reels below were all played for real.",
});

export function utcDay(now) {
  return new Date(now).toISOString().slice(0, 10);
}

export function hashIp(ip, salt) {
  return createHash("sha256").update(`${salt || "lostdeploy"}:${ip || "unknown"}`).digest("hex").slice(0, 16);
}

const round4 = (n) => Math.round(n * 1e4) / 1e4;

// Callers pass a salted hash of the visitor's IP (hashIp), never the raw address.
export function createCaps({ store, now = Date.now }) {
  // One instance on the Free plan, so a promise chain is enough to serialise read-modify-write.
  let chain = Promise.resolve();
  const locked = (fn) => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };

  async function readConfig() {
    const cfg = await store.get(CONFIG_KEY);
    return { ...SAFE_DEFAULTS, ...(cfg || {}), _present: !!cfg };
  }
  async function readLedger() {
    return (await store.get(LEDGER_KEY)) || { totalCredits: 0, runs: [] };
  }

  function evaluate(cfg, ledger, daily, ipHash, runsNeeded) {
    if (!cfg._present || !cfg.liveEnabled) return { ok: false, code: "killswitch" };
    const planned = runsNeeded * cfg.planningCreditsPerRun;
    const committed = cfg.baselineCredits + ledger.totalCredits + (daily.reservedCredits || 0);
    if (committed + planned > cfg.creditCap) return { ok: false, code: "credit-cap" };
    if ((daily.runs || 0) + runsNeeded > cfg.dailyRunCap) return { ok: false, code: "daily-cap" };
    if (((daily.ips || {})[ipHash] || 0) + runsNeeded > cfg.perIpDailyRunCap) return { ok: false, code: "ip-cap" };
    return { ok: true };
  }

  return {
    // Read-only view for the "Play" button. Never reveals other visitors' data.
    async status(ipHash) {
      const cfg = await readConfig();
      const ledger = await readLedger();
      const daily = (await store.get(dayKey(utcDay(now())))) || {};
      const res = evaluate(cfg, ledger, daily, ipHash, 3);
      return {
        open: res.ok,
        code: res.ok ? null : res.code,
        message: res.ok ? null : MESSAGES[res.code],
        liveRunsLedger: ledger.runs.length,
        liveCreditsLedger: round4(ledger.totalCredits),
      };
    },

    // Reserve the runs a whole game needs, so a started game is never cut off half way.
    reserve(ipHash, runsNeeded) {
      return locked(async () => {
        const cfg = await readConfig();
        const ledger = await readLedger();
        const day = utcDay(now());
        const daily = (await store.get(dayKey(day))) || { runs: 0, ips: {}, reservedCredits: 0 };
        const res = evaluate(cfg, ledger, daily, ipHash, runsNeeded);
        if (!res.ok) return { ...res, message: MESSAGES[res.code] };
        daily.runs = (daily.runs || 0) + runsNeeded;
        daily.ips = daily.ips || {};
        daily.ips[ipHash] = (daily.ips[ipHash] || 0) + runsNeeded;
        daily.reservedCredits = round4((daily.reservedCredits || 0) + runsNeeded * cfg.planningCreditsPerRun);
        await store.set(dayKey(day), daily);
        return { ok: true, day, reservedCredits: runsNeeded * cfg.planningCreditsPerRun };
      });
    },

    // A run finished (or was lost): book its measured cost, release its reservation,
    // and flip the kill switch itself if the next game would cross the cap.
    record({ runId, credits, estimated = false, roomId, day }) {
      return locked(async () => {
        const cfg = await readConfig();
        const ledger = await readLedger();
        const cost = typeof credits === "number" && credits >= 0 ? credits : cfg.planningCreditsPerRun;
        ledger.runs.push({ runId, credits: round4(cost), estimated: estimated || typeof credits !== "number", roomId, at: new Date(now()).toISOString() });
        ledger.totalCredits = round4(ledger.totalCredits + cost);
        await store.set(LEDGER_KEY, ledger);
        const dk = dayKey(day || utcDay(now()));
        const daily = (await store.get(dk)) || null;
        if (daily) {
          daily.reservedCredits = round4(Math.max(0, (daily.reservedCredits || 0) - cfg.planningCreditsPerRun));
          await store.set(dk, daily);
        }
        let flipped = false;
        if (cfg._present && cfg.liveEnabled) {
          const committed = cfg.baselineCredits + ledger.totalCredits + (daily?.reservedCredits || 0);
          if (committed + 3 * cfg.planningCreditsPerRun > cfg.creditCap) {
            const { _present, ...rest } = cfg;
            await store.set(CONFIG_KEY, { ...rest, liveEnabled: false, autoOffAt: new Date(now()).toISOString(), autoOffReason: "credit-cap" });
            flipped = true;
          }
        }
        return { totalCredits: ledger.totalCredits, flipped };
      });
    },

    // A game ended with runs it reserved but never started (a lost chain stops early).
    release({ day, runs }) {
      if (!runs || runs <= 0) return Promise.resolve();
      return locked(async () => {
        const cfg = await readConfig();
        const dk = dayKey(day || utcDay(now()));
        const daily = await store.get(dk);
        if (!daily) return;
        daily.reservedCredits = round4(Math.max(0, (daily.reservedCredits || 0) - runs * cfg.planningCreditsPerRun));
        await store.set(dk, daily);
      });
    },
  };
}
