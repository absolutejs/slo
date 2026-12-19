import * as rules from "./rules";
import { requireValid } from "./rules";
export type SloDefinition = {
  id: string;
  minimumSamples?: number;
  objective: number;
  windowMs: number;
};
export type SloMeasurement = {
  start: number;
  end: number;
  good: number;
  total: number;
  /** Collector attests that no interval in the requested window is missing. */
  complete: boolean;
};
export type SloEvaluation = {
  allowedBad: number;
  budgetConsumed: number;
  budgetRemaining: number;
  burnRate: number;
  compliance: number;
  definition: SloDefinition;
  measurement: SloMeasurement;
  observedBad: number;
  status: "at-risk" | "exhausted" | "healthy" | "insufficient-data";
};
export type BurnRateWindow = { name: string; evaluation: SloEvaluation };
export type BurnRatePair = {
  windows: readonly BurnRateWindow[];
  criticalThreshold?: number;
  warningThreshold?: number;
};
export type SloDecisionPolicy = {
  maxAgeMs: number;
  /** Epoch milliseconds. Read once per decision. */
  now?: () => number;
  /** false explicitly selects a budget-only decision. */
  burn: false | readonly BurnRatePair[];
};
export type BurnRateDecision = {
  evidence: Array<{
    name: string;
    burnRate: number;
    status: SloEvaluation["status"];
  }>;
  severity: "unknown" | "none" | "warning" | "critical";
  triggered: boolean;
  reason: string;
};
export type SloReleaseGate = {
  evidence: Array<{ label: string; value: string }>;
  reason: string;
  status: "fail" | "pass" | "warn";
};
export type SloIncidentDecision = {
  action: "hold" | "open" | "resolve";
  reason: string;
};

// Compare counts against the decimal objective directly. For example, 1 - 0.99
// in binary floating point otherwise grants a sliver of extra error budget.
function budget(objective: number, total: number, bad: number) {
  const [digits, exponent] = String(objective).split("e");
  const scale = (digits!.split(".")[1]?.length ?? 0) - Number(exponent ?? 0);
  const unit = 10n ** BigInt(scale);
  const allowance = BigInt(total) * (unit - BigInt(digits!.replace(".", "")));
  const spent = BigInt(bad) * unit;
  const allowedBad = Number(allowance + "e-" + scale);
  const consumed = total ? bad / allowedBad : 0;
  return {
    allowedBad,
    consumed,
    exhausted: spent >= allowance,
    atRisk: spent * 4n >= allowance * 3n,
  };
}
export function evaluateSlo(
  input: SloDefinition,
  sample: SloMeasurement,
): SloEvaluation {
  const definition = { ...input },
    measurement = { ...sample };
  const { id, objective, windowMs, minimumSamples = 1 } = definition;
  const { good, total, start, end, complete } = measurement;
  requireValid(rules.definition(id, objective, windowMs, minimumSamples));
  requireValid(rules.measurement(good, total, start, end));
  const observedBad = total - good;
  const { allowedBad, consumed, exhausted, atRisk } = budget(
    objective,
    total,
    observedBad,
  );
  const insufficient =
    rules.coverage(complete, start, end, windowMs) || total < minimumSamples;
  return {
    definition,
    measurement,
    observedBad,
    allowedBad,
    compliance: total ? good / total : 0,
    budgetConsumed: consumed,
    burnRate: consumed,
    budgetRemaining: Math.max(0, 1 - consumed),
    status: insufficient
      ? "insufficient-data"
      : exhausted
        ? "exhausted"
        : atRisk
          ? "at-risk"
          : "healthy",
  };
}
class EvidenceError extends Error {}
function ensure(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new EvidenceError(reason);
}
function reason(error: unknown) {
  return error instanceof EvidenceError
    ? error.message
    : "Invalid SLO evidence or decision policy.";
}
function clock(policy: SloDecisionPolicy) {
  requireValid(rules.freshness(policy.maxAgeMs));
  const now = policy.now === undefined ? Date.now() : policy.now();
  ensure(rules.whole(now, 0), "Invalid decision clock.");
  return now;
}
// Recompute derived values, even for JSON snapshots supplied by another process.
function verify(value: SloEvaluation, now: number, age: number) {
  const actual = evaluateSlo(value.definition, value.measurement);
  ensure(
    actual.status !== "insufficient-data",
    "Incomplete window coverage or insufficient samples.",
  );
  ensure(actual.measurement.end <= now, "Measurement ends in the future.");
  ensure(now - actual.measurement.end <= age, "Measurement is stale.");
  for (const key of [
    "allowedBad",
    "budgetConsumed",
    "budgetRemaining",
    "burnRate",
    "compliance",
    "observedBad",
    "status",
  ] as const) {
    ensure(
      value[key] === actual[key],
      "Derived SLO values disagree with the measurement.",
    );
  }
  return actual;
}
function checkWindows(values: SloEvaluation[]) {
  const ordered = values.sort(
    (a, b) => a.definition.windowMs - b.definition.windowMs,
  );
  for (let i = 1; i < ordered.length; i++) {
    const a = ordered[i - 1]!,
      b = ordered[i]!;
    ensure(
      a.definition.id === b.definition.id &&
        a.definition.objective === b.definition.objective &&
        a.measurement.end === b.measurement.end,
      "Windows must share one SLO, objective and end time.",
    );
    ensure(
      a.measurement.good <= b.measurement.good &&
        a.observedBad <= b.observedBad,
      "Nested window counts disagree.",
    );
    if (a.definition.windowMs === b.definition.windowMs)
      ensure(
        a.measurement.good === b.measurement.good &&
          a.measurement.total === b.measurement.total,
        "Repeated windows disagree.",
      );
  }
}
function burnDecision(
  pairs: SloDecisionPolicy["burn"],
  now: number,
  age: number,
  base?: SloEvaluation,
): BurnRateDecision {
  ensure(
    Array.isArray(pairs) && pairs.length > 0,
    "Choose budget-only mode or supply every burn pair.",
  );
  const evidence: BurnRateDecision["evidence"] = [];
  const values = base ? [base] : [];
  const names = new Map<string, number>();
  let critical = false,
    warning = false;
  for (const pair of pairs as readonly BurnRatePair[]) {
    const { windows, warningThreshold = 2, criticalThreshold = 6 } = pair;
    requireValid(rules.thresholds(warningThreshold, criticalThreshold));
    ensure(
      Array.isArray(windows) && windows.length === 2,
      "Each burn pair requires two windows.",
    );
    const durations = new Set<number>();
    let sustained = true;
    for (const { name, evaluation } of windows) {
      ensure(rules.name(name), "Name each burn window.");
      const current = verify(evaluation, now, age);
      const duration = current.definition.windowMs;
      ensure(
        !durations.has(duration),
        "Use distinct durations in each burn pair.",
      );
      ensure(
        !names.has(name.trim()) || names.get(name.trim()) === duration,
        "A burn window name must identify one duration.",
      );
      names.set(name.trim(), duration);
      durations.add(duration);
      values.push(current);
      evidence.push({
        name,
        burnRate: current.burnRate,
        status: current.status,
      });
      sustained &&= current.burnRate >= criticalThreshold;
      warning ||= current.burnRate >= warningThreshold;
    }
    critical ||= sustained;
  }
  checkWindows(values);
  return {
    evidence,
    severity: critical ? "critical" : warning ? "warning" : "none",
    triggered: critical || warning,
    reason: "All configured burn pairs verified.",
  };
}
export function evaluateBurnRates(
  input: SloDecisionPolicy & { burn: readonly BurnRatePair[] },
): BurnRateDecision {
  try {
    return burnDecision(input.burn, clock(input), input.maxAgeMs);
  } catch (error) {
    return {
      severity: "unknown",
      triggered: false,
      evidence: [],
      reason: reason(error),
    };
  }
}
function decide(
  evaluation: SloEvaluation,
  policy: SloDecisionPolicy,
): { gate: SloReleaseGate; valid: boolean } {
  try {
    const now = clock(policy);
    const current = verify(evaluation, now, policy.maxAgeMs);
    const burn =
      policy.burn === false
        ? undefined
        : burnDecision(policy.burn, now, policy.maxAgeMs, current);
    const evidence = [
      {
        label: "Compliance",
        value: (current.compliance * 100).toFixed(2) + "%",
      },
      {
        label: "Error budget remaining",
        value: (current.budgetRemaining * 100).toFixed(2) + "%",
      },
      { label: "Burn severity", value: burn?.severity ?? "budget-only" },
      {
        label: "Measurement age (ms)",
        value: String(now - current.measurement.end),
      },
    ];
    if (current.status === "exhausted" || burn?.severity === "critical")
      return {
        valid: true,
        gate: {
          evidence,
          status: "fail",
          reason: "Error budget exhausted or critical burn detected.",
        },
      };
    if (current.status === "at-risk" || burn?.severity === "warning")
      return {
        valid: true,
        gate: {
          evidence,
          status: "warn",
          reason: "Review budget headroom and burn rates.",
        },
      };
    return {
      valid: true,
      gate: {
        evidence,
        status: "pass",
        reason: "Verified healthy error-budget headroom.",
      },
    };
  } catch (error) {
    return {
      valid: false,
      gate: { status: "fail", evidence: [], reason: reason(error) },
    };
  }
}
export function sloReleaseGate(
  evaluation: SloEvaluation,
  policy: SloDecisionPolicy,
): SloReleaseGate {
  return decide(evaluation, policy).gate;
}
export function sloIncidentDecision(
  input: SloDecisionPolicy & {
    evaluation: SloEvaluation;
    incidentOpen: boolean;
  },
): SloIncidentDecision {
  if (typeof input?.incidentOpen !== "boolean")
    return { action: "hold", reason: "Unknown incident state." };
  const { gate, valid } = decide(input.evaluation, input);
  const action =
    valid && gate.status === "fail" && !input.incidentOpen
      ? "open"
      : gate.status === "pass" && input.incidentOpen
        ? "resolve"
        : "hold";
  return { action, reason: gate.reason };
}
