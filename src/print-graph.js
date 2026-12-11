// Prints the LangGraph structure as a Mermaid diagram (used in the README).
//   npm run graph

import { buildGraph } from "./graph.js";

const dummy = { text: async () => "", structured: async () => ({}) };
const graph = buildGraph({ llm: dummy, search: async () => [] });
console.log((await graph.getGraphAsync()).drawMermaid());
