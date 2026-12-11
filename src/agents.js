// The six agents (+ the human approval gate and the publish step).
// Every agent is a function: it gets the shared state and returns ONLY the fields it changes.
// LangGraph merges those fields into the shared state for the next agent.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { interrupt } from "@langchain/langgraph";

import * as P from "./prompts.js";
import { QueriesSchema, OutlineSchema, FactCheckSchema, SeoSchema } from "./schemas.js";
import { terms, score } from "./research.js";
import { citedIds, countWords, renderPost, slugify } from "./publish.js";

// ---------- helpers ----------

// Used only with --demo-loop (see README): a claim no source supports.
export const DEMO_FALSE_CLAIM = "This approach was first described in the year 1066 by a group of medieval monks [S1].";

function sourcesBlock(sources) {
  return sources.map((s) => `[${s.id}] ${s.title} (${s.url})\n${s.text}`).join("\n\n");
}

// Models sometimes wrap Markdown in ``` fences or repeat the heading. Clean that up.
export function cleanBody(text) {
  return String(text)
    .replace(/^```(?:markdown|md)?\s*\n/i, "")
    .replace(/\n```\s*$/, "")
    .replace(/^\s*#{1,6} .*\n+/, "")
    .trim();
}

export function assembleDraft(title, sections) {
  return [`# ${title}`, ...sections.map((s) => `## ${s.heading}\n\n${s.body}`)].join("\n\n");
}

const norm = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Which section does a flagged claim belong to? By heading first, else by word overlap.
export function sectionIndexForClaim(claim, sections) {
  const target = norm(claim.section);
  const byHeading = sections.findIndex((s) => {
    const heading = norm(s.heading);
    return heading && target && (heading === target || heading.includes(target) || target.includes(heading));
  });
  if (byHeading >= 0) return byHeading;

  const claimTerms = terms(claim.claim);
  let best = 0;
  sections.forEach((s, i) => {
    if (score(s.body, claimTerms) > score(sections[best].body, claimTerms)) best = i;
  });
  return best;
}

const unique = (items) => [...new Set(items.map((x) => String(x).trim()).filter(Boolean))];
const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);

// ---------- agents ----------

export function createAgents({ llm, search, log = () => {}, outputDir = "output", now = () => new Date() }) {
  return {
    // 1. RESEARCHER: plans search queries, calls the search tool, builds the research corpus.
    async researcher(state) {
      const { main_subject: mainSubject, queries } = await llm.structured(
        "researcher",
        QueriesSchema,
        P.RESEARCHER,
        `Topic: ${state.topic}\nAudience: ${state.audience}`,
      );
      let list = unique(queries).slice(0, 4);
      if (!list.length) list = [state.topic];

      let sources = await search(list, state.topic, mainSubject);

      // Replan: if nothing was found, try once more with just the topic.
      if (!sources.length) {
        log("route", { from: "researcher", to: "researcher", reason: "no sources, retrying with the plain topic" });
        list = [state.topic];
        sources = await search(list, state.topic, mainSubject);
      }
      if (!sources.length) {
        throw new Error("Researcher found no sources. Check the internet connection or add files to corpus/.");
      }
      return { main_subject: mainSubject, research_queries: list, sources };
    },

    // 2. OUTLINER: structured outline with sections and key claims.
    async outliner(state) {
      const ids = new Set(state.sources.map((s) => s.id));
      const outline = await llm.structured(
        "outliner",
        OutlineSchema,
        P.OUTLINER,
        `Topic: ${state.topic}\nAudience: ${state.audience}\nTarget length: about ${state.target_words} words\n\nSOURCES:\n${sourcesBlock(state.sources)}`,
      );
      const sections = outline.sections.slice(0, 6).map((s) => ({
        ...s,
        source_ids: s.source_ids.filter((id) => ids.has(id)),
      }));
      if (!sections.length) throw new Error("Outliner returned no sections.");
      return { outline: { title: outline.title.trim(), sections } };
    },

    // 3. WRITER: first time writes section by section; after the fact-checker, revises flagged sections.
    async writer(state) {
      const revising = Boolean(state.fact_check?.needs_revision && state.sections?.length);
      const wordsPerSection = Math.round(state.target_words / state.outline.sections.length);

      if (!revising) {
        const sections = [];
        for (const plan of state.outline.sections) {
          const own = state.sources.filter((s) => plan.source_ids.includes(s.id));
          const sources = own.length ? own : state.sources;
          const body = await llm.text(
            "writer",
            P.WRITER,
            [
              `Post title: ${state.outline.title}`,
              `Audience: ${state.audience}`,
              `Section heading: ${plan.heading}`,
              `Section goal: ${plan.goal}`,
              `Key claims to cover:\n- ${plan.key_claims.join("\n- ")}`,
              `Other sections (do not repeat their content): ${state.outline.sections
                .filter((other) => other !== plan)
                .map((other) => other.heading)
                .join("; ")}`,
              `Length: about ${wordsPerSection} words`,
              `SOURCES:\n${sourcesBlock(sources)}`,
            ].join("\n\n"),
          );
          sections.push({ heading: plan.heading, body: cleanBody(body) });
        }
        // --demo-loop: add one clearly false claim, so the trace shows the fact-checker sending the draft back.
        if (state.demo_loop) {
          const last = sections.at(-1);
          last.body += `\n\n${DEMO_FALSE_CLAIM}`;
          log("route", { from: "writer", to: "fact_checker", reason: `demo: added a false claim to "${last.heading}"` });
        }
        return { sections, draft: assembleDraft(state.outline.title, sections) };
      }

      // Revision: group the flagged claims by section, rewrite only those sections.
      const problems = state.sections.map(() => []);
      for (const claim of state.fact_check.flagged) {
        problems[sectionIndexForClaim(claim, state.sections)].push(claim);
      }

      const sections = [];
      for (const [i, section] of state.sections.entries()) {
        if (!problems[i].length) {
          sections.push(section);
          continue;
        }
        const notes = problems[i].map((c) => `- [${c.status}] "${c.claim}" -> ${c.note}`).join("\n");
        const body = await llm.text(
          "writer",
          P.WRITER_REVISION,
          [
            `Section heading: ${section.heading}`,
            `Current section text:\n${section.body}`,
            `Fact-checker notes:\n${notes}`,
            `SOURCES:\n${sourcesBlock(state.sources)}`,
          ].join("\n\n"),
        );
        sections.push({ heading: section.heading, body: cleanBody(body) });
      }
      return {
        sections,
        draft: assembleDraft(state.outline.title, sections),
        revision_count: state.revision_count + 1,
      };
    },

    // 4. FACT-CHECKER: checks each claim against the sources (AI) + checks citation ids (code).
    async fact_checker(state) {
      const known = new Set(state.sources.map((s) => s.id));
      const report = await llm.structured(
        "factChecker",
        FactCheckSchema,
        P.FACT_CHECKER,
        `SOURCES:\n${sourcesBlock(state.sources)}\n\nDRAFT:\n${state.draft}`,
      );

      const claims = report.claims.map((c) => ({ ...c, source_ids: c.source_ids.filter((id) => known.has(id)) }));

      // Code check: a citation to a source that does not exist is always unsupported.
      for (const section of state.sections) {
        const bad = citedIds(section.body).filter((id) => !known.has(id));
        if (bad.length) {
          claims.push({
            section: section.heading,
            claim: `Citation to unknown source ${bad.join(", ")}`,
            status: "unsupported",
            source_ids: [],
            note: `Only use these source ids: ${[...known].join(", ")}.`,
          });
        }
      }

      const flagged = claims.filter((c) => c.status !== "supported");
      const round = (state.review_notes?.length || 0) + 1;
      return {
        fact_check: { round, claims, flagged, summary: report.summary, needs_revision: flagged.length > 0 },
        review_notes: [
          { round, checked: claims.length, flagged: flagged.length, summary: report.summary, flagged_claims: flagged },
        ],
      };
    },

    // 5. EDITOR: style, flow, clarity; enforces the brief (length + audience).
    async editor(state) {
      const reEditing = Boolean(state.human_feedback && state.edited_post);
      const base = reEditing ? state.edited_post : state.draft;
      const stillBad = state.fact_check?.flagged || [];

      const parts = [
        `BRIEF:\n- Audience: ${state.audience}\n- Target length: about ${state.target_words} words (plus or minus 15%)\n- Tone: friendly, clear, practical`,
      ];
      if (stillBad.length) parts.push(`STILL UNSUPPORTED CLAIMS (remove them):\n- ${stillBad.map((c) => c.claim).join("\n- ")}`);
      if (reEditing) parts.push(`HUMAN REVIEWER FEEDBACK (apply it):\n${state.human_feedback}`);
      parts.push(`POST:\n${base}`);

      let post = cleanFence(await llm.text("editor", P.EDITOR, parts.join("\n\n")));

      // Safety checks in code: the editor must not drop all citations or the title.
      if (citedIds(base).length && !citedIds(post).length) {
        log("route", { from: "editor", to: "editor", reason: "editor removed all citations, keeping the unedited version" });
        post = base;
      }
      if (!/^# /m.test(post)) post = `# ${state.outline.title}\n\n${post}`;

      return { edited_post: post, word_count: countWords(post.replace(/\[S\d+(?:,\s*S\d+)*\]/g, "")) };
    },

    // 6. SEO AGENT: title, meta description, tags, keywords, slug.
    async seo_agent(state) {
      const seo = await llm.structured("seo", SeoSchema, P.SEO, `POST:\n${state.edited_post}`);
      return {
        seo: {
          title: clip(seo.title.trim(), 70),
          meta_description: clip(seo.meta_description.trim(), 155),
          tags: unique(seo.tags).slice(0, 6),
          keywords: unique(seo.keywords).slice(0, 8),
          slug: slugify(seo.slug || seo.title),
        },
      };
    },

    // HUMAN-IN-THE-LOOP GATE (bonus): the graph pauses here until a person approves.
    async approval_gate(state) {
      if (state.auto_approve) return { approval: { approved: true, by: "auto-approve flag" } };

      const answer = interrupt({
        title: state.seo.title,
        slug: state.seo.slug,
        meta_description: state.seo.meta_description,
        words: state.word_count,
        preview: state.edited_post,
      });
      return {
        approval: { approved: Boolean(answer?.approved), by: "human", feedback: answer?.feedback || "" },
        approval_rounds: (state.approval_rounds || 0) + 1,
        human_feedback: answer?.feedback || "",
      };
    },

    // PUBLISH: write the final Markdown file with inline citations.
    async publish(state) {
      const markdown = renderPost({ post: state.edited_post, seo: state.seo, sources: state.sources, date: now() });
      mkdirSync(outputDir, { recursive: true });
      const path = join(outputDir, `${state.seo.slug}.md`);
      writeFileSync(path, markdown);
      return { final_post: markdown, output_path: path };
    },
  };
}

function cleanFence(text) {
  return String(text)
    .replace(/^```(?:markdown|md)?\s*\n/i, "")
    .replace(/\n```\s*$/, "")
    .trim();
}
