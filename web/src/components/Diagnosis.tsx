/**
 * "Is it me or them?" in the check view: where the time went (one bar split
 * into the request's phases) and, for bad checks, the likely cause.
 *
 * The bar separates the two halves of the question: the grey segments are
 * the network (finding and reaching the server), the blue ones are the server
 * itself thinking and the download. Neighbouring segments always differ
 * clearly in lightness (colours are tokens in styles.css, validated for
 * colour-blind readers), and pointing at a segment or a legend row
 * highlights that step, so nobody has to match colours by eye. A slow check with a long blue segment is their server; a
 * long grey one is the path between you and them.
 */
import { useState } from "react";
import type { CheckDetail, Evidence, PhaseTimings, RequestPhase, Verdict } from "../api.ts";

const PHASES: { phase: RequestPhase; field: keyof PhaseTimings; label: string }[] = [
  { phase: "dns", field: "dnsMs", label: "Address lookup" },
  { phase: "connect", field: "connectMs", label: "Connecting" },
  { phase: "tls", field: "tlsMs", label: "Secure handshake" },
  { phase: "wait", field: "waitMs", label: "Their server" },
  { phase: "download", field: "downloadMs", label: "Download" },
];

const FAILED_WORDS: Record<RequestPhase, string> = {
  dns: "looking up the address",
  connect: "connecting",
  tls: "the secure handshake",
  wait: "waiting for their server",
  download: "downloading the response",
};

export const VERDICT_LABEL: Record<Verdict, string> = {
  local: "Your side",
  remote: "Their side",
  config: "Readback's settings",
  unclear: "Unclear",
};

const EVIDENCE_LABEL: Record<Evidence, string> = { strong: "Strong evidence", moderate: "Moderate evidence", weak: "Weak evidence" };

/** "Your side", or "Probably your side" when the evidence is only moderate. */
export function verdictWords(verdict: Verdict, evidence: Evidence | null | undefined): string {
  if (evidence === "moderate" && (verdict === "local" || verdict === "remote")) return `Probably ${VERDICT_LABEL[verdict].toLowerCase()}`;
  return VERDICT_LABEL[verdict];
}

/**
 * Small tag for tables. "Your side" is the one that changes what you do next,
 * so it stands out. It stays short; hovering says it's a likely cause and how
 * strong the evidence is.
 */
export function VerdictTag({ verdict, evidence }: { verdict: Verdict | null | undefined; evidence?: Evidence | null }) {
  if (!verdict) return null;
  const title = `Likely cause: ${verdictWords(verdict, evidence).toLowerCase()}${evidence ? ` (${EVIDENCE_LABEL[evidence].toLowerCase()})` : ""}`;
  return (
    <span className={`pill ${verdict === "local" ? "pill-accent" : ""}${evidence === "moderate" ? " pill-tentative" : ""}`} title={title}>
      {VERDICT_LABEL[verdict]}
    </span>
  );
}

export function PhaseBar({ timings, slowest }: { timings: PhaseTimings; slowest?: { phase: RequestPhase; typicalMs: number } | null }) {
  const parts = PHASES.map((p) => ({ ...p, ms: timings[p.field] as number | null })).filter((p) => p.ms !== null);
  const failed = timings.failedDuring;
  const total = parts.reduce((n, p) => n + (p.ms ?? 0), 0);
  // A failure gets a visible stub even after 0 ms, so "where it stopped" always shows.
  const failStub = failed ? Math.max(total * 0.08, 1) : 0;
  const scale = total + failStub || 1;
  // The step being pointed at (in the bar or the legend); the others fade.
  const [active, setActive] = useState<RequestPhase | "failed" | null>(null);
  const point = (key: RequestPhase | "failed") => ({ onPointerEnter: () => setActive(key), onPointerLeave: () => setActive(null) });
  const pct = (ms: number | null) => (total > 0 && ms !== null ? ` (${Math.round((100 * ms) / total)}%)` : "");
  return (
    <div className="phase-bar-wrap">
      <div
        className={`phase-bar ${active ? "focused" : ""}`}
        role="img"
        aria-label={parts.map((p) => `${p.label} ${p.ms} ms`).join(", ") + (failed ? `, failed while ${FAILED_WORDS[failed]}` : "")}
      >
        {parts.map((p) => (
          <span
            key={p.phase}
            className={`seg ${p.phase} ${active === p.phase ? "active" : ""}`}
            style={{ flexGrow: Math.max(p.ms ?? 0, scale * 0.012) }}
            title={`${p.label}: ${p.ms} ms${pct(p.ms)}`}
            {...point(p.phase)}
          />
        ))}
        {failed && <span className={`seg failed ${active === "failed" ? "active" : ""}`} style={{ flexGrow: failStub }} title={`Stopped while ${FAILED_WORDS[failed]}`} {...point("failed")} />}
      </div>
      <dl className="phase-legend">
        {parts.map((p) => (
          <div key={p.phase} className={`${slowest?.phase === p.phase ? "grew" : ""} ${active === p.phase ? "active" : ""}`} {...point(p.phase)}>
            <dt><i className={`swatch ${p.phase}`} aria-hidden="true" />{p.label}</dt>
            <dd>
              {p.ms} ms
              {slowest?.phase === p.phase && <span className="muted"> (usually {slowest.typicalMs} ms)</span>}
            </dd>
          </div>
        ))}
        {failed && (
          <div className={`failed-at ${active === "failed" ? "active" : ""}`} {...point("failed")}>
            <dt><i className="swatch failed" aria-hidden="true" />Stopped</dt>
            <dd>while {FAILED_WORDS[failed]}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

/**
 * The summary starts with "Their side: " / "Your side: " so it reads on its
 * own in an alert; here the heading already says that.
 */
const withoutSide = (summary: string) => {
  const rest = summary.replace(/^(Probably )?(their|your) side(: |, )/i, "");
  return rest === summary ? summary : rest.charAt(0).toUpperCase() + rest.slice(1);
};

/** "Likely cause" for a bad check, plus whether it was a one-off. */
export function DiagnosisPanel({ check }: { check: CheckDetail }) {
  const d = check.diagnosis;
  const bad = check.status !== "passed";
  const oneOff = bad && check.previousStatus === "passed" && check.nextStatus === "passed";
  if (!d && !oneOff) return null;
  return (
    <section className={`diagnosis verdict-${d?.verdict ?? "unclear"}`} aria-label="Likely cause">
      {d && (
        <>
          <div className="diagnosis-head">
            <span className="diagnosis-label">Likely cause</span>
            <strong>{verdictWords(d.verdict, d.evidence)}</strong>
            {d.evidence && d.verdict !== "unclear" && (
              <span className={`diagnosis-evidence ${d.evidence}`} title="A likely cause is worked out from evidence, not measured directly. Strong: several signals agree, or it was measured directly. Moderate: one good signal.">
                {EVIDENCE_LABEL[d.evidence]}
              </span>
            )}
          </div>
          <p className="diagnosis-summary">{withoutSide(d.summary)}</p>
          {d.reasons.length > 0 && (
            <ul className="diagnosis-reasons">
              {d.reasons.map((r, i) => <li key={i}>{r}</li>)}
            </ul>
          )}
        </>
      )}
      {oneOff && <p className="diagnosis-oneoff">One-off: the checks just before and after this one passed.</p>}
    </section>
  );
}
