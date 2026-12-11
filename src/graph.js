// The orchestration: LangGraph StateGraph.
//
//   START -> researcher -> outliner -> writer -> fact_checker
//                                         ^           |
//                                         |  revise   |  (loop, max MAX_REVISIONS times)
//                                         +-----------+
//                                                     | pass
//                                                     v
//                         editor -> seo_agent -> approval_gate -> publish -> END
//                           ^                          |
//                           +----- human feedback -----+

import { Annotation, StateGraph, START, END, MemorySaver, isGraphInterrupt } from "@langchain/langgraph";
import { createAgents } from "./agents.js";

// ---------- shared state passed between all agents ----------
const keep = () => Annotation(); // "last value wins"

export const StudioState = Annotation.Root({
  // input
  topic: keep(),
  audience: keep(),
  target_words: keep(),
  auto_approve: keep(),
  demo_loop: keep(),
  // research corpus
  main_subject: keep(),
  research_queries: keep(),
  sources: keep(),
  // outline + draft
  outline: keep(),
  sections: keep(),
  draft: keep(),
  revision_count: Annotation({ reducer: (_old, next) => next, default: () => 0 }),
  // review notes: every fact-check round is ADDED to the list (history)
  fact_check: keep(),
  review_notes: Annotation({ reducer: (old, next) => old.concat(next), default: () => [] }),
  // editing + SEO + approval
  edited_post: keep(),
  word_count: keep(),
  seo: keep(),
  approval: keep(),
  approval_rounds: Annotation({ reducer: (_old, next) => next, default: () => 0 }),
  human_feedback: keep(),
  // final post
  final_post: keep(),
  output_path: keep(),
});

// ---------- routing decisions ----------

export function routeAfterFactCheck(state, maxRevisions) {
  if (state.fact_check.needs_revision && state.revision_count < maxRevisions) return "writer";
  return "editor";
}

export function routeAfterApproval(state) {
  if (state.approval?.approved) return "publish";
  if (state.human_feedback && state.approval_rounds < 3) return "editor";
  return END;
}

// ---------- short summaries for the console / trace file ----------

function summarize(node, update) {
  switch (node) {
    case "researcher":
      return { main: update.main_subject, queries: update.research_queries, sources: update.sources.map((s) => `${s.id} ${s.title}`) };
    case "outliner":
      return { title: update.outline.title, sections: update.outline.sections.map((s) => s.heading) };
    case "writer":
      return { mode: update.revision_count ? `revision ${update.revision_count}` : "first draft", sections: update.sections.length };
    case "fact_checker":
      return { round: update.fact_check.round, claims: update.fact_check.claims.length, flagged: update.fact_check.flagged.length };
    case "editor":
      return { words: update.word_count };
    case "seo_agent":
      return update.seo;
    case "approval_gate":
      return update.approval;
    case "publish":
      return { file: update.output_path };
    default:
      return {};
  }
}

// Wrap a node so every start / end / error is written to the trace.
function traced(name, fn, log) {
  return async (state) => {
    log("node_start", { node: name });
    const started = Date.now();
    try {
      const update = await fn(state);
      log("node_end", { node: name, ms: Date.now() - started, summary: summarize(name, update), update });
      return update;
    } catch (err) {
      if (isGraphInterrupt(err)) {
        log("human_gate", { node: name, waiting_for: "human approval" });
      } else {
        log("node_error", { node: name, error: err.message });
      }
      throw err;
    }
  };
}

export function buildGraph({ llm, search, log = () => {}, maxRevisions = 2, outputDir, now, checkpointer }) {
  const agents = createAgents({ llm, search, log, outputDir, now });
  const node = (name) => traced(name, agents[name], log);

  const afterFactCheck = (state) => {
    const next = routeAfterFactCheck(state, maxRevisions);
    const flagged = state.fact_check.flagged.length;
    const reason =
      next === "writer"
        ? `${flagged} claim(s) flagged, sending back to writer`
        : flagged
          ? `still ${flagged} flagged but max revisions (${maxRevisions}) reached, editor removes them`
          : "all claims supported";
    log("route", { from: "fact_checker", to: next, reason });
    return next;
  };

  const afterApproval = (state) => {
    const next = routeAfterApproval(state);
    const reason = state.approval?.approved ? "approved" : next === "editor" ? "rejected with feedback" : "rejected";
    log("route", { from: "approval_gate", to: next === END ? "END" : next, reason });
    return next;
  };

  return new StateGraph(StudioState)
    .addNode("researcher", node("researcher"))
    .addNode("outliner", node("outliner"))
    .addNode("writer", node("writer"))
    .addNode("fact_checker", node("fact_checker"))
    .addNode("editor", node("editor"))
    .addNode("seo_agent", node("seo_agent"))
    .addNode("approval_gate", node("approval_gate"))
    .addNode("publish", node("publish"))
    .addEdge(START, "researcher")
    .addEdge("researcher", "outliner")
    .addEdge("outliner", "writer")
    .addEdge("writer", "fact_checker")
    .addConditionalEdges("fact_checker", afterFactCheck, ["writer", "editor"])
    .addEdge("editor", "seo_agent")
    .addEdge("seo_agent", "approval_gate")
    .addConditionalEdges("approval_gate", afterApproval, ["publish", "editor", END])
    .addEdge("publish", END)
    .compile({ checkpointer: checkpointer ?? new MemorySaver() });
}
