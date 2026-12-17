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
    expect(parseRetryAfter("99999999999999999999", { capMs, now: NOW })).toBe(capMs);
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

  // RFC 9110 section 5.6.7's 50-year rule, by the full timestamp: more than 50 years past now
  // reads a century back, and the weekday is checked in the year read.
  it.each([
    ["76 as 2076", "Wednesday, 01-Jan-76 00:00:00 GMT", NOW, Date.UTC(2076, 0, 1) - NOW],
    ["77 as 1977", "Saturday, 01-Jan-77 00:00:00 GMT", NOW, 0],
    [
      "90 as 2090 in 2080",
      "Sunday, 01-Jan-90 00:00:00 GMT",
      Date.UTC(2080, 0, 1),
      Date.UTC(2090, 0, 1) - Date.UTC(2080, 0, 1),
    ],
    [
      "76 as 2076 at exactly 50 years on",
      "Sunday, 13-Dec-76 12:00:00 GMT",
      NOW,
      Date.UTC(2076, 11, 13, 12) - NOW,
    ],
    ["76 as 1976 one second past 50 years on", "Monday, 13-Dec-76 12:00:01 GMT", NOW, 0],
    ["76 as 1976 one minute past 50 years on", "Monday, 13-Dec-76 12:01:00 GMT", NOW, 0],
    ["76 as 1976 one hour past 50 years on", "Monday, 13-Dec-76 13:00:00 GMT", NOW, 0],
    ["76 as 1976 later in the year 50 years on", "Friday, 31-Dec-76 00:00:00 GMT", NOW, 0],
    [
      "74 as 1974 from a 29 February, whose cutoff stays in February",
      "Friday, 01-Mar-74 12:00:00 GMT",
      Date.UTC(2024, 1, 29, 12),
      0,
    ],
    [
      "00 as 2000 for a 29 February that 2100 lacks",
      "Tuesday, 29-Feb-00 12:00:00 GMT",
      Date.UTC(2050, 2, 2, 12),
      0,
    ],
    [
      "00 as 2000 from 2250 for a 29 February that 2300, 2200 and 2100 lack",
      "Tuesday, 29-Feb-00 12:00:00 GMT",
      Date.UTC(2250, 2, 1, 12),
      0,
    ],
    [
      "00 as 2000 from 2350, past a 2400 beyond the cutoff and the three years after it that lack 29 February",
      "Tuesday, 29-Feb-00 12:00:00 GMT",
      Date.UTC(2350, 1, 28, 12),
      0,
    ],
    ["20 as 1920 from a clock just before 1970", "Thursday, 01-Jan-20 00:00:00 GMT", -0.5, 0],
    [
      "00 as 2100 one second before it",
      "Friday, 01-Jan-00 00:00:00 GMT",
      Date.UTC(2099, 11, 31, 23, 59, 59),
      1000,
    ],
  ])("reads the RFC 850 year %s", (_name, value, now, ms) => {
    expect(parseRetryAfter(value, { now })).toBe(ms);
  });

  it("checks an RFC 850 weekday in the year the 50-year rule reads", () => {
    // 13 Dec 2076 is a Sunday, but one second past 50 years on reads 1976, a Monday.
    expect(parseRetryAfter("Sunday, 13-Dec-76 12:00:01 GMT", { now: NOW })).toBeUndefined();
  });

  // 31 Dec 2016 ended with an inserted leap second.
  const BEFORE_LEAP = Date.UTC(2016, 11, 31, 23, 59, 58);
  it.each([
    ["an IMF-fixdate", "Sat, 31 Dec 2016 23:59:60 GMT"],
    ["an RFC 850 date", "Saturday, 31-Dec-16 23:59:60 GMT"],
    ["an asctime date", "Sat Dec 31 23:59:60 2016"],
  ])("reads a leap second in %s as one second past 23:59:59", (_name, value) => {
    expect(parseRetryAfter(value, { now: BEFORE_LEAP })).toBe(2000);
  });

  it.each([
    "Sat, 31 Dec 2016 12:00:60 GMT",
    "Saturday, 31-Dec-16 23:58:60 GMT",
    "Sat Dec 31 22:59:60 2016",
    "Sun, 31 Dec 2016 23:59:60 GMT",
  ])("is undefined for %j, a second 60 off a day's end or a wrong weekday", (value) => {
    expect(parseRetryAfter(value, { now: BEFORE_LEAP })).toBeUndefined();
  });

  it("reads a leap second past the 50-year cutoff a century back", () => {
    // Its 23:59:60 is past a cutoff at 23:59:59, so it reads 1916, when 31 December was a Sunday.
    const now = Date.UTC(1966, 11, 31, 23, 59, 59);
    expect(parseRetryAfter("Saturday, 31-Dec-16 23:59:60 GMT", { now })).toBeUndefined();
  });
});

describe("RETRY_AFTER_CAP_MS", () => {
  it("is 60 seconds", () => {
    expect(RETRY_AFTER_CAP_MS).toBe(60_000);
  });
});
