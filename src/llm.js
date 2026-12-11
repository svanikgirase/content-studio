// One small wrapper around Gemini (through LangChain), used by every agent.
//
// Two ways to call the model:
//   - text(role, system, user)               -> plain text (writer, editor)
//   - structured(role, schema, system, user) -> object that matches a zod schema
//                                               (researcher, outliner, fact-checker, SEO)
//
// Because we use LangChain's ChatGoogleGenerativeAI, every call shows up in
// LangSmith automatically (when LANGSMITH_TRACING=true), named after the role.
//
// Robustness (free tier is often busy):
//   - every call has a time limit (CALL_TIMEOUT_MS)
//   - busy / rate limit (429, 500, 503, timeout): wait and retry (5s, 10s, 20s)
//   - model not found (404), quota used up, or still busy after the retries: switch to the next fallback model

import { ChatGoogleGenerativeAI } from "@langchain/google-genai";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Writing roles get a bit more creativity, checking roles stay strict.
const TEMPERATURE = { writer: 0.6, editor: 0.5 };
const RETRIES_PER_MODEL = 3;
const CALL_TIMEOUT_MS = 120_000;

export function errorKind(err) {
  const text = `${err?.status ?? ""} ${err?.message ?? err}`;
  if (/\b404\b|not found|is not supported/i.test(text)) return "missing";
  if (/exceeded your current quota|quota exceeded/i.test(text)) return "quota"; // usually the daily limit: switch model now
  if (/\b(429|500|503)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|quota|timeout|timed out|aborted|fetch failed/i.test(text)) return "busy";
  return "fatal"; // e.g. wrong API key: retrying will not help
}

export function createLLM({ apiKey, models, fallbackModels = [], delayMs = 4000, log = () => {}, makeClient }) {
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing. Copy .env.example to .env and add your key.");
  }

  makeClient ??= (role, model) =>
    new ChatGoogleGenerativeAI({ apiKey, model, temperature: TEMPERATURE[role] ?? 0.2, maxRetries: 0 });

  const clients = new Map();
  const client = (role, model) => {
    const key = `${role}:${model}`;
    if (!clients.has(key)) clients.set(key, makeClient(role, model));
    return clients.get(key);
  };

  // Models that failed for good in this run (not found / quota used up) are skipped next time.
  const dead = new Set();
  const candidates = (role) => [models[role], ...fallbackModels].filter((m, i, all) => m && all.indexOf(m) === i && !dead.has(m));

  // Simple rate limiter: at most one call every `delayMs` milliseconds.
  let lastCall = 0;
  async function throttle() {
    const wait = lastCall + delayMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
  }

  async function call(role, run) {
    let lastError;
    for (const model of candidates(role)) {
      for (let attempt = 1; attempt <= RETRIES_PER_MODEL; attempt++) {
        await throttle();
        const started = Date.now();
        try {
          const result = await run(client(role, model), {
            runName: role,
            tags: [role],
            metadata: { model },
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          });
          log("llm_call", { role, model, ms: Date.now() - started });
          return result;
        } catch (err) {
          lastError = err;
          const kind = errorKind(err);
          log("llm_error", { role, model, attempt, kind, error: shortError(err) });
          if (kind === "fatal") throw err;
          if (kind === "missing" || kind === "quota") break;
          if (attempt < RETRIES_PER_MODEL) await sleep(5000 * 2 ** (attempt - 1));
        }
      }
      dead.add(model);
      log("llm_switch", { role, from: model });
    }
    throw new Error(`All Gemini models failed for ${role}: ${lastError?.message ?? lastError}`);
  }

  const messages = (system, user) => [
    ["system", system],
    ["human", user],
  ];

  return {
    models,

    text(role, system, user) {
      return call(role, async (model, config) => contentToText((await model.invoke(messages(system, user), config)).content));
    },

    structured(role, schema, system, user) {
      return call(role, (model, config) =>
        model.withStructuredOutput(schema, { name: `${role}_output` }).invoke(messages(system, user), config),
      );
    },
  };
}

// "[GoogleGenerativeAI Error]: Error fetching from https://...: [503 ...] text" -> "[503 ...] text"
export function shortError(err) {
  return String(err?.message ?? err)
    .replace(/^\[GoogleGenerativeAI Error\]:\s*/, "")
    .replace(/^Error fetching from \S+:\s*/, "")
    .slice(0, 160);
}

// Gemini can answer with a string or with a list of parts. We only keep text parts.
export function contentToText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => typeof part === "string" || part?.type === "text")
    .map((part) => (typeof part === "string" ? part : part.text))
    .join("")
    .trim();
}
