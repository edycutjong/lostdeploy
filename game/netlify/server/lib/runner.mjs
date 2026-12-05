// Netlify Agent Runners wrapper: one game message = one real agent run on the factory site.
//   createSiteAgentRunner  POST /sites/{factory}/agent_runners   (prompt, agent, model, effort, mode, deploy_id)
//   getAgentRunner         GET  /agent_runners/{id}              (state, current_task, preview_state, latest_session_deploy_url)
//   listAgentRunnerSessions GET /agent_runners/{id}/sessions     (steps while running; usage.total_credits_cost when done)
//   stopAgentRunner        POST /agent_runners/{id}/stop         (timeout or a question: free the team's one run slot)
//   getAgentRunnerDiff     GET  /agent_runners/{id}/diff         (unified diff: "what the agent changed", shown in the reel)
// A run that fails, times out or asks a question is LOST: the game shows "the message got lost
// in deploy". There is no fallback site, ever.

export const FACTORY = Object.freeze({
  siteId: "7b7bc41d-51dd-4dc6-b2e5-dfcab9d7c6bd",
  baseDeployId: "6b13d7731a5364464d909864", // the locked single-file starter
  agent: "claude",
  model: "claude-haiku-5-5",
  effort: "low",
  mode: "normal",
});

export function runPrompt(line) {
  return `You are building one message in a game of website telephone. The message is: "${line}"

Turn this project's index.html into a complete, delightful one-page website for that message, as if it were a real business, product or place. Give it a name, a hero, a few sections and at least one small interactive touch.

Rules:
- Edit only index.html. Do not create, rename or delete any other file.
- All CSS and JavaScript inline in index.html. No external assets: no remote images, fonts, CDNs, scripts or network requests. Use CSS, inline SVG and emoji.
- No third-party trademarks, brand names, celebrities or fictional characters. No copyrighted lyrics or music.
- Keep it friendly for all ages. If the message asks for anything hateful, sexual, violent or about a real person, build a gentle site about a harmless misunderstanding instead.
- English only.
- Do not ask questions. Finish in one pass.`;
}

export class LostInDeploy extends Error {
  constructor(reason, { runId = null, credits = null } = {}) {
    super(`lost in deploy: ${reason}`);
    this.reason = reason;
    this.runId = runId;
    this.credits = credits;
  }
}

const TERMINAL_LOST = new Set(["error", "cancelled", "archived", "interrupted"]);

export function createRunner({
  token,
  factory = FACTORY,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  pollMs = 3000,
  timeoutMs = 240_000, // measured runs take 57-64 s; 4 minutes is generous
  busyWaitMs = 180_000, // how long to wait in line for the team's single run slot
  previewWaitMs = 90_000,
  log = () => {},
}) {
  const api = async (method, path, body) => {
    const res = await fetchImpl(`https://api.netlify.com/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "lostdeploy-game" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, text: text.slice(0, 300) };
  };

  async function credits(runId) {
    const r = await api("GET", `/agent_runners/${runId}/sessions`);
    if (!r.ok || !Array.isArray(r.json)) return { credits: null, steps: [] };
    let total = 0;
    let seen = false;
    for (const s of r.json) {
      const c = s?.usage?.total_credits_cost;
      if (typeof c === "number") {
        total += c;
        seen = true;
      }
    }
    const latest = r.json[r.json.length - 1];
    const steps = (latest?.steps || []).map((s) => s.title || s.message).filter(Boolean);
    return { credits: seen ? Math.round(total * 1e7) / 1e7 : null, steps };
  }

  // The agent's own diff against the locked starter (text/plain unified diff).
  async function diff(runId) {
    const res = await fetchImpl(`https://api.netlify.com/api/v1/agent_runners/${runId}/diff`, {
      headers: { authorization: `Bearer ${token}`, "user-agent": "lostdeploy-game" },
    });
    if (!res.ok) return null;
    return (await res.text()).slice(0, 400_000);
  }

  async function stop(runId) {
    try {
      await api("POST", `/agent_runners/${runId}/stop`);
    } catch {
      /* best effort */
    }
  }

  async function create(line, onStatus) {
    const t0 = now();
    for (let attempt = 0; ; attempt++) {
      const r = await api("POST", `/sites/${factory.siteId}/agent_runners`, {
        prompt: runPrompt(line),
        agent: factory.agent,
        model: factory.model,
        effort: factory.effort,
        mode: factory.mode,
        deploy_id: factory.baseDeployId,
      });
      if (r.ok && r.json?.id) return r.json;
      const busy = r.status === 429 || /concurrency_limit|Concurrent agent limit/i.test(r.text);
      if (busy && now() - t0 < busyWaitMs) {
        onStatus({ state: "busy", queue: "The factory's single run slot is in use. Waiting for it to free up." });
        await sleep(Math.min(15_000, 4000 + attempt * 2000));
        continue;
      }
      log("create failed", r.status, r.text);
      throw new LostInDeploy(busy ? "factory-busy" : `create-failed-${r.status}`);
    }
  }

  async function fetchPreview(url, deadline) {
    while (now() < deadline) {
      try {
        const res = await fetchImpl(url, { headers: { "user-agent": "lostdeploy-game" } });
        if (res.status === 200) return await res.text();
      } catch {
        /* retry */
      }
      await sleep(pollMs);
    }
    return null;
  }

  // Start (or resume, after an instance swap) one run and follow it to a live preview.
  async function run(line, { onStatus = () => {}, resumeRunId = null } = {}) {
    const t0 = now();
    let runId = resumeRunId;
    if (!runId) {
      const created = await create(line, onStatus);
      runId = created.id;
    }
    onStatus({ state: "running", id: runId, startedAt: t0, queue: null });
    let doneAt = null;
    let polls = 0;
    while (true) {
      if (now() - t0 > timeoutMs) {
        await stop(runId);
        const c = await credits(runId).catch(() => ({ credits: null }));
        throw new LostInDeploy("timeout", { runId, credits: c.credits });
      }
      const r = await api("GET", `/agent_runners/${runId}`);
      if (r.ok && r.json) {
        const a = r.json;
        const patch = { state: a.state === "new" ? "starting" : a.state === "done" ? "deploying" : "building", task: a.current_task || null };
        if (polls % 2 === 0) {
          const s = await credits(runId).catch(() => ({ steps: [] }));
          if (s.steps.length) patch.steps = s.steps;
        }
        onStatus(patch);
        if (TERMINAL_LOST.has(a.state)) {
          const c = await credits(runId).catch(() => ({ credits: null }));
          throw new LostInDeploy(`run-${a.state}`, { runId, credits: c.credits });
        }
        if (a.state === "await_input") {
          await stop(runId);
          const c = await credits(runId).catch(() => ({ credits: null }));
          throw new LostInDeploy("agent-asked-a-question", { runId, credits: c.credits });
        }
        if (a.state === "done") {
          doneAt ??= now();
          if (a.preview_state === "ready" && a.latest_session_deploy_url) {
            const previewUrl = a.latest_session_deploy_url.replace(/^http:/, "https:");
            const html = await fetchPreview(previewUrl, now() + previewWaitMs);
            const c = await credits(runId).catch(() => ({ credits: null }));
            if (html == null) throw new LostInDeploy("preview-not-reachable", { runId, credits: c.credits });
            const durationMs = now() - t0;
            const patch = await diff(runId).catch(() => null);
            return { runId, previewUrl, credits: c.credits, title: a.title || null, durationMs, html, diff: patch };
          }
          if (/error|fail/i.test(a.preview_state || "") || now() - doneAt > previewWaitMs) {
            const c = await credits(runId).catch(() => ({ credits: null }));
            throw new LostInDeploy("preview-build-failed", { runId, credits: c.credits });
          }
        }
      }
      polls++;
      await sleep(pollMs);
    }
  }

  return { run, stop, credits, diff };
}
