// Text helpers: turn a built site's HTML into the words a player actually sees,
// and measure how much of the first line survives down the chain.

const STOP = new Set(
  (
    "a an and are as at be but by for from has have in into is it its of on or our " +
    "that the their them they this to was were will with you your we us only just " +
    "very really about over under than then there here what when where which who why how " +
    "all any can could would should not no yes one some more most much many so too"
  ).split(" ")
);

export function htmlToText(html) {
  if (typeof html !== "string") return "";
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/g, "'")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function htmlTitle(html) {
  if (typeof html !== "string") return "";
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  return m ? htmlToText(m[1]).slice(0, 90) : "";
}

// Lowercase stems good enough for "did this idea survive": strip plural/-ing/-ed endings.
export function stem(word) {
  let w = word.toLowerCase().replace(/[^a-z]/g, "");
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ies")) w = w.slice(0, -3) + "y";
  else if (w.length > 4 && w.endsWith("es") && /(sh|ch|x|ss)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  return w;
}

export function contentWords(line) {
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

function stemSet(text) {
  const set = new Set();
  for (const raw of String(text || "").split(/[^A-Za-z']+/)) {
    const w = raw.replace(/'/g, "");
    if (w.length >= 3) set.add(stem(w));
  }
  return set;
}

// For one chain: which words of line 1 are still visible on each built site.
export function measureDrift(firstLine, siteTexts) {
  const words = contentWords(firstLine);
  return siteTexts.map((text) => {
    if (text == null) return null; // lost link
    const have = stemSet(text);
    const alive = words.filter((w) => have.has(w.stem)).map((w) => w.word);
    return { alive, total: words.length };
  });
}

export function wordSurvives(word, text) {
  if (!word || text == null) return false;
  return stemSet(text).has(stem(word));
}

// Player lines: one line, plain text, bounded.
export const LINE_MAX = 120;
export function cleanLine(input) {
  return String(input || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[`"<>{}\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LINE_MAX);
}

// Summarise the agent's unified diff: which files it touched, lines added and removed.
export function diffStat(patch) {
  if (typeof patch !== "string" || !patch) return null;
  const files = [];
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/ b\/(.+)$/);
      files.push(m ? m[1] : "?");
    } else if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    } else if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { files, added, removed };
}
