/**
 * "Is it me or them?", part 2: a verdict for every bad check.
 *
 *   local    your side: the machine running Readback couldn't reach anything
 *   remote   their side: their server, DNS or response is the problem
 *   config   Readback's own settings stopped the check (blocked address, bad config)
 *   unclear  the evidence doesn't point one way (said honestly, not guessed)
 *
 * Evidence, in order of strength:
 *   1. Did the API answer at all? Any HTTP response proves the network path
 *      works, so an error status or a broken contract is always "remote".
 *   2. For "couldn't reach it" failures: did unrelated reference sites answer
 *      at the same moment (connectivity.ts)? If not, it's local.
 *   3. Which phase the request failed in, or (for slow checks) which phase got
 *      slower compared with this monitor's recent healthy checks: a slow
 *      server shows up as "waiting", a slow network as DNS/connect/TLS.
 *
 * This is a pure function: no I/O, so each rule is unit-tested. It records a
 * verdict only; it does not change whether incidents open or alerts are sent.
 */
import type { CheckStatus, FailureKind } from "./checkRunner.ts";
import type { PhaseTimings, RequestPhase } from "./httpClient.ts";
import type { ProbeResult } from "./connectivity.ts";

export type Verdict = "local" | "remote" | "config" | "unclear";

/**
 * How much the evidence supports the verdict. A verdict is an inference, not
 * a measurement, so it says how sure it is:
 *   strong    measured directly, or several independent signals agree
 *             (the API answered with an error; reference sites unreachable;
 *             only their server's own step was slow)
 *   moderate  one good signal, or signals not taken at exactly the same
 *             moment (the reference check runs just after the request)
 *   weak      not enough to say (used with "unclear")
 * Only strong evidence gets a flat "Your side" / "Their side"; moderate
 * evidence is worded "Probably ...".
 */
export type Evidence = "strong" | "moderate" | "weak";

export interface PhaseComparison {
  phase: RequestPhase;
  ms: number;
  typicalMs: number;
}

export interface Diagnosis {
  verdict: Verdict;
  evidence: Evidence;
  /** One sentence, used in the dashboard and in alerts. */
  summary: string;
  /** The evidence behind the verdict, one fact per entry. */
  reasons: string[];
  /** For slow checks: the phase that grew the most against its usual value. */
  slowestPhase: PhaseComparison | null;
  probe: ProbeResult | null;
}

export type TypicalTimings = Partial<Record<RequestPhase, number>>;

export interface DiagnosisInput {
  status: CheckStatus;
  failureKind: FailureKind | null;
  httpStatus: number | null;
  errorMessage: string | null;
  timings: PhaseTimings | null;
  /** The monitored host, for wording. */
  host: string;
  /** Null when no reference check was made (disabled or not needed). */
  probe: ProbeResult | null;
  /** Median phase times of this monitor's recent healthy checks. */
  typical: TypicalTimings | null;
  /**
   * Seconds since Readback resumed watching after a gap (the machine woke up,
   * the stack restarted), when that was recent; and how long the gap was.
   * The first requests after a wake-up are slow on our side: Wi-Fi is still
   * reconnecting and DNS caches are cold.
   */
  resumed?: { secondsAgo: number; gapSeconds: number | null } | null;
  /**
   * How fast the reference sites usually answer (median of the fastest site
   * over recent reference checks). Lets "slow" mean slow *for this machine*:
   * on a home connection they answer in ~100-150 ms, so 600 ms is a 5x slowdown
   * even though it is under any fixed threshold.
   */
  probeTypicalMs?: number | null;
  /** Earlier slow checks of this monitor (last 7 days) whose slowest step was the same. */
  recurrences?: number;
}

/** Checks this soon after Readback resumes may still be paying for the wake-up. */
export const RESUME_WARMUP_SECONDS = 180;

const NETWORK_PHASES: ReadonlySet<RequestPhase> = new Set(["dns", "connect", "tls"]);

/** The fastest reference site's answer time, if any answered. */
export function fastestReference(probe: ProbeResult | null): number | null {
  const times = (probe?.targets ?? []).filter((t) => t.reachable && t.latencyMs !== null).map((t) => t.latencyMs!);
  return times.length > 0 ? Math.min(...times) : null;
}

/** Reference sites noticeably slower than usual (2x, and at least +100 ms): our connection is sluggish. */
export function referencesSomewhatSlower(probe: ProbeResult | null, typicalMs: number | null | undefined): boolean {
  const fastest = fastestReference(probe);
  if (fastest === null || !typicalMs) return false;
  return fastest > Math.max(2 * typicalMs, typicalMs + 100);
}

/** How many network steps (DNS, connect, TLS) took at least twice their usual time (and 50 ms more). */
export function slowNetworkSteps(timings: PhaseTimings | null, typical: TypicalTimings | null): RequestPhase[] {
  if (!timings || !typical) return [];
  return (["dns", "connect", "tls"] as const).filter((p) => {
    const ms = timings[PHASE_FIELD[p]];
    const usual = typical[p];
    return typeof ms === "number" && usual !== undefined && ms >= 2 * usual && ms - usual >= 50;
  });
}

/** Reference sites this much slower than usual mean OUR connection is slow (3x, and at least +250 ms). */
export function referencesSlowerThanUsual(probe: ProbeResult | null, typicalMs: number | null | undefined): boolean {
  const fastest = fastestReference(probe);
  if (fastest === null || !typicalMs) return false;
  return fastest > Math.max(3 * typicalMs, typicalMs + 250);
}

function spanWords(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} seconds`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} minutes`;
  const h = seconds / 3600;
  return `${h < 10 ? h.toFixed(1).replace(/\.0$/, "") : Math.round(h)} hours`;
}

const PHASES: RequestPhase[] = ["dns", "connect", "tls", "wait", "download"];
const PHASE_FIELD: Record<RequestPhase, keyof PhaseTimings> = {
  dns: "dnsMs",
  connect: "connectMs",
  tls: "tlsMs",
  wait: "waitMs",
  download: "downloadMs",
};
export const PHASE_NAMES: Record<RequestPhase, string> = {
  dns: "looking up the address",
  connect: "connecting",
  tls: "the secure handshake",
  wait: "waiting for their server",
  download: "downloading the response",
};

/** Failures where the API never answered: only these (plus slow checks) need a reference check. */
const UNREACHED: ReadonlySet<FailureKind> = new Set(["timeout", "network_error", "setup_failed"]);
/** Failures that happen after the API answered: the network demonstrably works. */
const ANSWERED: ReadonlySet<FailureKind> = new Set([
  "http_error",
  "unexpected_content_type",
  "invalid_json",
  "contract_violation",
  "assertion_failed",
  "schema_drift",
  "response_too_large",
  "redirect_error",
]);

/** Whether this outcome needs the reference-site check to be diagnosed. */
export function needsProbe(o: { status: CheckStatus; failureKind: FailureKind | null }): boolean {
  if (o.status === "passed") return false;
  if (o.status === "degraded") return true;
  return o.failureKind !== null && UNREACHED.has(o.failureKind);
}

const describeProbe = (p: ProbeResult): string =>
  p.targets
    .map((t) => (t.reachable ? `${t.host} answered in ${t.latencyMs} ms` : `${t.host} did not answer`))
    .join("; ");

function answeredSummary(kind: FailureKind, httpStatus: number | null): string {
  if (kind === "http_error" && httpStatus !== null) {
    if (httpStatus >= 500) return `Their side: the server answered with an error (HTTP ${httpStatus}).`;
    if (httpStatus === 429) return "Their side: they are rate-limiting these requests (HTTP 429).";
    if (httpStatus === 401 || httpStatus === 403) return `Their side refused the credentials (HTTP ${httpStatus}); check that the API key or token is still valid.`;
    if (httpStatus === 404) return "Their side: the endpoint was not found (HTTP 404); it may have moved or been removed.";
    return `Their side rejected the request (HTTP ${httpStatus}).`;
  }
  if (kind === "response_too_large") return "Their side: the response is larger than Readback's size limit.";
  if (kind === "redirect_error") return "Their side: the server redirects somewhere Readback won't follow.";
  return "Their side: the API answered, but the response broke the contract.";
}

/** Median of each phase over recent healthy checks (at least 5 samples per phase). */
export function typicalTimings(samples: PhaseTimings[]): TypicalTimings | null {
  const out: TypicalTimings = {};
  for (const phase of PHASES) {
    const values = samples
      .map((s) => s[PHASE_FIELD[phase]])
      .filter((v): v is number => typeof v === "number")
      .sort((a, b) => a - b);
    if (values.length < 5) continue;
    const mid = Math.floor(values.length / 2);
    out[phase] = values.length % 2 ? values[mid]! : Math.round((values[mid - 1]! + values[mid]!) / 2);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** The phase that grew the most compared with its typical value. */
export function slowestPhase(timings: PhaseTimings | null, typical: TypicalTimings | null): PhaseComparison | null {
  if (!timings || !typical) return null;
  let best: PhaseComparison | null = null;
  for (const phase of PHASES) {
    const ms = timings[PHASE_FIELD[phase]];
    const usual = typical[phase];
    if (typeof ms !== "number" || usual === undefined) continue;
    if (!best || ms - usual > best.ms - best.typicalMs) best = { phase, ms, typicalMs: usual };
  }
  return best && best.ms > best.typicalMs ? best : null;
}

/** "Your side" / "Probably your side" / "Their side" / "Probably their side". */
export function sideWords(verdict: Verdict, evidence: Evidence): string {
  const side = verdict === "local" ? "your side" : "their side";
  return evidence === "strong" ? side[0]!.toUpperCase() + side.slice(1) : `Probably ${side}`;
}

/** Everything that left this computer was slow: the words, without overclaiming which part. */
const OUR_SIDE_PARTS = "This computer, its Wi-Fi or network, the router, or the internet provider was struggling at that moment.";

export function diagnose(input: DiagnosisInput): Diagnosis | null {
  const { status, failureKind: kind, probe } = input;
  if (status === "passed") return null;
  const make = (verdict: Verdict, evidence: Evidence, summary: string, reasons: string[], slowest: PhaseComparison | null = null): Diagnosis => ({
    verdict,
    evidence,
    summary,
    reasons: probe ? [...reasons, `Reference sites: ${describeProbe(probe)}.`] : reasons,
    slowestPhase: slowest,
    probe,
  });

  // ---- Slow (degraded) checks: where did the extra time go?
  if (status === "degraded") {
    const slowest = slowestPhase(input.timings, input.typical);
    // Our connection is the problem if the reference sites were clearly slow, or
    // somewhat slow while this request was slow in a way only a struggling local
    // network explains: the address lookup (our resolver), or several network
    // steps at once (everything on the line was slow, not one destination).
    const stepsSlow = slowNetworkSteps(input.timings, input.typical);
    const sluggish =
      referencesSomewhatSlower(probe, input.probeTypicalMs) &&
      (stepsSlow.length >= 2 || slowestPhase(input.timings, input.typical)?.phase === "dns");
    const ourNetworkBad = probe !== null && (!probe.reachable || probe.slow || referencesSlowerThanUsual(probe, input.probeTypicalMs) || sluggish);
    // Just after Readback resumed (laptop woke, stack restarted), extra time in
    // the network steps is our machine reconnecting, not the API.
    const justResumed = input.resumed && input.resumed.secondsAgo <= RESUME_WARMUP_SECONDS ? input.resumed : null;
    const fastest = fastestReference(probe);
    const ratio = fastest !== null && input.probeTypicalMs ? fastest / input.probeTypicalMs : null;
    const refsLine =
      fastest !== null && input.probeTypicalMs
        ? [`Reference sites usually answer in about ${Math.round(input.probeTypicalMs)} ms; this time the fastest took ${fastest} ms (${ratio! >= 1.95 ? `${Math.round(ratio!)}x` : "a little"} slower).`]
        : [];
    // Strong: the reference sites were unreachable or far slower than usual AND
    // the request was slow in a "shared" way (address lookup, or several steps).
    const ourSideStrong =
      probe !== null && (!probe.reachable || ((probe.slow || referencesSlowerThanUsual(probe, input.probeTypicalMs)) && (stepsSlow.length >= 2 || slowest?.phase === "dns")));
    const caveat = "The reference check ran just after this request, not at the same instant.";

    if (justResumed && (!slowest || NETWORK_PHASES.has(slowest.phase))) {
      const away = justResumed.gapSeconds ? ` after ${spanWords(justResumed.gapSeconds)} without monitoring` : "";
      const detail = slowest ? `; ${PHASE_NAMES[slowest.phase]} took ${slowest.ms} ms (usually ${slowest.typicalMs} ms)` : "";
      const when = justResumed.secondsAgo < 5 ? "Readback had just resumed" : `Readback had resumed ${spanWords(justResumed.secondsAgo)} earlier`;
      // Two independent signals (the wake-up and slow reference sites) make it strong.
      const ev: Evidence = ourNetworkBad ? "strong" : "moderate";
      return make("local", ev, `${sideWords("local", ev)}: this computer's connection was still waking up${detail}. ${when}${away}.`, [
        "The first requests after a computer wakes up are slow while Wi-Fi reconnects and DNS caches refill; this usually clears within a minute.",
        ...refsLine,
      ], slowest);
    }
    if (!slowest) {
      if (ourNetworkBad) return make("local", "moderate", `${sideWords("local", "moderate")}: everything from this computer was slow at that moment; the reference sites were slow too.`, [OUR_SIDE_PARTS, ...refsLine, caveat]);
      return make("unclear", "weak", "Slower than usual, but there isn't enough history yet to say where the time went.", []);
    }
    const detail = `${PHASE_NAMES[slowest.phase]} took ${slowest.ms} ms (usually ${slowest.typicalMs} ms)`;
    if (slowest.phase === "wait") {
      // Measured directly: the network steps were normal, their server's own step was not.
      return make("remote", "strong", `${sideWords("remote", "strong")}: their server was slow to answer; ${detail}.`, [
        "Looking up the address, connecting and the handshake took their usual time, so the network path was fine.",
      ], slowest);
    }
    const again = input.recurrences
      ? [`The same thing happened ${input.recurrences} more time${input.recurrences === 1 ? "" : "s"} in the last 7 days: the slow step was ${PHASE_NAMES[slowest.phase]} each time.`]
      : [];
    if (ourNetworkBad) {
      const ev: Evidence = ourSideStrong ? "strong" : "moderate";
      return make("local", ev, `${sideWords("local", ev)}: everything from this computer was slow at that moment; ${detail}, and unrelated reference sites were slow too.`, [
        OUR_SIDE_PARTS,
        ...refsLine,
        ...(ev === "strong" ? [] : [caveat]),
      ], slowest);
    }
    if (probe && (slowest.phase === "connect" || slowest.phase === "tls")) {
      // Your connection looked fine and their server answered at its usual
      // speed, so the extra time was in reaching THEM: their hosting, load
      // balancer or CDN edge, or the route to it. A repeating pattern makes it strong.
      const ev: Evidence = (input.recurrences ?? 0) >= 2 ? "strong" : "moderate";
      return make("remote", ev, `${sideWords("remote", ev)}, on the way to their servers: ${detail}, while your connection to other sites was normal.`, [
        ...(input.probeTypicalMs ? [`Reference sites answered at their usual speed (about ${Math.round(input.probeTypicalMs)} ms).`] : []),
        "Their server itself answered at its usual speed once reached; the delay was in reaching it (their hosting or the route to it).",
        ...again,
        ...(ev === "strong" ? [] : [caveat]),
      ], slowest);
    }
    if (probe) {
      return make("unclear", "weak", `Looking up their address was slow (${detail}), while other sites answer normally: either their DNS or your DNS resolver.`, [...again], slowest);
    }
    return make("unclear", "weak", `The network is slower than usual: ${detail}. No reference check was made, so it could be either side.`, [...again], slowest);
  }

  // ---- Failed checks
  if (kind === "blocked" || kind === "configuration_error") {
    return make("config", "strong", "Readback's own settings stopped this check (security policy or monitor configuration).", input.errorMessage ? [input.errorMessage] : []);
  }
  if (kind !== null && ANSWERED.has(kind)) {
    const answered = input.httpStatus !== null ? `The API answered (HTTP ${input.httpStatus}), so the network path works.` : "The API answered, so the network path works.";
    return make("remote", "strong", answeredSummary(kind, input.httpStatus), [answered]);
  }
  if (kind === null || !UNREACHED.has(kind)) return null;

  const phase = input.timings?.failedDuring ?? null;
  const where = phase ? ` (failed while ${PHASE_NAMES[phase]})` : "";
  if (!probe) {
    return make("unclear", "weak", `Could not reach ${input.host}${where}. No reference check was made, so it could be either side.`, []);
  }
  if (!probe.reachable) {
    return make("local", "strong", "Your side: this computer couldn't reach anything; unrelated reference sites didn't answer either.", [
      `Could not reach ${input.host}${where}.`,
      OUR_SIDE_PARTS,
    ]);
  }
  if (kind === "setup_failed") {
    return make("unclear", "weak", "The login step failed while your connection works; see its error for whether it's their auth server or the credentials.", []);
  }
  if (probe.slow || referencesSlowerThanUsual(probe, input.probeTypicalMs)) {
    return make("unclear", "weak", `Could not reach ${input.host}${where}, and your own connection was slow at the same time; it may be either side.`, []);
  }
  // The reference sites answered just after: moderate, since it wasn't the same instant.
  const s = sideWords("remote", "moderate");
  const remoteBy: Record<RequestPhase, string> = {
    dns: `${s}: the host name ${input.host} could not be looked up (DNS), while other sites resolve normally.`,
    connect: `${s}: their server isn't accepting connections, while your connection works.`,
    tls: `${s}: the secure (TLS) handshake with their server failed.`,
    wait: `${s}: their server accepted the connection but didn't answer in time.`,
    download: `${s}: their server stopped sending the response part-way.`,
  };
  return make("remote", "moderate", phase ? remoteBy[phase] : `${s}: ${input.host} could not be reached, while other sites answer normally.`, [
    "The reference check ran just after this request, not at the same instant.",
  ]);
}
