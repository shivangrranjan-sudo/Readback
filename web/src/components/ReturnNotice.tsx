import { useEffect, useState } from "react";
import { EyeOff, X } from "lucide-react";
import { api, type CoverageReport, type ObservationGap } from "../api.ts";
import { spanText, timeRange } from "../lib.tsx";

const SEEN_KEY = "readback.seenGapId";
const FIRST_VISIT_WINDOW_MS = 24 * 3_600_000;

function readSeen(): number | null {
  try {
    const v = localStorage.getItem(SEEN_KEY);
    return v === null ? null : Number(v);
  } catch {
    return null;
  }
}

function writeSeen(id: number): void {
  try {
    localStorage.setItem(SEEN_KEY, String(id));
  } catch {
    /* remembered for this visit only */
  }
}

type FinishedGap = ObservationGap & { id: number; endedAt: string };

export function ReturnNotice() {
  const [gaps, setGaps] = useState<FinishedGap[] | null>(null);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api<CoverageReport>("GET", "/api/coverage?hours=168")
      .then((r) => {
        if (cancelled || !r.observer) return;
        const seen = readSeen();
        const fresh = r.gaps.filter(
          (g): g is FinishedGap =>
            g.id !== null && g.endedAt !== null &&
            (seen !== null ? g.id > seen : Date.now() - new Date(g.endedAt).getTime() < FIRST_VISIT_WINDOW_MS),
        );
        if (fresh.length > 0) setGaps(fresh);
      })
      .catch(() => {
        /* not important enough to show an error for */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!gaps) return null;
  const latest = gaps[gaps.length - 1]!;
  const total = gaps.reduce((n, g) => n + g.durationSeconds, 0);
  const missed = gaps.reduce((n, g) => n + (g.missedChecks ?? 0), 0);

  const close = () => {
    writeSeen(Math.max(...gaps.map((g) => g.id)));
    setLeaving(true);
    setTimeout(() => setGaps(null), 180);
  };

  return (
    <aside className={`return-notice${leaving ? " leaving" : ""}`} role="status" aria-labelledby="return-notice-title">
      <div className="return-notice-head">
        <EyeOff aria-hidden="true" />
        <h2 id="return-notice-title">Readback wasn't watching</h2>
        <button className="icon-button" onClick={close} aria-label="Dismiss">
          <X aria-hidden="true" />
        </button>
      </div>
      <p>
        {gaps.length === 1 ? (
          <>{timeRange(new Date(latest.startedAt).getTime(), new Date(latest.endedAt).getTime())}, for {spanText(total)}.</>
        ) : (
          <>{gaps.length} times since you last looked, {spanText(total)} in all. The latest: {timeRange(new Date(latest.startedAt).getTime(), new Date(latest.endedAt).getTime())}.</>
        )}{" "}
        {missed > 0 ? `About ${missed.toLocaleString()} scheduled check${missed === 1 ? "" : "s"} didn't run, so anything that happened then wasn't seen.` : "Nothing that happened then was seen."}
      </p>
      <div className="return-notice-actions">
        <a href="#/system" onClick={close}>See all gaps</a>
      </div>
    </aside>
  );
}
