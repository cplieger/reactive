import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { build } from "esbuild";
import { expect, it } from "vitest";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");

interface Manifest {
  exports: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

async function manifest(): Promise<Manifest> {
  return JSON.parse(await readFile(join(PACKAGE_ROOT, "package.json"), "utf8")) as Manifest;
}

it("marks the httpwire peer optional", async () => {
  const pkg = await manifest();
  expect(pkg.peerDependencies?.["@cplieger/httpwire"]).toBeDefined();
  expect(pkg.peerDependenciesMeta?.["@cplieger/httpwire"]).toEqual({ optional: true });
});

// The optional peer is safe only while these are the subpaths that reach it:
// README and docs/migrating.md tell an app importing one of them to declare
// httpwire itself.
it("reaches httpwire from exactly the fetch and actions subpaths", async () => {
  const pkg = await manifest();
  const reach: string[] = [];
  for (const [subpath, entry] of Object.entries(pkg.exports)) {
    const out = await build({
      entryPoints: [join(PACKAGE_ROOT, entry)],
      bundle: true,
      write: false,
      metafile: true,
      format: "esm",
      platform: "browser",
      external: ["@cplieger/httpwire"],
      logLevel: "silent",
    });
    const imports = Object.values(out.metafile.inputs).flatMap((input) => input.imports);
    if (imports.some((i) => i.path === "@cplieger/httpwire")) {
      reach.push(subpath);
    }
  }
  expect(reach.toSorted()).toEqual(["./actions", "./actions/testing", "./fetch"]);
});
