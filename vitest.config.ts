// One project per module group (signal and dom, fetch, actions), so each suite
// keeps the settings it was written under. The signal, dom and fetch suites
// never set the strict options, and a root-level `expect.requireAssertions`
// reaches every project, `extends` or not, so they are spread only into the
// projects that had them.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { playwright } from "@vitest/browser-playwright";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

function chromium() {
  return {
    enabled: true,
    headless: true,
    provider: playwright({
      launchOptions: {
        channel: "chromium",
        // Chromium caps animation frames at ~60Hz, about 16.7ms per awaited frame.
        args: ["--disable-frame-rate-limit"],
      },
    }),
    instances: [{ browser: "chromium" as const }],
    viewport: { width: 1280, height: 720 },
    screenshotFailures: false,
  };
}

// The browsers the browser projects run in, which CI sets from package.json's
// cplieger.browsers. Chromium alone runs when it is unset, as locally.
const ENGINES = (process.env["CPLIEGER_BROWSERS"] ?? "chromium").split(",") as (
  "chromium" | "firefox" | "webkit"
)[];

function engines() {
  return {
    ...chromium(),
    instances: ENGINES.map((browser) =>
      browser === "chromium"
        ? { browser }
        : { browser, provider: playwright({ launchOptions: {} }) },
    ),
  };
}

// A real redirect for the redirect tests: only a browser's network stack
// enforces fetch's redirect mode, which a stubbed fetchFn never exercises.
// GET or POST /__redirect/from/<id> answers 307 to /__redirect/to/<id>, and
// /__redirect/hits/<id> reports how many requests each of the two received,
// with the method and the first BODY_CAP bytes of the body of the last one
// the target received, then forgets the id. /__redirect/origin names a second
// server, another origin, whose /__redirect/from/<id> admits any preflight and
// answers the 307 without Access-Control-Allow-Origin, so the browser rejects
// it before redirect handling. /__redirect/fail/<id> answers 409 with a JSON
// error body. <id> is a UUID; anything else is a 404.
interface Hits {
  from: number;
  to: number;
  method?: string;
  body?: string;
}

const BODY_CAP = 4096;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function redirectFixture(): Plugin {
  const hits = new Map<string, Hits>();
  const countOf = (id: string): Hits => {
    const count = hits.get(id) ?? { from: 0, to: 0 };
    hits.set(id, count);
    return count;
  };
  const answer = (cross: boolean) => (req: IncomingMessage, res: ServerResponse) => {
    const [, kind = "", id = ""] = (req.url ?? "").split("/");
    res.setHeader("Cache-Control", "no-store");
    const local = kind === "to" || kind === "hits" || kind === "fail";
    if (!ID.test(id) || !(kind === "from" || (!cross && local))) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (cross && req.method === "OPTIONS") {
      res.statusCode = 204;
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin ?? "*");
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Access-Control-Allow-Headers", "content-type");
      res.end();
      return;
    }
    if (kind === "fail") {
      res.statusCode = 409;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "taken", code: "conflict" }));
      return;
    }
    if (kind === "hits") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(hits.get(id) ?? { from: 0, to: 0 }));
      hits.delete(id);
      return;
    }
    const count = countOf(id);
    if (kind === "from") {
      count.from++;
      res.statusCode = 307;
      res.setHeader("Location", `/__redirect/to/${id}`);
      res.end();
      return;
    }
    count.to++;
    count.method = req.method ?? "";
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body = (body + chunk).slice(0, BODY_CAP);
    });
    req.on("end", () => {
      count.body = body;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(count));
    });
  };
  return {
    name: "reactive-redirect-fixture",
    configureServer(server) {
      const other = createServer((req, res) => {
        const url = req.url ?? "";
        if (url.startsWith("/__redirect/")) {
          req.url = url.slice("/__redirect".length);
          answer(true)(req, res);
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      other.listen(0, "127.0.0.1");
      server.httpServer?.on("close", () => other.close());
      server.middlewares.use("/__redirect/origin", (_req, res) => {
        const address = other.address() as AddressInfo;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ origin: `http://127.0.0.1:${address.port}` }));
      });
      server.middlewares.use("/__redirect", answer(false));
    },
  };
}

const EXCLUDE = ["**/node_modules/**", "**/.stryker-tmp/**"];

const strict = {
  passWithNoTests: false,
  allowOnly: false,
  globals: false,
  expect: {
    requireAssertions: true,
  },
  clearMocks: true,
  mockReset: true,
  restoreMocks: true,
  unstubEnvs: true,
  unstubGlobals: true,
  testTimeout: 5000,
  hookTimeout: 10000,
  sequence: {
    shuffle: { files: false, tests: false },
    concurrent: false,
    hooks: "stack",
  },
  printConsoleTrace: true,
  expandSnapshotDiff: true,
  chaiConfig: {
    truncateThreshold: 0,
    showDiff: true,
    includeStack: true,
  },
} as const;

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "reactive",
          isolate: true,
          exclude: [...EXCLUDE, "src/**/*.node.test.ts"],
          include: ["src/index.exports.test.ts", "src/signal/**/*.test.ts", "src/dom/**/*.test.ts"],
          browser: engines(),
        },
      },
      {
        plugins: [redirectFixture()],
        test: {
          name: "fetch",
          isolate: true,
          exclude: [...EXCLUDE, "src/**/*.node.test.ts"],
          include: ["src/fetch/**/*.test.ts"],
          browser: engines(),
        },
      },
      {
        plugins: [redirectFixture()],
        test: {
          ...strict,
          name: "actions",
          include: ["src/actions/**/*.test.ts"],
          isolate: true,
          exclude: [...EXCLUDE, "src/**/*.node.test.ts"],
          browser: engines(),
        },
      },
      {
        test: {
          ...strict,
          name: "node",
          environment: "node",
          isolate: true,
          exclude: EXCLUDE,
          include: ["src/**/*.node.test.ts"],
        },
      },
    ],
    bail: process.env["CI"] ? 1 : 0,
    slowTestThreshold: 300,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.d.ts", "src/**/*-setup.ts", "src/**/test-helpers/**"],
      reportOnFailure: true,
      reporter: ["text", "text-summary", "lcov"],
    },
  },
});
