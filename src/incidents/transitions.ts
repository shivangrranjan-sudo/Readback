/**
 * Incident lifecycle decisions, as a pure function.
 *
 *            unhealthy streak ≥ failureThreshold
 *   HEALTHY ───────────────────────────────────────▶ INCIDENT OPEN
 *      ▲                                               │   │
 *      │      healthy streak ≥ recoveryThreshold       │   │ more failures:
 *      └───────────────────────────────────────────────┘   │ counted on the same
 *                                                          ▼ incident (no new alert)
 *
 * "Unhealthy" means a failed check, or a degraded (latency-anomaly) check.
 * Latency anomalies need a longer streak (at least LATENCY_MIN_STREAK) because
 * a single slow response is normal; a sustained slowdown is an incident.
 *
 * The DB layer applies the decision inside a transaction holding a row lock on
 * the monitor, and a partial unique index guarantees at most one open incident
 * per monitor even if that locking were ever bypassed.
 */
import type { CheckStatus, FailureKind } from "../monitoring/checkRunner.ts";

export const LATENCY_MIN_STREAK = 3;

export interface StreakState {
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  failureThreshold: number;
  recoveryThreshold: number;
  openIncident: { category: string } | null;
}

export type IncidentAction =
  | { type: "none" }
  | { type: "open"; category: FailureKind }
  | { type: "continue"; categoryChangedTo: FailureKind | null }
  | { type: "resolve" };

export interface Decision {
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  action: IncidentAction;
}

export function decideIncidentTransition(
  state: StreakState,
  check: { status: CheckStatus; failureKind: FailureKind | null },
): Decision {
  if (check.status === "passed") {
    const successes = state.consecutiveSuccesses + 1;
    const resolve = state.openIncident !== null && successes >= state.recoveryThreshold;
    return {
      consecutiveFailures: 0,
      consecutiveSuccesses: successes,
      action: resolve ? { type: "resolve" } : { type: "none" },
    };
  }

  const failures = state.consecutiveFailures + 1;
  const kind: FailureKind = check.failureKind ?? (check.status === "degraded" ? "latency_anomaly" : "network_error");

  if (state.openIncident) {
    return {
      consecutiveFailures: failures,
      consecutiveSuccesses: 0,
      action: { type: "continue", categoryChangedTo: kind !== state.openIncident.category ? kind : null },
    };
  }

  const threshold = check.status === "degraded" ? Math.max(state.failureThreshold, LATENCY_MIN_STREAK) : state.failureThreshold;
  return {
    consecutiveFailures: failures,
    consecutiveSuccesses: 0,
    action: failures >= threshold ? { type: "open", category: kind } : { type: "none" },
  };
}

const CATEGORY_TITLES: Record<FailureKind, string> = {
  timeout: "Requests are timing out",
  network_error: "Endpoint is unreachable",
  blocked: "Destination blocked by security policy",
  response_too_large: "Response exceeds size limit",
  redirect_error: "Unsafe or excessive redirects",
  http_error: "Endpoint is returning HTTP errors",
  unexpected_content_type: "Endpoint returned an unexpected content type",
  invalid_json: "Endpoint returned invalid JSON",
  contract_violation: "Response violates the OpenAPI contract",
  assertion_failed: "Response assertions are failing",
  schema_drift: "Response schema has drifted from the baseline",
  latency_anomaly: "Latency is significantly above baseline",
  configuration_error: "Monitor configuration could not be used",
  setup_failed: "Setup (login) step is failing",
};

export function incidentTitle(category: string): string {
  return CATEGORY_TITLES[category as FailureKind] ?? `Monitor failing (${category})`;
}
