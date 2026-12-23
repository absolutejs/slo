# @absolutejs/slo

Storage-neutral service-level objectives for Bun. The host authorizes measurements and provides a coverage signal. This package evaluates the error budget, burn rates, releases and incident transitions.

## Budget-only release

```ts
import {
  evaluateSlo,
  sloReleaseGate,
  sloIncidentDecision,
} from "@absolutejs/slo";

const policy = { maxAgeMs: 120_000, burn: false } as const;
const evaluation = evaluateSlo(
  {
    id: "checkout",
    objective: 0.999,
    windowMs: 30 * 86_400_000,
    minimumSamples: 1000,
  },
  { start, end, good, total, complete: collectorVerifiedFullCoverage },
);
const gate = sloReleaseGate(evaluation, policy);
const incident = sloIncidentDecision({ ...policy, evaluation, incidentOpen });
```

Set the age limit to your ingestion and deployment policy. The example allows two minutes. Age is measured from the window end at the time of each decision. Tests can supply `now: () => fixedEpochMs`. Use the actual decision time for production gates.

## Burn pairs

```ts
import { evaluateBurnRates, sloReleaseGate } from "@absolutejs/slo";

const policy = {
  maxAgeMs: 120_000,
  burn: [
    {
      windows: [
        { name: "5m", evaluation: fiveMinutes },
        { name: "1h", evaluation: oneHour },
      ],
    },
    {
      windows: [
        { name: "1h", evaluation: oneHour },
        { name: "6h", evaluation: sixHours },
      ],
    },
  ],
};
const burn = evaluateBurnRates(policy);
const gate = sloReleaseGate(availability, policy);
```

Build each evaluation with the same SLO ID, objective and end timestamp. Give each duration its own definition.windowMs and suitable minimumSamples. Both windows in each pair must have distinct names and durations. Nested windows must have consistent success and failure counts. Sharing the same observation between pairs is supported.

A pair is critical when both burn rates reach criticalThreshold (default 6). Either window reaching warningThreshold (default 2) warrants review. Configure positive finite thresholds with warning below critical. Supply every configured pair even if one is incomplete. Never filter out a missing member or collapse pairs into a severity before gating.

## Migrating from 0.1

- Use safe whole counts, positive integer durations and epoch millisecond timestamps. Set `complete: true` only with independent evidence that ingestion covered the entire requested interval. Matching timestamps or a large sample count cannot prove coverage. Preserve the actual collector watermark as the end. Use `complete: false` for gaps. Rebuild old evaluations from verified measurements.
- `evaluateSlo` rejects malformed inputs. A duration mismatch, missing coverage or fewer than minimumSamples (default 1) yields insufficient-data. Treat collection and evaluation errors as a blocked release and hold incident state.
- Supply maxAgeMs and either explicit `burn: false` or a nonempty array of pairs. Pass this policy to each gate and incident decision. Replace the previous single windows argument to evaluateBurnRates with the policy containing the pairs.
- Missing, stale, future, contradictory or incomplete evidence fails the gate and holds the incident. Burn severity is unknown on invalid evidence. Never infer recovery from triggered alone. A valid exhausted budget (including exactly 100% consumed) or critical burn blocks release and opens a closed incident. Valid warnings or 75% consumed warrant review. Only healthy evidence resolves an open incident.
- Decisions recompute metrics from the supplied snapshots. The host must authenticate the collector, bind the intended service and scope, and preserve the configured policy. No database or network calls are made.

Run `absolute doctor --slo` or `absolute-doctor --slo` to check supported source calls. Doctor leaves dynamic inputs to runtime validation.

## Health

`@absolutejs/slo` has no health checks of its own, and needs none: it computes
budgets, burn rates, release gates and incident decisions from numbers you pass
in, with no I/O and nothing that can fail on its own. Its results are health
signals themselves; to put one on a status page, return it from a check you add
to `@absolutejs/health`.
