// Turning the edited post into the final Markdown file.
// No AI here: plain code, so the result is always the same and easy to test.

// "How Pomodoro Works!" -> "how-pomodoro-works"
export function slugify(text, maxWords = 6) {
  return (
    String(text)
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/[\s-]+/)
      .filter(Boolean)
      .slice(0, maxWords)
      .join("-") || "post"
  );
}

export function countWords(text) {
  return (String(text).match(/[A-Za-z0-9'’-]+/g) || []).length;
}

const CITATION = /\s?\[(S\d+(?:\s*,\s*S\d+)*)\]/g;

// Collect every [S1] / [S1, S3] marker id used in a text.
export function citedIds(text) {
  const ids = new Set();
  for (const match of String(text).matchAll(CITATION)) {
    for (const id of match[1].split(",")) ids.add(id.trim());
  }
  return [...ids];
}

// [S3] ... [S1, S3]  ->  [[1]](url-of-S3) ... [[2]](url-of-S1)[[1]](url-of-S3)
// Sources are numbered in the order they are first cited. Unknown ids are dropped.
export function formatCitations(text, sources) {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const numberOf = new Map();
  const cited = [];

  const out = String(text).replace(CITATION, (_match, group) => {
    const links = group
      .split(",")
      .map((id) => id.trim())
      .filter((id) => byId.has(id))
      .map((id) => {
        if (!numberOf.has(id)) {
          numberOf.set(id, numberOf.size + 1);
          cited.push({ n: numberOf.get(id), ...byId.get(id) });
        }
        return `[[${numberOf.get(id)}]](${byId.get(id).url})`;
      });
    return links.length ? ` ${links.join("")}` : "";
  });

  return { text: out, cited };
}

// Front matter + post with inline citations + numbered source list.
export function renderPost({ post, seo, sources, date = new Date() }) {
  const { text, cited } = formatCitations(post, sources);
  const day = date.toISOString().slice(0, 10);
  const list = (items) => `[${items.map((item) => JSON.stringify(item)).join(", ")}]`;

  const frontMatter = [
    "---",
    `title: ${JSON.stringify(seo.title)}`,
    `description: ${JSON.stringify(seo.meta_description)}`,
    `slug: ${seo.slug}`,
    `tags: ${list(seo.tags)}`,
    `keywords: ${list(seo.keywords)}`,
    `date: ${day}`,
    "---",
  ].join("\n");

  const sourceList = cited.map((s) => `${s.n}. [${s.title}](${s.url})`).join("\n");

  return `${frontMatter}\n\n${text.trim()}\n\n## Sources\n\n${sourceList}\n`;
}
