// All settings come from .env, so nothing is hard-coded in the agents.
//
// Model per agent role:
//   - "main" model for roles that need careful reasoning or good writing
//     (outliner, writer, fact-checker, editor)
//   - "lite" model for short, simple jobs (search queries, SEO fields)
// GEMINI_MODEL_LITE not set -> gemini-3.5-flash-lite. Set it to an empty value to use the main model everywhere.

export function loadConfig(env = process.env) {
  const main = env.GEMINI_MODEL || "gemini-3.8-flash";
  const lite = env.GEMINI_MODEL_LITE ?? "gemini-3.5-flash-lite";

  return {
    apiKey: env.GEMINI_API_KEY,
    models: {
      researcher: lite || main,
      outliner: main,
      writer: main,
      factChecker: main,
      editor: main,
      seo: lite || main,
    },
    // Used when a model is missing or stays busy / out of quota.
    fallbackModels: (env.GEMINI_FALLBACK_MODELS ?? "gemini-3.7-flash,gemini-3.6-flash,gemini-3.5-flash,gemini-3.5-flash-lite")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean),
    // Free tier allows only a few requests per minute, so we wait between calls.
    delayMs: Number(env.LLM_DELAY_MS ?? 4000),
    // How many times the fact-checker may send the draft back to the writer.
    maxRevisions: Number(env.MAX_REVISIONS ?? 2),
    corpusDir: env.CORPUS_DIR || "corpus",
    outputDir: env.OUTPUT_DIR || "output",
    tracing: env.LANGSMITH_TRACING === "true",
    langsmithProject: env.LANGSMITH_PROJECT || "default",
  };
}
