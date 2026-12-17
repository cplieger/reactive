import { codec, defineRoutes, query, queryAll } from "../index.js";
import type { Codec } from "../index.js";

export const shows = ["all", "threads", "direct"] as const;
export const ranges = ["6h", "24h", "72h"] as const;
export const problems = ["refused", "push", "nudges"] as const;
export const sections = ["history", "sign-in"] as const;
export const agentName = /^[a-z0-9][a-z0-9-]{1,47}$/;

/** grelot's eight screens: seven routes and not-found. */
export const grelot = defineRoutes({
  messages: {
    path: "/messages/:conversation?",
    params: { conversation: codec.int({ min: 1 }) },
    query: { show: query(codec.oneOf(shows), "all") },
    invalid: "drop",
  },
  agent: { path: "/agents/:name", params: { name: codec.text({ pattern: agentName }) } },
  statistics: {
    path: "/statistics",
    query: {
      range: query(codec.oneOf(ranges), "24h"),
      problems: query(codec.oneOf(problems)),
    },
  },
  settings: {
    path: "/settings/:section?",
    params: { section: codec.oneOf(sections) },
    invalid: "drop",
  },
  "sign-in": { path: "/sign-in", query: { next: query(codec.localPath()) }, document: true },
  setup: { path: "/setup", document: true },
  recover: { path: "/recover", document: true },
});

export const tabs = ["overview", "releases", "files"] as const;
export const sorts = ["title", "-title", "added", "-added"] as const;
export const needs = ["upgrade", "manual", "maybe", "withheld"] as const;
export const arrs = ["sonarr", "radarr"] as const;
export const kinds = ["pass", "problem", "grab"] as const;
export const statuses = [
  "not_grabbed",
  "sending",
  "unconfirmed",
  "grabbed",
  "downloading",
  "downloaded",
  "import_blocked",
  "download_failed",
  "not_in_queue",
  "never_queued",
  "untracked",
  "imported",
  "failed",
  "ignored",
  "replaced",
  "refused",
  "not_seen",
  "unknown",
] as const;

/** An app's codec for a set spelled as one comma list (`kind=pass,grab`), members in declaration order. */
function commaList<T extends string>(values: readonly T[]): Codec<readonly T[]> {
  const known = new Set<string>(values);
  return {
    parse: (v) => {
      const parts = v.split(",");
      return parts.every((p) => known.has(p)) ? values.filter((m) => parts.includes(m)) : undefined;
    },
    format: (v) => v.join(","),
  };
}

/** seadex-scout's S4 Library, S7 Activity and S8 Releases queries, and an entry page with a `?tab=`. */
export const seadex = defineRoutes({
  library: {
    path: "/library",
    query: {
      q: query(codec.text({ maxBytes: 200 }), ""),
      need: query(commaList(needs)),
      arr: query(commaList(arrs)),
      sort: query(codec.oneOf(sorts), "title"),
      cursor: query(codec.text({ maxBytes: 512 })),
    },
  },
  entry: {
    path: "/library/:id",
    params: { id: codec.int({ min: 1 }) },
    query: { tab: query(codec.oneOf(tabs), "overview"), grab: query(codec.flag()) },
  },
  activity: {
    path: "/activity",
    query: { kind: query(commaList(kinds)), entry: query(codec.int({ min: 1 })) },
  },
  releases: {
    path: "/releases",
    query: {
      q: query(codec.text({ maxBytes: 200 }), ""),
      tracker: query(codec.oneOf(["nyaa", "ab"])),
      library: query(codec.oneOf(["in", "out", "unmonitored"])),
      status: queryAll(codec.oneOf(statuses)),
      arr: query(codec.oneOf(arrs)),
      seadex: query(codec.oneOf(["best", "alt"])),
      cursor: query(codec.text({ maxBytes: 512 })),
    },
  },
});

/** Values codec.localPath takes and refuses, in a browser and outside one alike. */
export const localPaths = {
  taken: ["/", "/messages/3?show=threads", "/a/b#c"],
  refused: [
    "",
    "messages",
    "https://evil.example/",
    "//evil.example/",
    "/\t/evil.example/",
    "/\n/evil.example/",
    "/\\evil.example/",
    "\\\\evil.example/",
    "\\/evil.example/",
    "javascript:alert(1)",
    "//[",
    "%2F%2Fevil.example/",
    "/a\\b",
    "/a\u0000b",
    "/a\u001fb",
    "/a\u007fb",
  ],
} as const;
