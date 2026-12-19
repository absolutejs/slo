import {
  absent,
  scanCalls,
  unknown as unresolved,
  type ImportedCall,
} from "@absolutejs/doctor/source";
import type { DiagnosticsProvider, Finding } from "@absolutejs/doctor";
import { dirname, join } from "node:path";
import * as rules from "./rules";
const pkg = "@absolutejs/slo";
const targets = new Set([
  "evaluateSlo",
  "evaluateBurnRates",
  "sloReleaseGate",
  "sloIncidentDecision",
]);
function sameInstallation(file: string) {
  try {
    return (
      Bun.resolveSync(pkg + "/manifest.json", dirname(file)) ===
      join(import.meta.dir, "..", "manifest.json")
    );
  } catch {
    return false;
  }
}
function inspect(call: ImportedCall): Pick<Finding, "detail" | "status"> {
  let partial = false;
  const issues = new Set<string>();
  function add(message?: string) {
    if (message) issues.add(message);
  }
  function read(value: unknown) {
    if (value === unresolved) {
      partial = true;
      return rules.dynamic;
    }
    return value === absent ? undefined : value;
  }
  const field = (key: string) => read(call.literal(key));
  if (call.name === "evaluateSlo") {
    const sample = (key: string) => read(call.argumentLiteral!(1, key));
    const duration = field("windowMs"),
      start = sample("start"),
      end = sample("end");
    add(
      rules.definition(
        field("id"),
        field("objective"),
        duration,
        field("minimumSamples"),
      ),
    );
    add(rules.measurement(sample("good"), sample("total"), start, end));
    add(rules.coverage(sample("complete"), start, end, duration));
  } else {
    add(rules.freshness(field("maxAgeMs")));
    const clock = read(call.callback!("now"));
    if (clock === false)
      add("Use a clock function returning epoch milliseconds.");
    if (call.name === "sloIncidentDecision") {
      if (call.literal("evaluation") !== unresolved)
        add("Pass a current SLO evaluation.");
      const open = field("incidentOpen");
      if (open !== rules.dynamic && typeof open !== "boolean")
        add("Supply the current incidentOpen boolean.");
    }
    if (
      call.name === "sloReleaseGate" &&
      call.argumentLiteral!(0) !== unresolved
    )
      add("Pass a current SLO evaluation.");
    const groups = call.members?.("burn", "list");
    if (groups) {
      if (!groups.length) add("Supply at least one burn pair.");
      for (const group of groups) {
        add(
          rules.thresholds(
            read(group.literal("warningThreshold")),
            read(group.literal("criticalThreshold")),
          ),
        );
        const windows = group.items?.("windows");
        if (!windows) {
          if (group.literal("windows") !== unresolved)
            add("Specify two windows in every burn pair.");
          else partial = true;
          continue;
        }
        if (windows.length !== 2)
          add("Specify two windows in every burn pair.");
        const names = new Set<string>();
        for (const win of windows) {
          const value = read(win.literal("name"));
          if (
            !rules.name(value) ||
            (typeof value === "string" && names.has(value.trim()))
          )
            add("Use distinct nonempty window names in each pair.");
          if (typeof value === "string") names.add(value.trim());
          if (win.literal("evaluation") !== unresolved)
            add("Supply a current evaluation for both windows.");
        }
      }
    } else if (
      call.literal("burn") !== false ||
      call.name === "evaluateBurnRates"
    ) {
      if (call.invalidList?.("burn") || call.literal("burn") !== unresolved)
        add(
          call.name === "evaluateBurnRates"
            ? "Supply burn as an array of window pairs."
            : "Choose burn: false for budget-only decisions or supply burn pairs.",
        );
      else partial = true;
    }
  }
  if (issues.size) return { status: "fail", detail: [...issues].join(" ") };
  return partial
    ? { status: "skip", detail: "Dynamic SLO inputs need runtime validation." }
    : {
        status: "ok",
        detail:
          "Static SLO settings checked. Verify freshness and collector coverage at decision time.",
      };
}
const provider: DiagnosticsProvider = {
  contract: 1,
  check(ctx) {
    const findings: Finding[] = [];
    const scan = scanCalls(
      ctx.root,
      (code) => code.includes(pkg),
      (call, { id, file, label }) => {
        if (call.from !== pkg || call.method || !targets.has(call.name)) return;
        if (findings.length >= 96) return false;
        const result = sameInstallation(call.importFile ?? file)
          ? inspect(call)
          : {
              status: "skip" as const,
              detail:
                "Different SLO installation. Check from its own project root.",
            };
        findings.push({
          id,
          label: label.slice(-76) + " " + call.name,
          ...result,
        });
      },
      ctx.signal,
      {
        followImports: true,
        optionsArguments: new Map([
          [JSON.stringify([pkg, "sloReleaseGate"]), 1],
        ]),
      },
    );
    if (
      scan.truncated ||
      scan.skipped ||
      scan.configIssues ||
      scan.presetWarning ||
      findings.length >= 96
    )
      findings.push({
        id: "partial",
        label: "SLO discovery",
        status: "warn",
        detail:
          "Scan may be incomplete. Check source size, syntax and import aliases.",
      });
    if (!findings.length && ctx.scope !== "quick")
      findings.push({
        id: "wiring",
        label: "SLO wiring",
        status: "skip",
        detail: "No supported SLO calls found.",
      });
    return findings;
  },
};
export default provider;
