/** A route table with typed path parameters and query codecs, each route with one canonical address, and the router that follows the address. @module */

export { codec } from "./codec.js";
export type { Codec } from "./codec.js";
export { defineRoutes, query, queryAll } from "./routes.js";
export type {
  NotFound,
  Parsed,
  QueryAllField,
  QueryField,
  RouteDef,
  RouteDefs,
  RouteOf,
  Routes,
} from "./routes.js";
export { startRouter } from "./router.js";
export type { Cause, Loaded, Located, Router, RouterOptions } from "./router.js";
