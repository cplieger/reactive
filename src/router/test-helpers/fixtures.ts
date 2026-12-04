import { codec, defineRoutes, query } from "../index.js";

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
export const sorts = ["name", "added", "size"] as const;

/** A table shaped like seadex-scout's S4 and S8 screens, each with a `?tab=` and filters. */
export const seadex = defineRoutes({
  library: {
    path: "/library",
    query: {
      q: query(codec.text({ max: 200 }), ""),
      sort: query(codec.oneOf(sorts), "name"),
      page: query(codec.int({ min: 1, max: 10_000 }), 1),
      missing: query(codec.flag()),
    },
  },
  entry: {
    path: "/library/:id",
    params: { id: codec.int({ min: 1 }) },
    query: { tab: query(codec.oneOf(tabs), "overview"), grab: query(codec.flag()) },
  },
  releases: { path: "/releases", query: { tab: query(codec.oneOf(tabs), "releases") } },
});
