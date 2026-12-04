/** A route table with typed path parameters and query codecs, each route with one canonical address. @module */

export { codec } from "./codec.js";
export type { Codec } from "./codec.js";
export { defineRoutes, query } from "./routes.js";
export type {
  NotFound,
  Parsed,
  QueryField,
  RouteDef,
  RouteDefs,
  RouteOf,
  Routes,
} from "./routes.js";
