/**
 * Deprecation and sunset announcements in API responses.
 *
 * Many APIs announce that an endpoint is going away in response headers that
 * almost nobody reads:
 *
 *   Deprecation: @1735689600            (RFC 9745: a date as "@" + Unix seconds;
 *   Deprecation: true                    older drafts used "true" or an HTTP date)
 *   Sunset: Wed, 01 Jan 2027 00:00:00 GMT   (RFC 8594: when it stops working)
 *   Link: <https://dev.example.com/v2-migration>; rel="deprecation"   (or rel="sunset")
 *
 * Readback reads them on every check, so "this endpoint switches off in 43
 * days" shows up on the dashboard and in `lock verify` long before it breaks.
 * Pure functions; no I/O.
 */

export interface DeprecationNotice {
  /** The Deprecation header was present (an endpoint can announce only a sunset). */
  deprecated: boolean;
  /** When it was (or will be) deprecated, if the header gave a date. ISO string. */
  since: string | null;
  /** When it stops working, from the Sunset header. ISO string. */
  sunset: string | null;
  /** Where the provider explains it, from a Link header (http/https only). */
  link: string | null;
}

const MAX_LINK = 500;

function parseDate(raw: string): Date | null {
  const v = raw.trim();
  // RFC 9745 structured-field date: @<unix seconds>
  const sf = /^@(-?\d{1,12})$/.exec(v);
  if (sf) {
    const d = new Date(Number(sf[1]) * 1000);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  // HTTP-date (IMF-fixdate and friends). Require a 4-digit year so "1" isn't a date.
  if (!/\d{4}/.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The URL of the first Link with rel="deprecation" or rel="sunset". */
function linkFrom(header: string | undefined): string | null {
  if (!header) return null;
  for (const m of header.matchAll(/<([^>]{1,2000})>\s*((?:;\s*[^,;]+)*)/g)) {
    const params = m[2] ?? "";
    if (!/;\s*rel\s*=\s*"?[^";,]*\b(deprecation|sunset)\b/i.test(params)) continue;
    try {
      const u = new URL(m[1]!);
      if ((u.protocol === "https:" || u.protocol === "http:") && u.href.length <= MAX_LINK) return u.href;
    } catch {
      // not a URL; ignore
    }
  }
  return null;
}

/** From lowercase response headers; null when nothing is announced. */
export function parseDeprecation(headers: Record<string, string>): DeprecationNotice | null {
  const dep = headers["deprecation"];
  const sun = headers["sunset"];
  const deprecated = dep !== undefined && dep.trim().toLowerCase() !== "false" && dep.trim() !== "";
  const sunsetDate = sun ? parseDate(sun) : null;
  if (!deprecated && !sunsetDate) return null;
  const sinceDate = deprecated && dep!.trim().toLowerCase() !== "true" ? parseDate(dep!) : null;
  return {
    deprecated,
    since: sinceDate?.toISOString() ?? null,
    sunset: sunsetDate?.toISOString() ?? null,
    link: linkFrom(headers["link"]),
  };
}

/** Whole days from `now` until the sunset (negative once it has passed); null without a sunset date. */
export function daysUntilSunset(notice: DeprecationNotice, now = Date.now()): number | null {
  if (!notice.sunset) return null;
  return Math.floor((new Date(notice.sunset).getTime() - now) / 86_400_000);
}

/** One sentence for people: "Deprecated; stops working on 1 Jan 2027 (in 48 days)." */
export function describeDeprecation(notice: DeprecationNotice, now = Date.now()): string {
  const days = daysUntilSunset(notice, now);
  const date = notice.sunset ? new Date(notice.sunset).toISOString().slice(0, 10) : null;
  const when =
    days === null ? "" : days < 0 ? `its sunset date ${date} has passed` : days === 0 ? `it stops working today (${date})` : `it stops working on ${date} (in ${days} day${days === 1 ? "" : "s"})`;
  const head = notice.deprecated ? "Deprecated" : "Scheduled for removal";
  return `${head}${when ? `; ${when}` : ""}.`;
}

/**
 * A stable identity for "the same announcement", to record it once. Dates
 * count by day: some APIs compute "now + 30 days" on every request, and that
 * is still one announcement.
 */
export const deprecationFingerprint = (n: DeprecationNotice) =>
  JSON.stringify([n.deprecated, n.since?.slice(0, 10) ?? null, n.sunset?.slice(0, 10) ?? null, n.link]);
