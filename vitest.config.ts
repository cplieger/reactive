// One project per module group (signal and dom, fetch, actions, router), so each suite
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

// Only a browser's network stack enforces fetch's redirect mode and cuts a
// body, so the tests need a real server: /__redirect/<kind>/<id>, <id> a UUID
// and anything else a 404. /__redirect/origin names a second origin whose
// answers allow CORS except from's 307, so the browser rejects that one before
// redirect handling. hits/<id> reports the counts (sent: the method and body of
// every from, found, drop and follow hit on either origin), then forgets the
// id; MAX_IDS and MAX_SENT cap what is kept.
interface Received {
  method: string;
  body: string;
}

interface Hits {
  from: number;
  to: number;
  method?: string;
  body?: string;
  sent?: Received[];
}

const BODY_CAP = 4096;
const MAX_IDS = 256;
const MAX_SENT = 16;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KINDS = {
  local: [
    "from",
    "to",
    "hits",
    "fail",
    "found",
    "other",
    "drop",
    "cut-sized",
    "cut-chunked",
    "page",
  ],
  cross: ["from", "follow", "to"],
};
const WIRE_VERSION = "0123456789abcdef";

function receive(req: IncomingMessage, done: (received: Received) => void): void {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk: string) => {
    body = (body + chunk).slice(0, BODY_CAP);
  });
  req.on("end", () => done({ method: req.method ?? "", body }));
}

function redirectFixture(): Plugin {
  const hits = new Map<string, Hits>();
  // One plugin object can serve several dev servers, so each server's
  // environments map to the auxiliary server that server started.
  const teardown = new WeakMap<object, () => Promise<void>>();
  const countOf = (id: string): Hits => {
    const known = hits.get(id);
    if (known) {
      return known;
    }
    const oldest = hits.keys().next();
    if (hits.size >= MAX_IDS && !oldest.done) {
      hits.delete(oldest.value);
    }
    const count = { from: 0, to: 0 };
    hits.set(id, count);
    return count;
  };
  const answer = (cross: boolean) => (req: IncomingMessage, res: ServerResponse) => {
    const [, kind = "", id = ""] = (req.url ?? "").split("/");
    res.setHeader("Cache-Control", "no-store");
    if (!ID.test(id) || !KINDS[cross ? "cross" : "local"].includes(kind)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (cross && (req.method === "OPTIONS" || kind !== "from")) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin ?? "*");
    }
    if (cross && req.method === "OPTIONS") {
      res.statusCode = 204;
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
    if (kind === "page") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Wire-Version", WIRE_VERSION);
      res.end("<!doctype html><title>Sign in</title>");
      return;
    }
    if (kind === "cut-sized" || kind === "cut-chunked") {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Wire-Version", WIRE_VERSION);
      if (kind === "cut-sized") {
        res.setHeader("Content-Length", "64");
      }
      // The pause lets the head and first bytes reach the browser before the cut.
      res.write('{"text":"');
      setTimeout(() => res.destroy(), 50);
      return;
    }
    const count = countOf(id);
    if (kind === "to") {
      count.to++;
      receive(req, ({ method, body }) => {
        count.method = method;
        count.body = body;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Wire-Version", WIRE_VERSION);
        res.end(JSON.stringify(count));
      });
      return;
    }
    count.from++;
    const redirect = () => {
      if (kind === "drop") {
        res.destroy();
        return;
      }
      res.statusCode = kind === "found" ? 302 : kind === "other" ? 303 : 307;
      res.setHeader("Location", `/__redirect/to/${id}`);
      res.end();
    };
    receive(req, (received) => {
      count.sent ??= [];
      if (count.sent.length < MAX_SENT) {
        count.sent.push(received);
      }
      redirect();
    });
  };
  return {
    name: "reactive-redirect-fixture",
    configureServer(server) {
      const aux = createServer((req, res) => {
        const url = req.url ?? "";
        if (url.startsWith("/__redirect/")) {
          req.url = url.slice("/__redirect".length);
          answer(true)(req, res);
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      let closed: Promise<void> | undefined;
      const close = () =>
        (closed ??= new Promise<void>((resolve) => {
          aux.closeAllConnections();
          aux.close(() => resolve());
        }));
      for (const environment of Object.values(server.environments)) {
        teardown.set(environment, close);
      }
      const origin = new Promise<string>((resolve, reject) => {
        aux.once("error", reject);
        aux.listen(0, "127.0.0.1", () => {
          resolve(`http://127.0.0.1:${(aux.address() as AddressInfo).port}`);
        });
      });
      // A listen failure is reported to the tests that ask for the origin.
      origin.catch(() => undefined);
      server.middlewares.use("/__redirect/origin", (_req, res) => {
        origin.then(
          (url) => {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ origin: url }));
          },
          (error: unknown) => {
            res.statusCode = 500;
            res.end(String(error));
          },
        );
      });
      server.middlewares.use("/__redirect", answer(false));
    },
    // Vite runs closeBundle in each environment when its server closes,
    // middleware mode included.
    async closeBundle() {
      await teardown.get(this.environment)?.();
    },
  };
}

// A link the router follows in a frame is a real request: /__referer/to/<id> records the
// search and Referer header it was sent with, and /__referer/hits/<id> lists them, then
// forgets the id.
function refererFixture(): Plugin {
  const seen = new Map<string, { search: string; referer: string | null }[]>();
  return {
    name: "reactive-referer-fixture",
    configureServer(server) {
      server.middlewares.use("/__referer", (req, res) => {
        const url = new URL(req.url ?? "", "http://fixture");
        const [, kind = "", id = ""] = url.pathname.split("/");
        res.setHeader("Cache-Control", "no-store");
        if (!ID.test(id) || (kind !== "to" && kind !== "hits")) {
          res.statusCode = 404;
          res.end();
          return;
        }
        if (kind === "hits") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(seen.get(id) ?? []));
          seen.delete(id);
          return;
        }
        const oldest = seen.keys().next();
        if (seen.size >= MAX_IDS && !oldest.done) {
          seen.delete(oldest.value);
        }
        seen.set(id, [
          ...(seen.get(id) ?? []).slice(0, MAX_SENT - 1),
          { search: url.search, referer: req.headers.referer ?? null },
        ]);
        res.end();
      });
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
        plugins: [refererFixture()],
        test: {
          ...strict,
          name: "router",
          include: ["src/router/**/*.test.ts"],
          setupFiles: ["src/router/test-helpers/history-budget.ts"],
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
