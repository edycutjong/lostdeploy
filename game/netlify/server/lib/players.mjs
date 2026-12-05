// AI players, through Netlify AI Gateway (Gemini REST, cheapest flash-lite model).
// An AI player never sees the previous line: it "looks" at the neighbour's site by reading
// the visible text of the real preview HTML, then passes the message on in one line.

import { cleanLine, htmlTitle, htmlToText } from "./text.mjs";

export const AI_MODELS = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-flash-lite-latest"];

const PERSONAS = {
  juniper: "You are Juniper. You remember how the page felt more than what it said, and you describe it plainly.",
  otto: "You are Otto. You skim, get excited, and blow up the single loudest detail you noticed.",
  wren: "You are Wren. You fixate on one small odd detail and make it the whole point.",
};

const SEEDS = [
  "bakery", "lighthouse", "museum", "laundromat", "zoo", "post office", "library", "gym", "hotel", "garden",
  "taxi", "school", "radio station", "barber", "observatory", "ferry", "toy shop", "weather service", "choir", "bank",
];

const FIRST_LINE_EXAMPLES = ["a bakery that only sells regret", "a lighthouse that only warns ships about feelings", "a gym for retired clouds"];

export function createPlayers({ env = process.env, fetchImpl = globalThis.fetch, random = Math.random, log = () => {} }) {
  const base = env.GOOGLE_GEMINI_BASE_URL || (env.NETLIFY_AI_GATEWAY_URL ? `${env.NETLIFY_AI_GATEWAY_URL}/gemini` : null);
  const key = env.GEMINI_API_KEY || env.NETLIFY_AI_GATEWAY_KEY;
  let modelIdx = 0;

  async function generate(prompt, { maxTokens = 60, temperature = 1.0 } = {}) {
    if (!base || !key) throw new Error("ai-gateway-not-configured");
    for (let i = modelIdx; i < AI_MODELS.length; i++) {
      const model = AI_MODELS[i];
      const res = await fetchImpl(`${base.replace(/\/$/, "")}/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature },
        }),
      });
      if (res.status === 404 || res.status === 400) {
        log("model unavailable", model, res.status);
        modelIdx = i + 1;
        continue;
      }
      if (!res.ok) throw new Error(`ai-gateway-${res.status}`);
      const json = await res.json();
      const text = (json?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
      return { text, model, usage: json?.usageMetadata || null };
    }
    throw new Error("ai-gateway-no-model");
  }

  const oneLine = (s) =>
    cleanLine(String(s || "").split("\n").find((l) => l.trim()) || "")
      .replace(/^[-*\d.\s]+/, "")
      .replace(/^["']|["']$/g, "")
      .replace(/[.!]+$/, "")
      .trim();

  return {
    async firstLine(persona = "juniper") {
      const seed = SEEDS[Math.floor(random() * SEEDS.length)];
      try {
        const r = await generate(
          `${PERSONAS[persona] || PERSONAS.juniper} You are starting a game of website telephone. Invent ONE short, funny premise ` +
            `for a small business, place or service involving a ${seed}, under 12 words, lowercase, no names, no brands, no quotes. ` +
            `Examples of the style: ${FIRST_LINE_EXAMPLES.join("; ")}. Reply with the premise only.`,
          { maxTokens: 40, temperature: 1.1 }
        );
        const line = oneLine(r.text);
        if (line) return { line, model: r.model, usage: r.usage };
      } catch (e) {
        log("firstLine failed", e.message);
      }
      return { line: `a ${seed} that is open only when nobody needs it`, model: "fallback-template", usage: null };
    },

    // The 20-second look, for an AI: read the visible site, pass the message on.
    async lookAndWrite(persona, html) {
      const title = htmlTitle(html);
      // A 20-second look is the first screens of the page, not the whole thing.
      const text = htmlToText(html).slice(0, 1200);
      try {
        const r = await generate(
          `${PERSONAS[persona] || PERSONAS.juniper} You are playing website telephone. You just looked at a website for 20 seconds. ` +
            `Here is what was on screen:\n---\nTitle: ${title}\n${text}\n---\n` +
            `Pass the message on as ONE short premise in the form "a <place, business or product> that <its twist>", ` +
            `under 12 words, lowercase, in your own words, coloured by what you personally noticed. ` +
            `Do not repeat the site's name. No brands, no quotes, no full stop. Reply with the premise only.`,
          { maxTokens: 50, temperature: 0.9 }
        );
        const line = oneLine(r.text);
        if (line) return { line, model: r.model, usage: r.usage };
      } catch (e) {
        log("lookAndWrite failed", e.message);
      }
      // Gateway down: the player reads only the headline. Labelled in the reel as a fallback.
      return { line: cleanLine(title ? `something called ${title}` : "a website nobody could quite explain"), model: "fallback-headline", usage: null };
    },

    // Player lines become public websites: screen them before any run starts.
    async moderate(line) {
      if (/\b(nazi|hitler|porn|nsfw|sex|rape|kill yourself|suicide|nigg|fag|retard)\b/i.test(line)) return { ok: false, reason: "That line can't be built here. Try another." };
      try {
        const r = await generate(
          `You screen lines for a family-friendly public game where each line becomes a public website. ` +
            `Line: "${line}"\nAnswer BLOCK if it is hateful, sexual, violent, harassing, contains personal data, names a real person, ` +
            `or names a brand, trademark or fictional character. Otherwise answer OK. Reply with one word: OK or BLOCK.`,
          { maxTokens: 5, temperature: 0 }
        );
        if (/BLOCK/i.test(r.text)) return { ok: false, reason: "That line can't be built here (no real people, brands, characters or anything unkind). Try another." };
        return { ok: true, model: r.model };
      } catch (e) {
        log("moderate failed", e.message);
        return { ok: true, model: "blocklist-only" };
      }
    },
  };
}
