import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideIncidentTransition, type StreakState } from "../src/incidents/transitions.ts";
import { createLogger, redact, redactString } from "../src/lib/logger.ts";
import { computeBaseline, evaluateLatency } from "../src/monitoring/latency.ts";
import { retryDelaySeconds, signPayload } from "../src/notifications/dispatcher.ts";
import { backoffDelay } from "../src/monitoring/checkRunner.ts";
import { decryptSecret, encryptSecret, envelopeKeyId, generateKey, parseKeyRing } from "../src/security/secrets.ts";

describe("latency baselines", () => {
  const history = Array.from({ length: 40 }, (_, i) => 100 + (i % 10));

  it("computes robust statistics", () => {
    const b = computeBaseline(history)!;
    assert.equal(b.sampleCount, 40);
    assert.equal(b.median, 104.5);
    assert.ok(b.mad > 0 && b.mad < 5);
  });

  it("does not judge without enough history", () => {
    const v = evaluateLatency(5000, computeBaseline(history.slice(0, 5)));
    assert.equal(v.anomalous, false);
    assert.match(v.reason, /insufficient history \(5\/20/);
  });

  it("flags a large spike and ignores normal jitter", () => {
    const b = computeBaseline(history);
    assert.equal(evaluateLatency(112, b).anomalous, false);
    assert.equal(evaluateLatency(180, b).anomalous, false, "below absolute floor (median + 100ms)");
    const spike = evaluateLatency(1500, b);
    assert.equal(spike.anomalous, true);
    assert.ok(spike.robustZ! > 3.5);
  });

  it("is not fooled by a single huge outlier in history", () => {
    const b = computeBaseline([...history, 60_000]);
    assert.ok(b!.median < 110, "median unaffected by outlier");
    assert.equal(evaluateLatency(1500, b).anomalous, true);
  });

  it("handles a perfectly flat history", () => {
    const b = computeBaseline(Array(30).fill(50));
    assert.equal(evaluateLatency(60, b).anomalous, false);
    assert.equal(evaluateLatency(400, b).anomalous, true);
  });
});

describe("incident transitions", () => {
  const healthy: StreakState = { consecutiveFailures: 0, consecutiveSuccesses: 5, failureThreshold: 2, recoveryThreshold: 2, openIncident: null };
  const fail = { status: "failed" as const, failureKind: "http_error" as const };
  const pass = { status: "passed" as const, failureKind: null };

  it("opens only after the failure threshold", () => {
    const d1 = decideIncidentTransition(healthy, fail);
    assert.deepEqual(d1.action, { type: "none" });
    const d2 = decideIncidentTransition({ ...healthy, consecutiveFailures: d1.consecutiveFailures, consecutiveSuccesses: 0 }, fail);
    assert.deepEqual(d2.action, { type: "open", category: "http_error" });
  });

  it("continues (does not re-open) while an incident is open", () => {
    const open = { ...healthy, consecutiveFailures: 3, consecutiveSuccesses: 0, openIncident: { category: "http_error" } };
    assert.deepEqual(decideIncidentTransition(open, fail).action, { type: "continue", categoryChangedTo: null });
    assert.deepEqual(
      decideIncidentTransition(open, { status: "failed", failureKind: "timeout" }).action,
      { type: "continue", categoryChangedTo: "timeout" },
    );
  });

  it("resolves only after the recovery threshold and resets streaks", () => {
    const open = { ...healthy, consecutiveFailures: 3, consecutiveSuccesses: 0, openIncident: { category: "http_error" } };
    const r1 = decideIncidentTransition(open, pass);
    assert.deepEqual(r1.action, { type: "none" });
    assert.equal(r1.consecutiveFailures, 0);
    const r2 = decideIncidentTransition({ ...open, consecutiveFailures: 0, consecutiveSuccesses: 1 }, pass);
    assert.deepEqual(r2.action, { type: "resolve" });
  });

  it("requires a longer streak for latency anomalies", () => {
    const s = { ...healthy, failureThreshold: 1 };
    const degraded = { status: "degraded" as const, failureKind: "latency_anomaly" as const };
    assert.equal(decideIncidentTransition(s, degraded).action.type, "none");
    assert.equal(decideIncidentTransition({ ...s, consecutiveFailures: 2 }, degraded).action.type, "open");
  });
});

describe("credential encryption", () => {
  const ring = parseKeyRing(`k1:${generateKey()}`);

  it("round-trips and uses a fresh IV each time", () => {
    const a = encryptSecret(ring, "s3cret-token", "p");
    const b = encryptSecret(ring, "s3cret-token", "p");
    assert.notEqual(a, b);
    assert.ok(!a.includes("s3cret"));
    assert.equal(decryptSecret(ring, a, "p"), "s3cret-token");
    assert.equal(envelopeKeyId(a), "k1");
  });

  it("detects tampering and purpose mismatch", () => {
    const env = encryptSecret(ring, "value", "monitor");
    const parts = env.split(":");
    parts[4] = Buffer.from("tampered!").toString("base64url");
    assert.throws(() => decryptSecret(ring, parts.join(":"), "monitor"), /could not be decrypted/);
    assert.throws(() => decryptSecret(ring, env, "webhook"), /could not be decrypted/);
  });

  it("still reads secrets stored under the old purpose prefix", () => {
    const old = encryptSecret(ring, "kept", "contractpulse:monitor-auth");
    assert.equal(decryptSecret(ring, old, "readback:monitor-auth"), "kept");
    assert.throws(() => decryptSecret(ring, old, "readback:webhook-signing-secret"), /could not be decrypted/);
  });

  it("supports key rotation", () => {
    const old = encryptSecret(ring, "legacy", "p");
    const rotated = parseKeyRing(`k2:${generateKey()},k1:${ring.keys.get("k1")!.toString("base64")}`);
    assert.equal(decryptSecret(rotated, old, "p"), "legacy");
    assert.equal(envelopeKeyId(encryptSecret(rotated, "new", "p")), "k2");
    assert.throws(() => decryptSecret(parseKeyRing(`k3:${generateKey()}`), old, "p"), /unknown key "k1"/);
  });

  it("validates key material", () => {
    assert.throws(() => parseKeyRing("k1:dG9vLXNob3J0"), /32 bytes/);
    assert.throws(() => parseKeyRing(""), /At least one/);
  });
});

describe("log redaction", () => {
  it("masks sensitive keys at any depth", () => {
    const out = redact({ headers: { Authorization: "Bearer abc", accept: "json" }, auth: { apiKey: "k", password: "p" }, ok: true }) as any;
    assert.equal(out.headers.Authorization, "[REDACTED]");
    assert.equal(out.headers.accept, "json");
    assert.equal(out.auth.apiKey, "[REDACTED]");
    assert.equal(out.auth.password, "[REDACTED]");
  });

  it("masks credentials embedded in strings", () => {
    assert.equal(redactString("Authorization: Bearer eyJhbGciOi.x.y"), "Authorization: Bearer [REDACTED]");
    assert.equal(redactString("https://api.x.io/v1?api_key=SECRET&q=1"), "https://api.x.io/v1?api_key=[REDACTED]&q=1");
    assert.equal(redactString("https://user:hunter2@host/"), "https://user:[REDACTED]@host/");
  });

  it("is applied by the logger", () => {
    const lines: string[] = [];
    createLogger("info", {}, (l) => lines.push(l)).info("calling", { token: "t0k3n", url: "https://x?token=abc" });
    assert.ok(!lines[0]!.includes("t0k3n") && !lines[0]!.includes("abc"));
  });
});

describe("retry policies", () => {
  it("backs off exponentially with jitter, capped", () => {
    assert.equal(backoffDelay(1, 250, 4000, () => 1), 500);
    assert.equal(backoffDelay(10, 250, 4000, () => 1), 4000);
    assert.equal(backoffDelay(3, 250, 4000, () => 0), 0);
    assert.equal(retryDelaySeconds(1, () => 0), 5);
    assert.equal(retryDelaySeconds(1, () => 1), 10);
    assert.equal(retryDelaySeconds(20, () => 1), 3600);
  });

  it("signs webhook payloads deterministically", () => {
    assert.equal(signPayload("s", 1, "{}"), signPayload("s", 1, "{}"));
    assert.match(signPayload("s", 1, "{}"), /^t=1,v1=[0-9a-f]{64}$/);
    assert.notEqual(signPayload("s", 1, "{}"), signPayload("s", 2, "{}"));
  });
});
