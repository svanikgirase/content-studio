// Command line entry point.
//
//   node src/cli.js "How the Pomodoro Technique works" --audience "university students" --words 800
//
// Options:
//   --audience "..."   who the post is for            (default: "university students")
//   --words N          target length of the post      (default: 800)
//   --auto-approve     skip the human approval gate
//   --save-example     copy the post + trace into examples/ (for the homework submission)
//   --demo-loop        add one false claim to the first draft, to show the fact-check loop in the trace

import { copyFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Command } from "@langchain/langgraph";
import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";

import { loadEnv } from "./env.js";
import { loadConfig } from "./config.js";
import { createLLM } from "./llm.js";
import { createSearch } from "./research.js";
import { createTracer } from "./trace.js";
import { buildGraph } from "./graph.js";
import { slugify } from "./publish.js";

function parseArgs(argv) {
  const args = { audience: "university students", words: 800, autoApprove: false, saveExample: false, demoLoop: false, topic: "" };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--audience") args.audience = argv[++i];
    else if (a === "--words") args.words = Number(argv[++i]);
    else if (a === "--auto-approve") args.autoApprove = true;
    else if (a === "--save-example") args.saveExample = true;
    else if (a === "--demo-loop") args.demoLoop = true;
    else rest.push(a);
  }
  args.topic = rest.join(" ").trim();
  return args;
}

// One line reader for the whole run (works in a terminal and with piped input).
function createPrompter() {
  let lines;
  return {
    async ask(question) {
      lines ??= createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
      process.stdout.write(question);
      const { value, done } = await lines.next();
      if (!process.stdin.isTTY) console.log(value ?? "");
      return done ? "" : value.trim();
    },
    close() {
      lines?.return?.();
    },
  };
}

async function askHuman(payload, prompter) {
  console.log("\n================ HUMAN APPROVAL GATE ================");
  console.log(`Title:       ${payload.title}`);
  console.log(`Slug:        ${payload.slug}`);
  console.log(`Description: ${payload.meta_description}`);
  console.log(`Words:       ${payload.words}`);
  console.log("------------------------------------------------------");
  console.log(payload.preview);
  console.log("======================================================\n");

  const yes = (await prompter.ask("Publish this post? (y/n): ")).toLowerCase().startsWith("y");
  if (yes) return { approved: true };
  const feedback = await prompter.ask("What should the editor change? (press Enter to stop without publishing): ");
  return { approved: false, feedback };
}

async function main() {
  loadEnv();
  const args = parseArgs(process.argv.slice(2));
  if (!args.topic) {
    console.log('Usage: node src/cli.js "<blog topic>" [--audience "..."] [--words 800] [--auto-approve] [--save-example] [--demo-loop]');
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  const tracer = createTracer({ name: slugify(args.topic, 5) });
  const llm = createLLM({
    apiKey: config.apiKey,
    models: config.models,
    fallbackModels: config.fallbackModels,
    delayMs: config.delayMs,
    log: tracer.log,
  });
  const search = createSearch({ corpusDir: config.corpusDir, log: tracer.log });
  const graph = buildGraph({
    llm,
    search,
    log: tracer.log,
    maxRevisions: config.maxRevisions,
    outputDir: config.outputDir,
  });

  // thread_id lets LangGraph pause at the approval gate and continue later.
  const runConfig = {
    configurable: { thread_id: tracer.runId },
    recursionLimit: 60,
    runName: "content-studio",
    tags: ["hw4", "content-studio"],
    metadata: { thread_id: tracer.runId, topic: args.topic, models: config.models }, // thread_id groups the paused + resumed runs in LangSmith
  };

  tracer.log("start", { topic: args.topic, audience: args.audience, words: args.words, demo_loop: args.demoLoop, models: config.models });

  let state = await graph.invoke(
    {
      topic: args.topic,
      audience: args.audience,
      target_words: args.words,
      auto_approve: args.autoApprove,
      demo_loop: args.demoLoop,
    },
    runConfig,
  );

  // The graph stops at interrupt() and returns __interrupt__. We ask the human and resume.
  const prompter = createPrompter();
  while (state.__interrupt__?.length) {
    const answer = await askHuman(state.__interrupt__[0].value, prompter);
    tracer.log("human_decision", answer);
    state = await graph.invoke(new Command({ resume: answer }), runConfig);
  }
  prompter.close();

  if (state.output_path) {
    tracer.log("end", { status: "published", file: state.output_path, revisions: state.revision_count });
    console.log(`Published: ${state.output_path}`);
    console.log(`Trace:     ${tracer.file}`);
    if (args.saveExample) {
      mkdirSync("examples", { recursive: true });
      copyFileSync(state.output_path, join("examples", basename(state.output_path)));
      copyFileSync(tracer.file, join("examples", basename(tracer.file)));
      console.log("Copied post + trace into examples/");
    }
  } else {
    tracer.log("end", { status: "not published" });
    console.log("Not published (rejected at the approval gate).");
  }

  if (config.tracing) {
    console.log(`LangSmith: open https://smith.langchain.com -> project "${config.langsmithProject}"`);
  }
}

main()
  .catch((err) => {
    console.error(`\nERROR: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => awaitAllCallbacks()); // make sure all LangSmith traces are sent before exit
