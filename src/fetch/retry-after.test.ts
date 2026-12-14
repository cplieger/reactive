import { afterEach, describe, expect, it, vi } from "vitest";

import { parseRetryAfter, RETRY_AFTER_CAP_MS } from "./index.js";

// 2026-12-13T12:00:00Z, a Sunday.
const NOW = Date.UTC(2026, 11, 13, 12);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseRetryAfter", () => {
  it.each([
    ["null", null],
    ["an empty string", ""],
  ])("is undefined for %s", (_name, value) => {
    expect(parseRetryAfter(value, { now: NOW })).toBeUndefined();
  });

  it.each([
    ["3", 3000],
    ["0", 0],
    ["120", 120_000],
    ["99999999999999999999", Number.MAX_SAFE_INTEGER],
  ])("reads the delay-seconds %s", (value, ms) => {
    expect(parseRetryAfter(value, { now: NOW })).toBe(ms);
  });

  it.each([
    ["an IMF-fixdate", "Sun, 13 Dec 2026 12:01:00 GMT"],
    ["an RFC 850 date", "Sunday, 13-Dec-26 12:01:00 GMT"],
    ["an asctime date", "Sun Dec 13 12:01:00 2026"],
  ])("reads a future %s as the time left", (_name, value) => {
    expect(parseRetryAfter(value, { now: NOW })).toBe(60_000);
  });

  it.each([
    ["an IMF-fixdate", "Sun, 06 Nov 1994 08:49:37 GMT"],
    ["an RFC 850 date", "Sunday, 06-Nov-94 08:49:37 GMT"],
    ["an asctime date", "Sun Nov  6 08:49:37 1994"],
    ["the present", "Sun, 13 Dec 2026 12:00:00 GMT"],
  ])("reads a past %s as 0", (_name, value) => {
    expect(parseRetryAfter(value, { now: NOW })).toBe(0);
  });

  it.each([
    "soon",
    "-1",
    "1.5",
    "3, 5",
    " 3",
    "2026-12-13",
    "2026-12-13T12:01:00Z",
    "Mon, 13 Dec 2026 12:01:00 GMT",
    "Sun, 13 Dec 2026 12:01:00 +0100",
    "Sunday, 31-Feb-26 12:01:00 GMT",
    "Sun, 13-Dec-26 12:01:00 GMT",
    "Sun Dec 13 12:01:00 2026 GMT",
    "Sun Dec 13 25:01:00 2026",
    "Sat, 01 Jan 10000 00:00:00 GMT",
  ])("is undefined for %j, which is neither form", (value) => {
    expect(parseRetryAfter(value, { now: NOW })).toBeUndefined();
  });

  it("caps both forms at capMs", () => {
    const capMs = 30_000;
    expect(parseRetryAfter("120", { capMs, now: NOW })).toBe(capMs);
    expect(parseRetryAfter("Sun, 13 Dec 2026 12:01:00 GMT", { capMs, now: NOW })).toBe(capMs);
    expect(parseRetryAfter("10", { capMs, now: NOW })).toBe(10_000);
  });

  it("does not cap without capMs", () => {
    expect(parseRetryAfter("Sun, 13 Dec 2026 12:28:00 GMT", { now: NOW })).toBe(28 * 60_000);
    expect(parseRetryAfter("3600")).toBe(3_600_000);
  });

  it("reads a past date as 0 under a cap", () => {
    expect(parseRetryAfter("Sun, 06 Nov 1994 08:49:37 GMT", { capMs: 5000, now: NOW })).toBe(0);
  });

  it("measures from Date.now without now", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    expect(parseRetryAfter("Sun, 13 Dec 2026 12:01:00 GMT")).toBe(60_000);
    expect(parseRetryAfter("Sunday, 13-Dec-26 12:01:00 GMT")).toBe(60_000);
  });

  // RFC 9110 section 5.6.7's 50-year rule, applied by year number: over 50 past now's year reads a century back.
  it.each([
    ["76 as 2076", "Wednesday, 01-Jan-76 00:00:00 GMT", NOW, Date.UTC(2076, 0, 1) - NOW],
    ["77 as 1977", "Saturday, 01-Jan-77 00:00:00 GMT", NOW, 0],
    [
      "90 as 2090 in 2080",
      "Sunday, 01-Jan-90 00:00:00 GMT",
      Date.UTC(2080, 0, 1),
      Date.UTC(2090, 0, 1) - Date.UTC(2080, 0, 1),
    ],
  ])("reads the RFC 850 year %s, from now's year", (_name, value, now, ms) => {
    expect(parseRetryAfter(value, { now })).toBe(ms);
  });
});

describe("RETRY_AFTER_CAP_MS", () => {
  it("is 60 seconds", () => {
    expect(RETRY_AFTER_CAP_MS).toBe(60_000);
  });
});
