// Prints the Gemini models your key can use, so you can pick GEMINI_MODEL in .env.
//   npm run models

import { loadEnv } from "./env.js";

loadEnv();
const key = process.env.GEMINI_API_KEY;
if (!key) {
  console.error("GEMINI_API_KEY is missing in .env");
  process.exit(1);
}

const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
  headers: { "x-goog-api-key": key },
});
if (!res.ok) {
  console.error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  process.exit(1);
}
const { models = [] } = await res.json();
const names = models
  .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
  .map((m) => m.name.replace(/^models\//, ""))
  .filter((name) => /gemini/.test(name) && !/(image|tts|audio|live|embedding|vision)/.test(name));

console.log("Text models you can use:\n" + names.map((n) => `  ${n}`).join("\n"));
