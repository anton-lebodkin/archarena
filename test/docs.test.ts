import { describe, expect, it } from "vitest";
import architecture from "../docs/architecture.md?raw";
import { DIAGRAM_END, DIAGRAM_START, diagramBlock, moderatorDiagram } from "../src/diagram";
import { TRANSITIONS } from "../src/moderator";

describe("the moderator diagram in docs/architecture.md", () => {
  it("is the one that reduce produces", () => {
    const start = architecture.indexOf(DIAGRAM_START);
    const end = architecture.indexOf(DIAGRAM_END);
    expect(start, "the diagram markers are missing").toBeGreaterThanOrEqual(0);
    expect(architecture.slice(start, end + DIAGRAM_END.length), "run `npm run docs:diagram` after changing the moderator").toBe(diagramBlock());
  });

  it("has an edge for every event and every phase an event can leave", () => {
    const diagram = moderatorDiagram();
    for (const [event, t] of Object.entries(TRANSITIONS)) {
      expect(diagram).toContain(event);
      for (const phase of t.from) expect(diagram).toMatch(new RegExp(`^  ${phase} --> `, "m"));
    }
  });
});
