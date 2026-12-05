// AI Gateway is faked HERE ONLY to test line cleaning, model fallback and labelled fallbacks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPlayers, AI_MODELS } from "../netlify/server/lib/players.mjs";
import { htmlToText, measureDrift, cleanLine, wordSurvives } from "../netlify/server/lib/text.mjs";

const env = { GOOGLE_GEMINI_BASE_URL: "https://gw.example/gemini", GEMINI_API_KEY: "k" };
const reply = (text, status = 200) => ({ status, ok: status < 300, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { totalTokenCount: 42 } }) });

test("lookAndWrite: one clean line, no quotes or full stop, model recorded", async () => {
  let prompt = "";
  const p = createPlayers({ env, fetchImpl: async (url, o) => ((prompt = JSON.parse(o.body).contents[0].parts[0].text), reply('"a laundry for bad first impressions."\nextra line')) });
  const r = await p.lookAndWrite("otto", "<title>Fresh Start</title><h1>Wash away first impressions</h1><script>secret()</script>");
  assert.equal(r.line, "a laundry for bad first impressions");
  assert.equal(r.model, AI_MODELS[0]);
  assert.ok(prompt.includes("Wash away first impressions"));
  assert.ok(!prompt.includes("secret()"));
  assert.ok(prompt.includes("You are Otto"));
});

test("unavailable model falls through to the next flash-lite model", async () => {
  const seen = [];
  const p = createPlayers({ env, fetchImpl: async (url) => (seen.push(url), seen.length === 1 ? reply("", 404) : reply("a gym for clouds")) });
  const r = await p.firstLine("wren");
  assert.equal(r.line, "a gym for clouds");
  assert.equal(r.model, AI_MODELS[1]);
});

test("gateway down: AI reads only the headline, and says so (fallback-headline)", async () => {
  const p = createPlayers({ env, fetchImpl: async () => reply("", 500) });
  const r = await p.lookAndWrite("juniper", "<title>Mistwhistle Light Co.</title>");
  assert.equal(r.model, "fallback-headline");
  assert.match(r.line, /Mistwhistle/);
});

test("moderation: blocklist without a network call, BLOCK from the model, fail-open only to the blocklist", async () => {
  let calls = 0;
  const p = createPlayers({ env, fetchImpl: async () => (calls++, reply("BLOCK")) });
  assert.equal((await p.moderate("a porn shop")).ok, false);
  assert.equal(calls, 0);
  assert.equal((await p.moderate("a shop run by a famous singer")).ok, false);
  const down = createPlayers({ env, fetchImpl: async () => reply("", 500) });
  const r = await down.moderate("a bakery that only sells regret");
  assert.equal(r.ok, true);
  assert.equal(r.model, "blocklist-only");
});

test("text: html to visible words, drift per site, bets, line cleaning", () => {
  assert.equal(htmlToText("<style>x{}</style><p>Hello&nbsp;<b>there</b></p><svg><text>no</text></svg>"), "Hello there");
  const d = measureDrift("a bakery that only sells regret", ["Second Thoughts Bakery sells regrets", null, "A cloud gym"]);
  assert.deepEqual(d[0].alive.sort(), ["bakery", "regret", "sells"]);
  assert.equal(d[1], null);
  assert.equal(d[2].alive.length, 0);
  assert.equal(wordSurvives("regret", "we stock regrets"), true);
  assert.equal(cleanLine('  <b>"hi"</b>\n there '), "bhi/b there");
  assert.equal(cleanLine("x".repeat(500)).length, 120);
});
