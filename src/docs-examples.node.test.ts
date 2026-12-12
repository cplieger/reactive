import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");

const read = (path: string): string[] =>
  readFileSync(resolve(PACKAGE_ROOT, path), "utf8").split("\n");

/** The TypeScript fences under `heading`, up to the next heading of its level or above. */
function snippets(doc: string, heading: string): string[][] {
  const level = heading.indexOf(" ");
  const lines = read(doc);
  const start = lines.indexOf(heading);
  const blocks: string[][] = [];
  let block: string[] | undefined;
  let fenced = false;
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (line.startsWith("```")) {
      fenced = !fenced;
      block = fenced && /^```(ts|typescript)$/.test(line) ? [] : undefined;
      if (block !== undefined) {
        blocks.push(block);
      }
    } else if (!fenced && /^#+ /.test(line) && line.indexOf(" ") <= level) {
      break;
    } else {
      block?.push(line);
    }
  }
  return blocks;
}

/** The snippet's non-blank lines the test does not hold, in order after the previous match. */
function missing(snippet: readonly string[], test: readonly string[]): string[] {
  const held = test.map((l) => l.trim());
  const gone: string[] = [];
  let at = 0;
  // A snippet imports from the package, which a test in the package cannot.
  for (const line of snippet
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("import "))) {
    const found = held.indexOf(line, at);
    if (found < 0) {
      gone.push(line);
    } else {
      at = found + 1;
    }
  }
  return gone;
}

describe.each([
  ["docs/http.md", "### More than one request", "src/actions/composed-write-example.test.ts"],
  [
    "docs/transport.md",
    "### Keeping an intent across a reload",
    "src/fetch/transport-example.test.ts",
  ],
  ["docs/transport.md", "## The account", "src/fetch/transport-example.test.ts"],
])("%s %s", (doc, heading, test) => {
  const blocks = snippets(doc, heading);

  it("has a TypeScript snippet", () => {
    expect(blocks.length).toBeGreaterThan(0);
  });

  it.each(blocks.map((b, i) => [i + 1, b] as const))(
    `runs snippet %i as written in ${test}`,
    (_i, block) => {
      expect(missing(block, read(test))).toEqual([]);
    },
  );
});
