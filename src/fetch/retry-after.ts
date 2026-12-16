/** The bound a retry loop passes as `capMs`, as go's `httpclient.RetryAfterCap`: 60 seconds. */
export const RETRY_AFTER_CAP_MS = 60_000;

/**
 * The wait in milliseconds a `Retry-After` value states: its delay-seconds, at most
 * `Number.MAX_SAFE_INTEGER` milliseconds, or the time from `now` (`Date.now()` by default) to its
 * HTTP-date in any of RFC 9110 section 5.6.7's three forms, a past date being 0. `capMs` lowers
 * either; `undefined` for `null` or any other string. The caller passes `capMs` at least 0 and a
 * finite `now`.
 */
export function parseRetryAfter(
  value: string | null,
  options: { readonly capMs?: number; readonly now?: number } = {},
): number | undefined {
  const { capMs = Infinity, now = Date.now() } = options;
  const v = value ?? "";
  if (/^\d+$/.test(v)) {
    return Math.min(Number(v) * 1000, Number.MAX_SAFE_INTEGER, capMs);
  }
  const at = instant(imfFixdate(v, now));
  return at === undefined ? undefined : Math.min(Math.max(0, at - now), capMs);
}

const IMF_FIXDATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const LEAP_SECOND = " 23:59:60 GMT";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The epoch milliseconds of an IMF-fixdate naming a real date on its weekday, else `undefined`.
 * RFC 9110's second runs to 60 for a leap second, which Date cannot hold, so 23:59:60 is checked
 * as 23:59:59 and read one second later.
 */
function instant(imf: string): number | undefined {
  const leap = imf.endsWith(LEAP_SECOND);
  const checked = leap ? `${imf.slice(0, -LEAP_SECOND.length)} 23:59:59 GMT` : imf;
  const at = IMF_FIXDATE.test(checked) ? Date.parse(checked) : NaN;
  // Date.parse rolls an impossible date over and ignores the weekday; ECMA-262's toUTCString
  // writes IMF-fixdate, so only a real date on its weekday writes back unchanged.
  return !Number.isNaN(at) && new Date(at).toUTCString() === checked
    ? at + (leap ? 1000 : 0)
    : undefined;
}
const RFC850_DATE =
  /^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/;
const ASCTIME_DATE = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) (\d{2}| \d) (\d{2}:\d{2}:\d{2}) (\d{4})$/;

/** Whether calendar fields `a`, largest first, come after `b`. */
function later(a: readonly number[], b: readonly number[]): boolean {
  const i = a.findIndex((v, k) => v !== b[k]);
  return i !== -1 && (a[i] ?? 0) > (b[i] ?? 0);
}

/** For an RFC 850 or asctime date, the IMF-fixdate text `instant` checks, which may name no real date; else `v`. */
function imfFixdate(v: string, now: number): string {
  const rfc850 = RFC850_DATE.exec(v);
  if (rfc850 !== null) {
    const [, day = "", date = "", mon = "", yy = "", time = ""] = rfc850;
    // RFC 9110 section 5.6.7's 50-year rule: a timestamp more than 50 years past now is read in
    // the latest earlier year with the same two digits that has its date, compared on calendar
    // fields so a 29 February stays itself.
    const clock = new Date(Math.floor(now));
    const limit = [
      clock.getUTCFullYear() + 50,
      clock.getUTCMonth(),
      clock.getUTCDate(),
      clock.getUTCHours(),
      clock.getUTCMinutes(),
      clock.getUTCSeconds(),
    ];
    const month = MONTHS.indexOf(mon);
    const dd = Number(date);
    const [h = 0, m = 0, s = 0] = time.split(":").map(Number);
    const fits = (y: number): boolean => {
      const d = new Date(Date.UTC(y, month, dd));
      return (
        d.getUTCMonth() === month && d.getUTCDate() === dd && !later([y, month, dd, h, m, s], limit)
      );
    };
    const top = clock.getUTCFullYear() - (clock.getUTCFullYear() % 100) + Number(yy) + 100;
    // Up to three century years in a row lack a 29 February (2100, 2200, 2300), so five candidates
    // always reach a year that has it.
    const year = [0, 100, 200, 300, 400].map((back) => top - back).find(fits);
    return year === undefined
      ? v
      : `${day.slice(0, 3)}, ${date} ${mon} ${String(year)} ${time} GMT`;
  }
  const asctime = ASCTIME_DATE.exec(v);
  if (asctime !== null) {
    const [, day = "", mon = "", date = "", time = "", year = ""] = asctime;
    return `${day}, ${date.trim().padStart(2, "0")} ${mon} ${year} ${time} GMT`;
  }
  return v;
}
