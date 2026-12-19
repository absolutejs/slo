import { describe, test, expect } from "bun:test";
import {
  evaluateSlo,
  evaluateBurnRates,
  sloIncidentDecision,
  sloReleaseGate,
  type SloDecisionPolicy,
  type SloEvaluation,
} from "../src";
const now = 100000;
const policy = { maxAgeMs: 100, now: () => now, burn: false } as const;
function sample(
  windowMs = 10000,
  total = 10000,
  bad = 0,
  end = now,
  id = "checkout",
  complete = true,
) {
  return evaluateSlo(
    { id, objective: 0.99, windowMs, minimumSamples: 10 },
    { good: total - bad, total, start: end - windowMs, end, complete },
  );
}
const pair = (a = sample(100, 100, 6), b = sample(1000, 200, 12)) => ({
  windows: [
    { name: "fast", evaluation: a },
    { name: "slow", evaluation: b },
  ],
});
function blocked(evaluation: SloEvaluation, p: SloDecisionPolicy = policy) {
  expect(sloReleaseGate(evaluation, p).status).toBe("fail");
  for (const incidentOpen of [false, true])
    expect(sloIncidentDecision({ ...p, evaluation, incidentOpen }).action).toBe(
      "hold",
    );
}
describe("budget and incident boundaries", () => {
  test("fresh healthy, at risk, exhausted exactly and beyond", () => {
    for (const [bad, status] of [
      [74, "pass"],
      [75, "warn"],
      [99, "warn"],
      [100, "fail"],
      [101, "fail"],
    ] as const) {
      const evaluation = sample(10000, 10000, bad);
      expect(sloReleaseGate(evaluation, policy).status).toBe(status);
      for (const incidentOpen of [true, false])
        expect(
          sloIncidentDecision({ ...policy, evaluation, incidentOpen }).action,
        ).toBe(
          incidentOpen && status === "pass"
            ? "resolve"
            : !incidentOpen && status === "fail"
              ? "open"
              : "hold",
        );
    }
    expect(sample(1000, 100, 1)).toMatchObject({
      status: "exhausted",
      allowedBad: 1,
      budgetRemaining: 0,
    });
    expect(
      evaluateSlo(
        { id: "x", objective: 0.999, windowMs: 1 },
        { good: 999, total: 1000, start: 1, end: 2, complete: true },
      ).status,
    ).toBe("exhausted");
  });
  test("full coverage and sufficient samples are separate requirements", () => {
    blocked(sample(100, 0));
    blocked(sample(100, 9, 1));
    blocked(sample(100, 100, 0, now, "checkout", false));
    const a = sample();
    for (const m of [
      { start: a.measurement.start + 1 },
      { start: a.measurement.start - 1 },
      { complete: undefined },
    ]) {
      blocked(
        evaluateSlo(a.definition, {
          ...a.measurement,
          ...m,
        } as typeof a.measurement),
      );
    }
  });
  test("freshness is inclusive and checked on reuse", () => {
    const value = sample();
    expect(
      sloReleaseGate(value, { ...policy, now: () => now + 100 }).status,
    ).toBe("pass");
    blocked(value, { ...policy, now: () => now + 101 });
    blocked(sample(100, 100, 5, now + 1));
    for (const age of [NaN, -1, 0, 1.5, Infinity])
      blocked(value, { ...policy, maxAgeMs: age });
    blocked(value, { ...policy, now: () => NaN });
  });
  test("snapshot cannot silently change and forged status or metrics cannot pass", () => {
    const a = sample();
    const copy = evaluateSlo(a.definition, a.measurement);
    a.measurement.good = 0;
    a.definition.id = "";
    expect(sloReleaseGate(copy, policy).status).toBe("pass");
    blocked(a);
    blocked({ ...copy, budgetRemaining: 0.1 });
    blocked({ ...sample(100, 100, 4), status: "healthy" });
    blocked(undefined as never);
    blocked(copy, { maxAgeMs: 100, now: () => now } as never);
    blocked(copy, { ...policy, burn: [] });
  });
  test("rejects unsafe counts, timestamps, missing ids and invalid minima", () => {
    const a = sample();
    for (const x of [NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        evaluateSlo({ ...a.definition, minimumSamples: x }, a.measurement),
      ).toThrow();
      expect(() =>
        evaluateSlo(a.definition, { ...a.measurement, total: x }),
      ).toThrow();
      expect(() =>
        evaluateSlo(a.definition, { ...a.measurement, start: x }),
      ).toThrow();
    }
    expect(() =>
      evaluateSlo({ ...a.definition, id: " " }, a.measurement),
    ).toThrow();
    expect(() =>
      evaluateSlo(a.definition, { ...a.measurement, good: 10001 }),
    ).toThrow();
  });
});
describe("verified pairs", () => {
  test("sustained critical, transient warning, and recovery", () => {
    const evaluation = sample(10000, 10000, 12);
    let reads = 0;
    const config = {
      ...policy,
      now: () => {
        reads++;
        return now;
      },
      burn: [pair()],
    };
    expect(evaluateBurnRates(config).severity).toBe("critical");
    expect(reads).toBe(1);
    expect(
      sloIncidentDecision({ ...config, evaluation, incidentOpen: false })
        .action,
    ).toBe("open");
    expect(
      sloReleaseGate(evaluation, {
        ...config,
        burn: [pair(undefined, sample(1000, 500, 6))],
      }).status,
    ).toBe("warn");
    expect(
      sloIncidentDecision({
        ...policy,
        evaluation,
        incidentOpen: true,
        burn: [pair(sample(100, 100), sample(1000, 200))],
      }).action,
    ).toBe("resolve");
  });
  test("rejects repeated, incomplete, mixed and contradictory pairs", () => {
    for (const invalid of [
      { windows: [] },
      { windows: pair().windows.slice(1) },
      pair(sample(100), sample(100)),
      pair(sample(100, 100, 0, now - 1)),
      pair(sample(100, 100, 0, now - 101)),
      pair(sample(100, 100, 0, now, "other")),
      pair(sample(100, 9)),
      pair(sample(100, 100, 0, now, "checkout", false)),
      pair(sample(100, 100, 13)),
      { ...pair(), criticalThreshold: 2 },
      { ...pair(), warningThreshold: 0 },
      { windows: pair().windows.map((w) => ({ ...w, name: "same" })) },
    ]) {
      const config = { ...policy, burn: [invalid] };
      blocked(sample(10000, 10000, 101), config);
      expect(evaluateBurnRates(config).severity).toBe("unknown");
    }
  });
  test("an invalid second pair overrides an earlier critical result", () => {
    const second = {
      windows: [
        pair().windows[1]!,
        { name: "long", evaluation: sample(2000, 1000, 12) },
      ],
    };
    const config = { ...policy, burn: [pair(), second] };
    expect(evaluateBurnRates(config).severity).toBe("critical");
    second.windows[1]!.evaluation.measurement.complete = false;
    expect(evaluateBurnRates(config).severity).toBe("unknown");
    blocked(sample(10000, 10000, 12), config);
  });
  test("burn evidence is checked against the main budget", () => {
    const config = { ...policy, burn: [pair()] };
    blocked(sample(), config);
    blocked(sample(10000, 10000, 12, now, "other"), config);
    blocked(sample(10000, 10000, 12, now - 1), config);
  });
});
