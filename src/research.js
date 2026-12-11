// Research tools used by the Researcher agent.
//
//   1. Web search: Wikipedia's free search API (no key needed).
//   2. Local RAG corpus: any .md / .txt files you put in the corpus/ folder.
//
// Both are turned into "sources": { id: "S1", title, url, text }.
// The text is not the whole page, only the passages most related to the topic
// (simple keyword retrieval), so the prompts stay small.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const WIKI_API = "https://en.wikipedia.org/w/api.php";
const USER_AGENT = "ContentStudio-HW4/1.0 (university homework project; https://github.com/) Node.js";

const STOP_WORDS = new Set(
  "a an and are as at be by for from has have how in is it its of on or that the this to was what when where which who why with your you".split(" "),
);

// ---------- small text helpers ----------

export function terms(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 2 && !STOP_WORDS.has(word));
}

// Split text into passages of about `size` characters, on paragraph borders.
export function chunkText(text, size = 900) {
  const paragraphs = text
    .split(/\n\s*\n|\n(?==+ )/)
    .map((p) => p.replace(/^=+ .* =+$/gm, "").trim())
    .filter((p) => p.length > 40);

  const chunks = [];
  let current = "";
  for (const paragraph of paragraphs) {
    if (current && current.length + paragraph.length > size) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n${paragraph}` : paragraph;
  }
  if (current) chunks.push(current);
  return chunks;
}

// How many topic words appear in the passage (more = more relevant).
export function score(chunk, queryTerms) {
  const words = terms(chunk);
  const unique = new Set(queryTerms);
  let hits = 0;
  for (const word of words) if (unique.has(word)) hits++;
  return hits / Math.sqrt(words.length + 1);
}

// Keep the best passages of one document, in their original order.
export function bestPassages(text, queryTerms, { keep = 2, maxChars = 1800 } = {}) {
  const chunks = chunkText(text);
  const ranked = chunks
    .map((chunk, index) => ({ chunk, index, score: score(chunk, queryTerms) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, keep)
    .sort((a, b) => a.index - b.index);
  return ranked.map((r) => r.chunk).join("\n").slice(0, maxChars);
}

// ---------- tool 1: Wikipedia search ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Wikipedia allows only a few requests per second: small pause before each call,
// and wait + retry when it answers 429 (too many requests).
async function wikiGet(params, fetchImpl, { pauseMs = 300, retries = 3 } = {}) {
  const url = `${WIKI_API}?${new URLSearchParams({ format: "json", formatversion: "2", ...params })}`;
  for (let attempt = 0; ; attempt++) {
    if (pauseMs) await sleep(pauseMs);
    const res = await fetchImpl(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) return res.json();
    if (res.status !== 429 || attempt >= retries) throw new Error(`Wikipedia API ${res.status}`);
    await sleep(pauseMs ? 2000 * 2 ** attempt : 0);
  }
}

const pageUrl = (title) => `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;

// Full-text search: articles that mention the query words.
export async function wikipediaSearch(query, { limit = 2, fetchImpl = fetch, pauseMs } = {}) {
  const data = await wikiGet({ action: "query", list: "search", srsearch: query, srlimit: String(limit) }, fetchImpl, { pauseMs });
  return (data.query?.search || []).map((hit) => ({ title: hit.title, url: pageUrl(hit.title) }));
}

// Title lookup: the article whose TITLE matches best (e.g. "Pomodoro Technique").
export async function wikipediaTitle(subject, { fetchImpl = fetch, pauseMs } = {}) {
  const data = await wikiGet({ action: "opensearch", search: subject, limit: "1", namespace: "0" }, fetchImpl, { pauseMs });
  const title = Array.isArray(data) ? data[1]?.[0] : undefined;
  return title ? { title, url: pageUrl(title) } : null;
}

export async function wikipediaText(title, { fetchImpl = fetch, pauseMs } = {}) {
  const data = await wikiGet(
    { action: "query", prop: "extracts", explaintext: "1", redirects: "1", titles: title },
    fetchImpl,
    { pauseMs },
  );
  return data.query?.pages?.[0]?.extract || "";
}

// ---------- tool 2: local RAG corpus ----------
// File format: first line "# Title", optional line "Source: https://...", then text.

export function loadLocalCorpus(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /\.(md|txt)$/i.test(name) && !/^readme/i.test(name))
    .map((name) => {
      const raw = readFileSync(join(dir, name), "utf8");
      const title = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() || name;
      const url = raw.match(/^Source:\s*(\S+)/im)?.[1] || `${dir}/${name}`;
      const text = raw.replace(/^#\s+.+$/m, "").replace(/^Source:.*$/im, "").trim();
      return { title, url, text };
    })
    .filter((doc) => doc.text.length > 0);
}

// ---------- the research tool the Researcher agent calls ----------

export function createSearch({ corpusDir = "corpus", maxSources = 6, fetchImpl = fetch, log = () => {}, pauseMs = 300 } = {}) {
  return async function research(queries, topic, mainSubject = "") {
    const queryTerms = terms([topic, mainSubject, ...queries].join(" "));
    const documents = [];
    const seen = new Set();
    const opts = { fetchImpl, pauseMs };

    async function addPage(hit, { main = false } = {}) {
      if (seen.has(hit.title)) return;
      seen.add(hit.title);
      const text = await wikipediaText(hit.title, opts);
      if (text) documents.push({ ...hit, text, main });
    }

    // 1. The main article (title lookup). Always kept, ranked first.
    if (mainSubject) {
      try {
        const hit = await wikipediaTitle(mainSubject, opts);
        log("tool_call", { tool: "wikipedia_title", query: mainSubject, hits: hit ? [hit.title] : [] });
        if (hit) await addPage(hit, { main: true });
      } catch (err) {
        log("tool_error", { tool: "wikipedia_title", query: mainSubject, error: err.message });
      }
    }

    // 2. Full-text search, one query at a time. A failing query is logged and skipped.
    for (const query of queries) {
      try {
        const hits = await wikipediaSearch(query, opts);
        log("tool_call", { tool: "wikipedia_search", query, hits: hits.map((h) => h.title) });
        for (const hit of hits) await addPage(hit);
      } catch (err) {
        log("tool_error", { tool: "wikipedia_search", query, error: err.message });
      }
    }

    // Local corpus (optional).
    const local = loadLocalCorpus(corpusDir);
    if (local.length) log("tool_call", { tool: "local_corpus", files: local.map((d) => d.title) });
    documents.push(...local);

    // Rank documents by relevance and keep the best ones.
    // Weak matches (less than 40% of the best score) are dropped; the main article is always kept.
    const ranked = documents
      .map((doc) => ({ ...doc, passages: bestPassages(doc.text, queryTerms) }))
      .map((doc) => ({ ...doc, relevance: score(doc.passages, queryTerms) }))
      .filter((doc) => doc.passages.length > 100);
    const best = Math.max(0, ...ranked.filter((d) => !d.main).map((d) => d.relevance));
    return ranked
      .filter((doc) => doc.main || (doc.relevance > 0 && doc.relevance >= 0.4 * best))
      .sort((a, b) => Number(b.main) - Number(a.main) || b.relevance - a.relevance)
      .slice(0, maxSources)
      .map((doc, i) => ({ id: `S${i + 1}`, title: doc.title, url: doc.url, text: doc.passages }));
  };
}
