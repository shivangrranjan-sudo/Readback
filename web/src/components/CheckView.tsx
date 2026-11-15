import type { CheckDetail, SchemaChange, SchemaNode } from "../api.ts";
import { fmtTime, humanize, StatusBadge } from "../lib.tsx";
import { DiagnosisPanel, PhaseBar } from "./Diagnosis.tsx";

export function SchemaTree({ node, name = "$", required = true, depth = 0 }: { node: SchemaNode; name?: string; required?: boolean; depth?: number }) {
  const pad = { paddingLeft: depth * 16 };
  return (
    <div>
      <div style={pad}>
        <span className={required ? "" : "opt"}>{name}{required ? "" : "?"}</span>
        <span className="type">: {node.types.join(" | ") || "unknown"}</span>
      </div>
      {node.properties &&
        Object.entries(node.properties).map(([k, child]) => (
          <SchemaTree key={k} node={child} name={k} required={node.required?.includes(k) ?? false} depth={depth + 1} />
        ))}
      {node.items && <SchemaTree node={node.items} name="[*]" depth={depth + 1} />}
    </div>
  );
}

export function ChangeList({ changes }: { changes: SchemaChange[] }) {
  return (
    <div>
      {changes.map((c, i) => (
        <div key={i} className={`issue ${c.severity === "breaking" ? "bad" : "info"}`}>
          <span className="mark">{c.severity === "breaking" ? "✗" : "+"}</span>
          <span>
            <span className="pill">{humanize(c.kind)}</span> <code>{c.message}</code>
            {c.outsideConsumerContract && <> <span className="pill">outside consumed fields</span></>}
          </span>
        </div>
      ))}
    </div>
  );
}

export function CheckView({ check }: { check: CheckDetail }) {
  return (
    <div className="stack">
      <div className="row">
        <StatusBadge status={check.status} />
        {check.failureKind && <span className="pill">{humanize(check.failureKind)}</span>}
        <span className="muted small">{check.id > 0 ? `check #${check.id} · ${check.trigger}` : "test run (not saved)"} · {fmtTime(check.startedAt)}</span>
      </div>
      {check.errorMessage && <div className="error-box">{check.errorMessage}</div>}
      <DiagnosisPanel check={check} />

      <dl className="kv">
        <dt>HTTP status</dt><dd>{check.httpStatus ?? "—"}</dd>
        <dt>Latency</dt><dd>{check.latencyMs ?? "—"} ms {check.ttfbMs !== null && <span className="muted">(TTFB {check.ttfbMs} ms)</span>}</dd>
        <dt>Content type</dt><dd>{check.contentType ?? "—"}</dd>
        <dt>Response size</dt><dd>{check.responseBytes ?? "—"} bytes</dd>
        <dt>Attempts</dt><dd>{check.attempts}</dd>
        {check.inMaintenance && <><dt>Maintenance</dt><dd>ran during a maintenance window: not used for incidents</dd></>}
        {check.latency && <><dt>Latency verdict</dt><dd>{check.latency.reason}</dd></>}
      </dl>

      {check.timings && (
        <div>
          <h3>Where the time went</h3>
          <PhaseBar timings={check.timings} slowest={check.diagnosis?.slowestPhase} />
        </div>
      )}

      {check.contractIssues.length > 0 && (
        <div>
          <h3>Contract</h3>
          {check.contractIssues.map((i, n) =>
            i.severity === "info" ? (
              <div key={n} className="issue infoissue">
                <span className="mark">i</span>
                <span><code>{i.message}</code> <span className="pill">outside consumed fields</span></span>
              </div>
            ) : (
              <div key={n} className="issue bad"><span className="mark">✗</span><code>{i.message}</code></div>
            ),
          )}
        </div>
      )}

      {check.assertionResults.length > 0 && (
        <div>
          <h3>Assertions</h3>
          {check.assertionResults.map((a) => (
            <div key={a.index} className={`issue ${a.passed ? "ok" : "bad"}`}>
              <span className="mark">{a.passed ? "✓" : "✗"}</span>
              <span>
                <code>{a.description}</code>
                {!a.passed && <div className="small muted">{a.message}</div>}
              </span>
            </div>
          ))}
        </div>
      )}

      {check.schemaChanges.length > 0 && (
        <div>
          <h3>Schema changes vs baseline</h3>
          <ChangeList changes={check.schemaChanges} />
        </div>
      )}

      {check.observedSchema && (
        <details>
          <summary className="small muted" style={{ cursor: "pointer" }}>Observed response structure (values are never stored)</summary>
          <div className="schema-tree" style={{ marginTop: 8 }}><SchemaTree node={check.observedSchema} /></div>
        </details>
      )}
    </div>
  );
}
