// Local trace: every step goes to the console AND to a JSONL file in traces/.
// This is a backup next to LangSmith: one JSON object per line, easy to read later.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function createTracer({ dir = "traces", name = "run", quiet = false } = {}) {
  const runId = `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${runId}.jsonl`);
  const started = Date.now();

  function log(type, data = {}) {
    const entry = { t_ms: Date.now() - started, type, ...data };
    appendFileSync(file, JSON.stringify(entry) + "\n");
    if (!quiet) console.log(format(entry));
  }

  return { runId, file, log };
}

function short(value, max = 160) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text && text.length > max ? `${text.slice(0, max)}...` : text;
}

function format(e) {
  switch (e.type) {
    case "start":
      return `\n=== START  topic="${e.topic}"`;
    case "node_start":
      return `[${e.node}] working...`;
    case "node_end":
      return `[${e.node}] done in ${(e.ms / 1000).toFixed(1)}s  ${short(e.summary, 200)}`;
    case "node_error":
      return `[${e.node}] ERROR ${e.error}`;
    case "tool_call":
      return `   -> ${e.tool} ${short(e.query || e.files || "")} ${e.hits ? "=> " + short(e.hits) : ""}`;
    case "tool_error":
      return `   -> ${e.tool} FAILED (${e.error})`;
    case "llm_call":
      return `   . ${e.role} answered (${e.model}, ${(e.ms / 1000).toFixed(1)}s)`;
    case "llm_error":
      return `   ! ${e.role} ${e.model} attempt ${e.attempt}: ${e.kind} (${short(e.error, 120)})`;
    case "llm_switch":
      return `   ! ${e.role}: giving up on ${e.from}, trying the next model`;
    case "route":
      return `   ~ route: ${e.from} -> ${e.to} (${e.reason})`;
    case "human_gate":
      return `[${e.node}] paused, waiting for a human decision`;
    case "human_decision":
      return `   human: ${e.approved ? "APPROVED" : "REJECTED"}${e.feedback ? ` (feedback: "${e.feedback}")` : ""}`;
    case "end":
      return `=== END    status=${e.status} ${e.file || ""}\n`;
    default:
      return `[${e.type}] ${short(e)}`;
  }
}
