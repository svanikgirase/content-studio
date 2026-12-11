// Structured outputs: the model must answer in exactly these shapes.
// LangChain turns each zod schema into a JSON schema for Gemini.

import { z } from "zod";

// Researcher: which searches to run.
export const QueriesSchema = z.object({
  main_subject: z.string().describe("Encyclopedia article title of the main subject, e.g. 'Pomodoro Technique'"),
  queries: z.array(z.string()).describe("2 to 4 short web search queries for the topic"),
});

// Outliner: the plan of the post.
export const OutlineSchema = z.object({
  title: z.string().describe("Working title of the blog post"),
  sections: z
    .array(
      z.object({
        heading: z.string().describe("Section heading"),
        goal: z.string().describe("What this section must explain, in one sentence"),
        key_claims: z.array(z.string()).describe("2 to 4 factual claims this section will make"),
        source_ids: z.array(z.string()).describe("Source ids that support the claims, e.g. S1"),
      }),
    )
    .describe("3 to 6 sections in reading order"),
});

// Fact-checker: one entry per factual claim in the draft.
export const FactCheckSchema = z.object({
  claims: z.array(
    z.object({
      section: z.string().describe("Heading of the section where the claim appears"),
      claim: z.string().describe("The claim, quoted or closely paraphrased from the draft"),
      status: z.enum(["supported", "partially_supported", "unsupported"]),
      source_ids: z.array(z.string()).describe("Source ids that were checked for this claim"),
      note: z.string().describe("Why it is (not) supported and how to fix it"),
    }),
  ),
  summary: z.string().describe("One or two sentences about the overall factual quality"),
});

// SEO agent: publishing metadata.
export const SeoSchema = z.object({
  title: z.string().describe("SEO title, max 60 characters"),
  meta_description: z.string().describe("Meta description, max 155 characters"),
  tags: z.array(z.string()).describe("3 to 6 short tags"),
  keywords: z.array(z.string()).describe("4 to 8 search keywords"),
  slug: z.string().describe("URL slug, lowercase words joined by hyphens"),
});
