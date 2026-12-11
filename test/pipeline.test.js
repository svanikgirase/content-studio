// Tests run WITHOUT Gemini and WITHOUT internet: a fake LLM and a fake search tool.
//   npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "@langchain/langgraph";

import { buildGraph } from "../src/graph.js";
import { QueriesSchema, OutlineSchema, FactCheckSchema, SeoSchema } from "../src/schemas.js";
import { formatCitations, slugify, citedIds } from "../src/publish.js";
import { chunkText, bestPassages, terms, createSearch } from "../src/research.js";
import { cleanBody, sectionIndexForClaim, DEMO_FALSE_CLAIM } from "../src/agents.js";
import { createLLM, errorKind, shortError } from "../src/llm.js";

const SOURCES = [
  { id: "S1", title: "Pomodoro Technique", url: "https://en.wikipedia.org/wiki/Pomodoro_Technique", text: "The technique uses a timer to break work into intervals, typically 25 minutes long, separated by short breaks." },
  { id: "S2", title: "Francesco Cirillo", url: "https://en.wikipedia.org/wiki/Francesco_Cirillo", text: "Francesco Cirillo developed the technique in the late 1980s when he was a university student." },
];

// Fake LLM: answers by role. `factChecks` is a queue of fact-check results (one per round).
function fakeLLM({ factChecks }) {
  const calls = [];
  const schemaFor = { researcher: QueriesSchema, outliner: OutlineSchema, factChecker: FactCheckSchema, seo: SeoSchema };
  const queue = [...factChecks];

  const answers = {
    researcher: () => ({ main_subject: "Pomodoro Technique", queries: ["pomodoro technique", "francesco cirillo"] }),
    outliner: () => ({
      title: "The Pomodoro Technique Explained",
      sections: [
        { heading: "What it is", goal: "Define it", key_claims: ["25 minute intervals"], source_ids: ["S1"] },
        { heading: "Where it came from", goal: "History", key_claims: ["Cirillo, late 1980s"], source_ids: ["S2", "S99"] },
      ],
    }),
    factChecker: () => queue.shift() ?? factChecks.at(-1),
    seo: () => ({
      title: "Pomodoro Technique: A Simple Guide",
      meta_description: "Learn how the Pomodoro Technique works.",
      tags: ["productivity", "study", "productivity"],
      keywords: ["pomodoro", "time management"],
      slug: "Pomodoro Technique Guide!",
    }),
  };

  return {
    calls,
    async structured(role, schema, system, user) {
      calls.push({ role, kind: "structured", user });
      assert.equal(schema, schemaFor[role], `wrong schema for ${role}`);
      return schema.parse(answers[role]()); // the fake answer must match the real schema
    },
    async text(role, system, user) {
      calls.push({ role, kind: "text", user, system });
      if (role === "writer") {
        if (user.includes("Fact-checker notes")) return "Cirillo created it in the late 1980s as a student [S2].";
        if (user.includes("Section heading: Where it came from")) return "## Where it came from\n\nCirillo invented it in 1975 [S2]. It is used by NASA [S7].";
        return "It splits work into 25-minute intervals with short breaks [S1].";
      }
      if (role === "editor") {
        const post = user.split("POST:\n")[1];
        return "```markdown\n" + post.replace("It splits", "The technique splits") + "\n```";
      }
      throw new Error(`unexpected text role ${role}`);
    },
  };
}

const BAD_ROUND = {
  claims: [
    { section: "What it is", claim: "25-minute intervals", status: "supported", source_ids: ["S1"], note: "ok" },
    { section: "Where it came from", claim: "Cirillo invented it in 1975", status: "unsupported", source_ids: ["S2"], note: "Source says late 1980s." },
  ],
  summary: "One date is wrong.",
};
const GOOD_ROUND = {
  claims: [
    { section: "What it is", claim: "25-minute intervals", status: "supported", source_ids: ["S1"], note: "ok" },
    { section: "Where it came from", claim: "late 1980s as a student", status: "supported", source_ids: ["S2"], note: "ok" },
  ],
  summary: "All good.",
};

function setup({ factChecks, maxRevisions = 2 }) {
  const llm = fakeLLM({ factChecks });
  const events = [];
  const outputDir = mkdtempSync(join(tmpdir(), "studio-"));
  const graph = buildGraph({
    llm,
    search: async () => SOURCES,
    log: (type, data) => events.push({ type, ...data }),
    maxRevisions,
    outputDir,
    now: () => new Date("2026-12-11T10:00:00Z"),
  });
  return { llm, events, graph, outputDir };
}

const input = { topic: "The Pomodoro Technique", audience: "students", target_words: 400 };
const config = (id) => ({ configurable: { thread_id: id } });

test("full pipeline: fact-checker sends the draft back once, then the post is published", async () => {
  const { llm, events, graph } = setup({ factChecks: [BAD_ROUND, GOOD_ROUND] });
  const state = await graph.invoke({ ...input, auto_approve: true }, config("t1"));

  // order of agents, with the loop writer -> fact_checker -> writer
  const order = events.filter((e) => e.type === "node_end").map((e) => e.node);
  assert.deepEqual(order, [
    "researcher", "outliner", "writer", "fact_checker", "writer", "fact_checker",
    "editor", "seo_agent", "approval_gate", "publish",
  ]);

  // shared state has everything the homework asks for
  assert.equal(state.sources.length, 2);
  assert.equal(state.outline.sections.length, 2);
  assert.deepEqual(state.outline.sections[1].source_ids, ["S2"], "invented source id S99 removed");
  assert.equal(state.revision_count, 1);
  assert.equal(state.review_notes.length, 2, "both fact-check rounds kept");
  assert.equal(state.review_notes[0].flagged, 2, "wrong date + unknown source S7");
  assert.equal(state.review_notes[1].flagged, 0);

  // only the bad section was rewritten
  const revisions = llm.calls.filter((c) => c.role === "writer" && c.user.includes("Fact-checker notes"));
  assert.equal(revisions.length, 1);
  assert.match(revisions[0].user, /1975/);
  assert.match(revisions[0].user, /unknown source S7/);

  // final Markdown: front matter, inline citation links, source list, no fences
  assert.match(state.final_post, /^---\ntitle: "Pomodoro Technique: A Simple Guide"/);
  assert.match(state.final_post, /slug: pomodoro-technique-guide/);
  assert.match(state.final_post, /tags: \["productivity", "study"\]/);
  assert.match(state.final_post, /\[\[1\]\]\(https:\/\/en\.wikipedia\.org\/wiki\/Pomodoro_Technique\)/);
  assert.match(state.final_post, /## Sources\n\n1\. \[Pomodoro Technique\]/);
  assert.doesNotMatch(state.final_post, /```|\[S\d/);
  assert.ok(existsSync(state.output_path));
  assert.equal(readFileSync(state.output_path, "utf8"), state.final_post);
});

test("loop stops after MAX_REVISIONS and the editor is told to remove what is still unsupported", async () => {
  const { llm, events, graph } = setup({ factChecks: [BAD_ROUND], maxRevisions: 2 });
  const state = await graph.invoke({ ...input, auto_approve: true }, config("t2"));

  assert.equal(state.revision_count, 2);
  assert.equal(state.review_notes.length, 3);
  const last = events.filter((e) => e.type === "route" && e.from === "fact_checker").at(-1);
  assert.equal(last.to, "editor");
  assert.match(last.reason, /max revisions/);
  const editorCall = llm.calls.find((c) => c.role === "editor");
  assert.match(editorCall.user, /STILL UNSUPPORTED CLAIMS/);
  assert.ok(state.output_path);
});

test("human approval gate: pause, reject with feedback, editor runs again, then approve", async () => {
  const { llm, graph } = setup({ factChecks: [GOOD_ROUND] });

  let state = await graph.invoke(input, config("t3"));
  assert.ok(state.__interrupt__?.length, "graph paused for a human");
  assert.equal(state.__interrupt__[0].value.slug, "pomodoro-technique-guide");
  assert.equal(state.output_path, undefined, "nothing published yet");

  state = await graph.invoke(new Command({ resume: { approved: false, feedback: "Make the intro shorter." } }), config("t3"));
  assert.ok(state.__interrupt__?.length, "paused again after re-edit");
  const editorCalls = llm.calls.filter((c) => c.role === "editor");
  assert.equal(editorCalls.length, 2);
  assert.match(editorCalls[1].user, /HUMAN REVIEWER FEEDBACK \(apply it\):\nMake the intro shorter\./);

  state = await graph.invoke(new Command({ resume: { approved: true } }), config("t3"));
  assert.equal(state.approval.approved, true);
  assert.ok(state.output_path);
});

test("human rejects without feedback: nothing is published", async () => {
  const { graph } = setup({ factChecks: [GOOD_ROUND] });
  await graph.invoke(input, config("t4"));
  const state = await graph.invoke(new Command({ resume: { approved: false, feedback: "" } }), config("t4"));
  assert.equal(state.output_path, undefined);
  assert.equal(state.__interrupt__, undefined);
});

test("researcher replans when the first search finds nothing", async () => {
  const llm = fakeLLM({ factChecks: [GOOD_ROUND] });
  const queries = [];
  const graph = buildGraph({
    llm,
    search: async (...args) => (queries.push(args), queries.length === 1 ? [] : SOURCES),
    outputDir: mkdtempSync(join(tmpdir(), "studio-")),
  });
  const state = await graph.invoke({ ...input, auto_approve: true }, config("t5"));
  assert.deepEqual(queries[1], [["The Pomodoro Technique"], "The Pomodoro Technique", "Pomodoro Technique"]);
  assert.ok(state.output_path);
});

test("formatCitations numbers sources by first use and drops unknown ids", () => {
  const { text, cited } = formatCitations("A [S2]. B [S1, S2]. C [S9].", SOURCES);
  assert.equal(
    text,
    `A [[1]](${SOURCES[1].url}). B [[2]](${SOURCES[0].url})[[1]](${SOURCES[1].url}). C.`,
  );
  assert.deepEqual(cited.map((c) => c.id), ["S2", "S1"]);
  assert.deepEqual(citedIds("x [S1, S3] y [S3]"), ["S1", "S3"]);
});

test("helpers: slugify, cleanBody, claim-to-section matching", () => {
  assert.equal(slugify("Café Study Tips: 10 Ways to Focus Better!"), "cafe-study-tips-10-ways-to");
  assert.equal(cleanBody("```markdown\n## Heading\n\nBody text\n```"), "Body text");
  const sections = [{ heading: "Intro", body: "timer intervals breaks" }, { heading: "History", body: "Cirillo student 1980s" }];
  assert.equal(sectionIndexForClaim({ section: "history", claim: "x" }, sections), 1);
  assert.equal(sectionIndexForClaim({ section: "??", claim: "Cirillo was a student" }, sections), 1);
});

test("research: chunking, ranking and the search tool with a fake Wikipedia", async () => {
  const text = "Intro paragraph about something else entirely, long enough to count.\n\nThe Pomodoro timer uses 25 minute work intervals and short breaks for focus.";
  assert.equal(chunkText(text, 50).length, 2);
  assert.match(bestPassages(text, terms("pomodoro intervals"), { keep: 1 }), /Pomodoro timer/);

  let first429 = true;
  const fakeFetch = async (url) => {
    if (url.includes("list=search") && first429) {
      first429 = false;
      return { ok: false, status: 429 }; // Wikipedia busy once -> retried
    }
    const pages = {
      "Pomodoro Technique": "The Pomodoro Technique is a time management method using a timer. ".repeat(4),
      "Timeboxing": "Timeboxing allocates a fixed time period to a planned activity, like the pomodoro timer. ".repeat(3),
      "Pasta": "Pasta is a type of food made from durum wheat. ".repeat(4),
    };
    return {
      ok: true,
      json: async () => {
        if (url.includes("action=opensearch")) return ["pomodoro", ["Pomodoro Technique"], [""], [""]];
        if (url.includes("list=search")) return { query: { search: [{ title: "Pasta" }, { title: "Timeboxing" }, { title: "Pomodoro Technique" }] } };
        const title = new URL(url).searchParams.get("titles");
        return { query: { pages: [{ extract: pages[title] }] } };
      },
    };
  };
  const logs = [];
  const search = createSearch({ corpusDir: "does-not-exist", fetchImpl: fakeFetch, pauseMs: 0, log: (t, d) => logs.push({ t, ...d }) });
  const sources = await search(["time management timer", "timeboxing"], "How the Pomodoro Technique works", "Pomodoro Technique");
  assert.deepEqual(sources.map((s) => s.title), ["Pomodoro Technique", "Timeboxing"], "main article first, unrelated page dropped, no duplicates");
  assert.equal(sources[0].id, "S1");
  assert.equal(sources[0].url, "https://en.wikipedia.org/wiki/Pomodoro_Technique");
  assert.equal(logs.filter((l) => l.tool === "wikipedia_search").length, 2);
  assert.equal(logs.filter((l) => l.tool === "wikipedia_title").length, 1);
});

test("llm: retries when busy, switches model when missing, stops on a fatal error", async () => {
  assert.equal(errorKind(new Error("[429 Too Many Requests] RESOURCE_EXHAUSTED")), "busy");
  assert.equal(errorKind(new Error("[429 Too Many Requests] You exceeded your current quota, please check")), "quota");
  assert.equal(errorKind(new Error("[404 Not Found] models/x is not found")), "missing");
  assert.equal(errorKind(new Error("[400 Bad Request] API key not valid")), "fatal");
  assert.equal(
    shortError(new Error("[GoogleGenerativeAI Error]: Error fetching from https://x.googleapis.com/v1beta/models/m:generateContent: [503 Service Unavailable] busy")),
    "[503 Service Unavailable] busy",
  );

  const tried = [];
  const logs = [];
  const fake = (behaviour) => (role, model) => ({
    invoke: async () => {
      tried.push(model);
      const next = behaviour[model].shift();
      if (next instanceof Error) throw next;
      return { content: next };
    },
  });

  // main model missing -> fallback busy once -> answers
  const llm = createLLM({
    apiKey: "x",
    models: { writer: "main" },
    fallbackModels: ["backup"],
    delayMs: 0,
    log: (t, d) => logs.push({ t, ...d }),
    makeClient: fake({ main: [new Error("404 not found")], backup: [new Error("503 UNAVAILABLE"), [{ type: "text", text: "ok" }]] }),
  });
  // speed up: no real waiting in tests
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realSetTimeout(fn, 0);
  try {
    assert.equal(await llm.text("writer", "s", "u"), "ok");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.deepEqual(tried, ["main", "backup", "backup"]);
  assert.deepEqual(logs.map((l) => l.t), ["llm_error", "llm_switch", "llm_error", "llm_call"]);

  const bad = createLLM({ apiKey: "x", models: { writer: "m" }, delayMs: 0, makeClient: fake({ m: [new Error("400 API key not valid")] }) });
  await assert.rejects(bad.text("writer", "s", "u"), /API key not valid/);
});

test("--demo-loop adds a false claim to the first draft only", async () => {
  const { graph, events } = setup({ factChecks: [GOOD_ROUND] });
  const state = await graph.invoke({ ...input, auto_approve: true, demo_loop: true }, config("t6"));
  const firstDraft = events.find((e) => e.type === "node_end" && e.node === "writer").update.draft;
  assert.ok(firstDraft.endsWith(DEMO_FALSE_CLAIM));
  assert.ok(events.some((e) => e.type === "route" && /demo: added a false claim/.test(e.reason)));
  assert.ok(state.output_path);
});
