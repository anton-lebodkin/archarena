/**
 * Rewrites the generated moderator diagram in docs/architecture.md from `reduce`.
 *
 *   npm run docs:diagram
 */
import { readFileSync, writeFileSync } from "node:fs";
import { withDiagram } from "../src/diagram";

const path = "docs/architecture.md";
const updated = withDiagram(readFileSync(path, "utf8"));
if (updated === null) {
  console.error(`${path} has no moderator-diagram markers.`);
  process.exit(1);
}
writeFileSync(path, updated);
console.log(`Updated the moderator diagram in ${path}.`);
