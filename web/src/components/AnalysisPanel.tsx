import { useState } from "react";
import { api, ApiError, type IncidentAnalysisRecord } from "../api.ts";
import { fmtTime, useData } from "../lib.tsx";

/**
 * AI-assisted incident analysis. Advisory only: facts are shown with the
 * check ids they cite (clickable), hypotheses are visually separate and
 * labelled with confidence, and anything the grounding validator removed is
 * listed openly.
 */
export function AnalysisPanel({ incidentId, onSelectCheck }: { incidentId: number; onSelectCheck: (id: number) => void }) {
  const [data, , reload] = useData(
    () =>
      api<{ analysis: IncidentAnalysisRecord }>("GET", `/api/incidents/${incidentId}/analysis`).catch((e) => {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }),
    [incidentId],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);

  const run = async (force: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await api("POST", `/api/incidents/${incidentId}/analysis${force ? "?force=true" : ""}`);
      reload();
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      setError({ code: status === 503 ? "disabled" : "failed", message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const rec = data?.analysis;
  const a = rec?.analysis;
  const Cite = ({ ids }: { ids: number[] }) => (
    <span className="fact-cite muted">
      {" "}[{ids.map((id, i) => (
        <span key={id}>{i > 0 && ", "}<button className="link fact-cite" onClick={() => onSelectCheck(id)}>#{id}</button></span>
      ))}]
    </span>
  );

  return (
    <div className="card">
      <div className="row">
        <h2 style={{ margin: 0 }}>AI analysis</h2>
        <span className="pill">advisory</span>
        <div className="spacer" />
        {rec ? (
          <button onClick={() => run(true)} disabled={busy}>{busy ? "Analysing…" : "Re-run"}</button>
        ) : (
          <button className="primary" onClick={() => run(false)} disabled={busy}>{busy ? "Analysing…" : "Analyse incident"}</button>
        )}
      </div>

      {error?.code === "disabled" && (
        <p className="hint" style={{ marginBottom: 0 }}>
          AI analysis is turned off on this server. Set <code>AI_ANALYSIS_ENABLED=true</code> and an <code>ANTHROPIC_API_KEY</code> in
          <code> .env</code>, then restart. Only structural evidence is sent (failure kinds, status codes, JSON paths, check ids), never
          response data or credentials.
        </p>
      )}
      {error?.code === "failed" && <div className="error-box" style={{ marginTop: 10 }}>{error.message}</div>}
      {!rec && !error && (
        <p className="hint" style={{ marginBottom: 0 }}>
          Summarises the evidence with every fact citing the checks that show it. Unsupported claims are removed automatically.
        </p>
      )}

      {a && rec && (
        <div className="stack" style={{ marginTop: 10, gap: 10 }}>
          <p style={{ margin: 0 }}>{a.summary}</p>

          {a.insufficientEvidence && (
            <div className="banner" style={{ margin: 0 }}>
              <strong className="small">Insufficient evidence to determine the cause.</strong>
              {a.insufficientEvidenceReason && <span className="small muted">{a.insufficientEvidenceReason}</span>}
            </div>
          )}

          {a.observedFacts.length > 0 && (
            <div>
              <h3>Observed facts</h3>
              {a.observedFacts.map((f, i) => (
                <div key={i} className="issue ok"><span className="mark">•</span><span>{f.statement}<Cite ids={f.checkIds} /></span></div>
              ))}
            </div>
          )}

          {a.hypotheses.length > 0 && (
            <div>
              <h3>Hypotheses (not established facts)</h3>
              {a.hypotheses.map((h, i) => (
                <div key={i} className="issue info">
                  <span className="mark">?</span>
                  <span>
                    <span className={`sev ${h.confidence === "high" ? "warning" : "info"}`}>{h.confidence} confidence</span> {h.statement}
                    {h.supportingCheckIds.length > 0 && <Cite ids={h.supportingCheckIds} />}
                  </span>
                </div>
              ))}
            </div>
          )}

          {a.suggestedNextSteps.length > 0 && (
            <div>
              <h3>Suggested next steps</h3>
              <ol style={{ margin: 0, paddingLeft: 20 }}>{a.suggestedNextSteps.map((s, i) => <li key={i}>{s}</li>)}</ol>
            </div>
          )}

          {!rec.grounding.grounded && (
            <details>
              <summary className="small" style={{ cursor: "pointer" }}>
                ⚠ {rec.grounding.violations.length} unsupported claim(s) were removed by the grounding check
              </summary>
              {rec.grounding.violations.map((v, i) => (
                <div key={i} className="small muted" style={{ marginTop: 4 }}><code>{v.item}</code>: {v.problem}</div>
              ))}
            </details>
          )}
          <div className="small muted">
            {rec.model} · {fmtTime(rec.createdAt)}
            {rec.inputTokens !== null && <> · {rec.inputTokens.toLocaleString()} in / {rec.outputTokens?.toLocaleString()} out tokens</>}
          </div>
        </div>
      )}
    </div>
  );
}
