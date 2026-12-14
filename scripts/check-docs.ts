/**
 * Checks the docs against the repository:
 *
 * - every relative link and image points at a file that exists;
 * - every #anchor points at a heading in the linked Markdown file;
 * - every link to a test file is labelled with a test title that file really has
 *   (unless the label is the file's own path), so a guarantee can't keep citing a
 *   test that was renamed or deleted;
 * - every Mermaid diagram parses (in a headless browser, with Mermaid's own parser).
 *
 *   npm i --no-save mermaid@12.4.1   # once; kept out of package.json, it's large
 *   npm run docs:check
 *
 * Uses Playwright's Chromium; set PLAYWRIGHT_CHANNEL=chrome to use Google Chrome.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, normalize } from "node:path";
import { chromium } from "playwright";

const DOCS = ["README.md", ...readdirSync("docs").filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`), "docs/evidence/README.md"].filter(existsSync);
const problems: string[] = [];

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens. */
const slug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

const anchorsOf = (md: string) => new Set([...md.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => slug(m[1]!)));

const testTitles = (file: string) => new Set([...readFileSync(file, "utf8").matchAll(/\b(?:it|describe)\(\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!));

/** Markdown links and images, plus the src and srcset of HTML <img> and <source>, outside code blocks. */
function targets(md: string): Array<{ text: string; target: string }> {
  const prose = md.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  const links = [...prose.matchAll(/!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => ({ text: m[1]!, target: m[2]! }));
  const html = [...prose.matchAll(/\b(?:src|srcset)="([^"]+)"/g)].map((m) => ({ text: "", target: m[1]! }));
  return [...links, ...html];
}

for (const doc of DOCS) {
  const md = readFileSync(doc, "utf8");
  for (const { text, target } of targets(md)) {
    if (/^(https?:|mailto:)/.test(target)) continue;
    const [path = "", anchor] = target.split("#");
    const file = path ? normalize(join(dirname(doc), decodeURIComponent(path))) : doc;
    const where = `${doc}: (${target})`;
    if (!existsSync(file)) {
      problems.push(`${where} points at a missing file`);
      continue;
    }
    if (anchor && file.endsWith(".md") && !anchorsOf(readFileSync(file, "utf8")).has(anchor)) problems.push(`${where} has no heading #${anchor}`);
    if (/^test\/.+\.test\.ts$/.test(file) && text !== file && !testTitles(file).has(text)) problems.push(`${where} is labelled "${text}", which isn't a test title in ${file}`);
  }
}

// Mermaid: parse every block with the real parser, in a page with no network.
const diagrams = DOCS.flatMap((doc) => [...readFileSync(doc, "utf8").matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m, i) => ({ where: `${doc}: mermaid block ${i + 1}`, source: m[1]! })));
let mermaidPath: string;
try {
  mermaidPath = createRequire(import.meta.url).resolve("mermaid/dist/mermaid.min.js");
} catch {
  console.error("Mermaid isn't installed. Run: npm i --no-save mermaid@12.4.1");
  process.exit(2);
}
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const page = await browser.newPage();
await page.route("**/*", (route) => route.abort());
await page.setContent("<!doctype html><body></body>");
await page.addScriptTag({ path: mermaidPath });
for (const d of diagrams) {
  const error = await page.evaluate(async (source) => {
    try {
      await (globalThis as unknown as { mermaid: { parse(s: string): Promise<unknown> } }).mermaid.parse(source);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }, d.source);
  if (error) problems.push(`${d.where} doesn't parse: ${error.split("\n")[0]}`);
}
await browser.close();

if (problems.length > 0) {
  console.error(problems.map((p) => `✗ ${p}`).join("\n"));
  process.exit(1);
}
console.log(`Docs OK: ${DOCS.length} files, ${DOCS.reduce((n, d) => n + targets(readFileSync(d, "utf8")).length, 0)} links and images, ${diagrams.length} Mermaid diagrams.`);
