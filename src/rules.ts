// Doctor supplies this sentinel for expressions it cannot resolve without running application code.
export const dynamic = Symbol("dynamic");
export function whole(value: unknown, min = 1) {
  return (
    value === dynamic ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= min)
  );
}
export function name(value: unknown) {
  return (
    value === dynamic || (typeof value === "string" && value.trim().length > 0)
  );
}
export function definition(
  id: unknown,
  objective: unknown,
  windowMs: unknown,
  minimum: unknown,
) {
  if (!name(id)) return "Supply a nonempty SLO id.";
  if (
    objective !== dynamic &&
    !(typeof objective === "number" && objective > 0 && objective < 1)
  )
    return "Set objective strictly between zero and one.";
  if (!whole(windowMs)) return "Use a positive whole windowMs.";
  if (minimum !== undefined && !whole(minimum))
    return "Use a positive whole minimumSamples.";
}
export function measurement(
  good: unknown,
  total: unknown,
  start: unknown,
  end: unknown,
) {
  if (
    !whole(good, 0) ||
    !whole(total, 0) ||
    (typeof good === "number" && typeof total === "number" && good > total)
  )
    return "Use whole counts with 0 <= good <= total.";
  if (
    !whole(start, 0) ||
    !whole(end, 0) ||
    (typeof start === "number" && typeof end === "number" && start >= end)
  )
    return "Use increasing epoch millisecond timestamps.";
}
export function coverage(
  complete: unknown,
  start: unknown,
  end: unknown,
  windowMs: unknown,
) {
  if (complete !== true && complete !== dynamic)
    return "Require explicit complete coverage before making a decision.";
  if (
    typeof start === "number" &&
    typeof end === "number" &&
    typeof windowMs === "number" &&
    end - start !== windowMs
  )
    return "Cover exactly the configured windowMs.";
}
export function thresholds(warning: unknown = 2, critical: unknown = 6) {
  for (const value of [warning, critical])
    if (
      value !== dynamic &&
      !(typeof value === "number" && Number.isFinite(value) && value > 0)
    )
      return "Use positive finite burn thresholds.";
  if (
    typeof warning === "number" &&
    typeof critical === "number" &&
    warning >= critical
  )
    return "Set warningThreshold below criticalThreshold.";
}
export function freshness(age: unknown) {
  if (!whole(age))
    return "Set a positive whole maxAgeMs for release and incident decisions.";
}
export function requireValid(issue: string | undefined) {
  if (issue) throw new TypeError(issue);
}
