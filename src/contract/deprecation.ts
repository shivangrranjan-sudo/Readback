export interface DeprecationNotice {
  deprecated: boolean;
  since: string | null;
  sunset: string | null;
  link: string | null;
}

const MAX_LINK = 500;

function parseDate(raw: string): Date | null {
  const v = raw.trim();
  // RFC 9745: @<unix seconds>
  const sf = /^@(-?\d{1,12})$/.exec(v);
  if (sf) {
    const d = new Date(Number(sf[1]) * 1000);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  // Require a 4-digit year so "1" isn't parsed as a date.
  if (!/\d{4}/.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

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

export function daysUntilSunset(notice: DeprecationNotice, now = Date.now()): number | null {
  if (!notice.sunset) return null;
  return Math.floor((new Date(notice.sunset).getTime() - now) / 86_400_000);
}

export function describeDeprecation(notice: DeprecationNotice, now = Date.now()): string {
  const days = daysUntilSunset(notice, now);
  const date = notice.sunset ? new Date(notice.sunset).toISOString().slice(0, 10) : null;
  const when =
    days === null ? "" : days < 0 ? `its sunset date ${date} has passed` : days === 0 ? `it stops working today (${date})` : `it stops working on ${date} (in ${days} day${days === 1 ? "" : "s"})`;
  const head = notice.deprecated ? "Deprecated" : "Scheduled for removal";
  return `${head}${when ? `; ${when}` : ""}.`;
}

// Compare dates by day: some APIs send "now + 30 days" on every request.
export const deprecationFingerprint = (n: DeprecationNotice) =>
  JSON.stringify([n.deprecated, n.since?.slice(0, 10) ?? null, n.sunset?.slice(0, 10) ?? null, n.link]);
