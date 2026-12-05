// The Netlify API is faked HERE ONLY, to test the wrapper's control flow. The live site
// always talks to the real Agent Runners API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRunner, runPrompt, LostInDeploy } from "../netlify/server/lib/runner.mjs";

const ID = "6b13d780306187f8bcef20c1";
const resp = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });

function fakeApi(script) {
  const calls = [];
  let clock = 0;
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null, auth: opts.headers?.authorization });
    return script(url, opts.method || "GET", calls);
  };
  return { calls, fetchImpl, now: () => clock, sleep: async (ms) => void (clock += ms) };
}

test("run prompt carries every rule (no AGENTS.md)", () => {
  const p = runPrompt("a bakery that only sells regret");
  for (const rule of ["Edit only index.html", "No external assets", "No third-party trademarks", "English only", "Finish in one pass", "friendly for all ages"]) {
    assert.ok(p.includes(rule), rule);
  }
});

test("happy path: create -> poll -> preview 200 -> credits from sessions", async () => {
  let polls = 0;
  const f = fakeApi((url, method) => {
    if (method === "POST" && url.endsWith("/agent_runners")) return resp(201, { id: ID, state: "new" });
    if (url.endsWith(`/agent_runners/${ID}`)) {
      polls++;
      return resp(200, polls < 3 ? { id: ID, state: "running", current_task: "Writing index.html" } : { id: ID, state: "done", preview_state: "ready", latest_session_deploy_url: "https://agent-x--lostdeploy-factory.netlify.app", title: "Bakery" });
    }
    if (url.endsWith("/sessions")) return resp(200, [{ usage: { total_credits_cost: 1.3013046 }, steps: [{ title: "Read index.html" }] }]);
    if (url.startsWith("https://agent-x")) return resp(200, "<html><title>Second Thoughts Bakery</title></html>");
    return resp(404, {});
  });
  const statuses = [];
  const runner = createRunner({ token: "t0k", fetchImpl: f.fetchImpl, now: f.now, sleep: f.sleep, pollMs: 3000 });
  const out = await runner.run("a bakery that only sells regret", { onStatus: (s) => statuses.push(s) });
  assert.equal(out.runId, ID);
  assert.equal(out.previewUrl, "https://agent-x--lostdeploy-factory.netlify.app");
  assert.equal(out.credits, 1.3013046);
  assert.match(out.html, /Second Thoughts/);
  const create = f.calls.find((c) => c.method === "POST");
  assert.equal(create.body.model, "claude-haiku-5-5");
  assert.equal(create.body.effort, "low");
  assert.equal(create.body.deploy_id, "6b13d7731a5364464d909864");
  assert.match(create.url, /\/sites\/7b7bc41d-51dd-4dc6-b2e5-dfcab9d7c6bd\/agent_runners$/);
  assert.ok(statuses.some((s) => s.task === "Writing index.html"));
  assert.ok(statuses.some((s) => Array.isArray(s.steps) && s.steps[0] === "Read index.html"));
});

test("busy slot (HTTP 429): waits in line, then runs", async () => {
  let tries = 0;
  const f = fakeApi((url, method) => {
    if (method === "POST" && url.endsWith("/agent_runners")) {
      tries++;
      return tries < 3 ? resp(429, { error_code: "concurrency_limit_reached" }) : resp(201, { id: ID });
    }
    if (url.endsWith(`/agent_runners/${ID}`)) return resp(200, { state: "done", preview_state: "ready", latest_session_deploy_url: "https://p.example" });
    if (url.endsWith("/sessions")) return resp(200, []);
    return resp(200, "<html></html>");
  });
  const statuses = [];
  const out = await createRunner({ token: "t", fetchImpl: f.fetchImpl, now: f.now, sleep: f.sleep }).run("x", { onStatus: (s) => statuses.push(s) });
  assert.equal(tries, 3);
  assert.equal(out.runId, ID);
  assert.ok(statuses.some((s) => s.state === "busy"));
  assert.equal(out.credits, null);
});

test("timeout stops the run (frees the slot) and is LOST, not faked", async () => {
  const f = fakeApi((url, method) => {
    if (method === "POST" && url.endsWith("/agent_runners")) return resp(201, { id: ID });
    if (url.endsWith(`/agent_runners/${ID}`)) return resp(200, { state: "running" });
    if (url.endsWith("/stop")) return resp(202, "");
    if (url.endsWith("/sessions")) return resp(200, [{ usage: { total_credits_cost: 0.9 } }]);
    return resp(404, {});
  });
  const runner = createRunner({ token: "t", fetchImpl: f.fetchImpl, now: f.now, sleep: f.sleep, timeoutMs: 30_000 });
  await assert.rejects(runner.run("x"), (e) => e instanceof LostInDeploy && e.reason === "timeout" && e.credits === 0.9 && e.runId === ID);
  assert.ok(f.calls.some((c) => c.url.endsWith(`/agent_runners/${ID}/stop`) && c.method === "POST"));
});

test("agent asking a question = stop + lost", async () => {
  const f = fakeApi((url, method) => {
    if (method === "POST" && url.endsWith("/agent_runners")) return resp(201, { id: ID });
    if (url.endsWith(`/agent_runners/${ID}`)) return resp(200, { state: "await_input" });
    if (url.endsWith("/sessions")) return resp(200, []);
    return resp(202, "");
  });
  await assert.rejects(createRunner({ token: "t", fetchImpl: f.fetchImpl, now: f.now, sleep: f.sleep }).run("x"), (e) => e.reason === "agent-asked-a-question");
});

test("preview build failure = lost", async () => {
  const f = fakeApi((url, method) => {
    if (method === "POST" && url.endsWith("/agent_runners")) return resp(201, { id: ID });
    if (url.endsWith(`/agent_runners/${ID}`)) return resp(200, { state: "done", preview_state: "error" });
    if (url.endsWith("/sessions")) return resp(200, [{ usage: { total_credits_cost: 2.344896 } }]);
    return resp(404, {});
  });
  await assert.rejects(createRunner({ token: "t", fetchImpl: f.fetchImpl, now: f.now, sleep: f.sleep }).run("x"), (e) => e.reason === "preview-build-failed" && e.credits === 2.344896);
});

test("resume after an instance swap polls the existing run, never creates a second one", async () => {
  const f = fakeApi((url, method) => {
    if (method === "POST") throw new Error("must not create");
    if (url.endsWith(`/agent_runners/${ID}`)) return resp(200, { state: "done", preview_state: "ready", latest_session_deploy_url: "https://p.example" });
    if (url.endsWith("/sessions")) return resp(200, [{ usage: { total_credits_cost: 1.5 } }]);
    return resp(200, "<html></html>");
  });
  const out = await createRunner({ token: "t", fetchImpl: f.fetchImpl, now: f.now, sleep: f.sleep }).run("x", { resumeRunId: ID });
  assert.equal(out.runId, ID);
});

test("errors never carry the token", async () => {
  const f = fakeApi(() => resp(500, "boom"));
  try {
    await createRunner({ token: "SECRET-TOKEN-123", fetchImpl: f.fetchImpl, now: f.now, sleep: f.sleep }).run("x");
    assert.fail("should throw");
  } catch (e) {
    assert.ok(!String(e.message).includes("SECRET"));
    assert.equal(e.reason, "create-failed-500");
  }
});
