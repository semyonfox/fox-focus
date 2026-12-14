#!/usr/bin/env bash
set -euo pipefail

THRESHOLD=5
FAIL_ON_REGRESSION=0
POSITIONAL=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --threshold)
      if [ "$#" -lt 2 ]; then
        echo "Error: --threshold requires a percentage value" >&2
        exit 2
      fi
      THRESHOLD="$2"
      shift 2
      ;;
    --threshold=*)
      THRESHOLD="${1#--threshold=}"
      shift
      ;;
    --fail-on-regression)
      FAIL_ON_REGRESSION=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--threshold <pct>] [--fail-on-regression] <baseline.json> <candidate.json>" >&2
      exit 0
      ;;
    --*)
      echo "Error: unknown option: $1" >&2
      exit 2
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

if [ "${#POSITIONAL[@]}" -ne 2 ]; then
  echo "Usage: $0 [--threshold <pct>] [--fail-on-regression] <baseline.json> <candidate.json>" >&2
  exit 2
fi

BASELINE="${POSITIONAL[0]}"
CANDIDATE="${POSITIONAL[1]}"

node -e '
const fs = require("node:fs");
const [basePath, candPath, thresholdRaw, failRaw] = process.argv.slice(1);
const threshold = Number(thresholdRaw);
if (!Number.isFinite(threshold) || threshold < 0) {
  console.error(`Invalid --threshold: ${thresholdRaw}`);
  process.exit(2);
}
const failOnRegression = failRaw === "1";
const base = JSON.parse(fs.readFileSync(basePath, "utf8"));
const cand = JSON.parse(fs.readFileSync(candPath, "utf8"));

const metaLabel = (r) => {
  const parts = [r.commit || "unknown"];
  if (r.branch) parts.push(r.branch);
  if (r.dirty) parts.push("dirty");
  if (r.variant) parts.push(`variant=${r.variant}`);
  return `${parts.join(" ")} @ ${r.timestamp || "unknown"}`;
};

console.log(`Comparing baseline (${metaLabel(base)}) -> candidate (${metaLabel(cand)})`);

let loaded = false;
for (const [name, run] of [["baseline", base], ["candidate", cand]]) {
  const h = run.host;
  if (!h) {
    loaded = true;
    console.log(`warning: ${name} has no host load record, so mean/p50/p95 timings may reflect other work on the machine`);
  } else if (Math.max(h.load1_start, h.load1_end) > h.cores) {
    loaded = true;
    console.log(`warning: ${name} ran with load ${Math.max(h.load1_start, h.load1_end)} on ${h.cores} cores; auto-comparing timed scenarios on min_ms and load-independent metrics`);
  }
}

const HIGHER_IS_BETTER = new Set([
  "stamp_kept",
  "hit_304",
  "ops_per_sec",
  "rps",
  "throughput",
  "hit_rate",
  "cache_hit_rate",
  "score",
]);
const INFO_ONLY = new Set(["n", "file_count"]);
const NOISY_WHEN_LOADED = new Set(["mean_ms", "p50_ms", "p95_ms", "max_ms"]);

function metricDirection(metric) {
  if (INFO_ONLY.has(metric)) return "info";
  if (HIGHER_IS_BETTER.has(metric)) return "higher";
  if ((metric.endsWith("_per_sec") || metric.endsWith("_rate") || metric.endsWith("_ratio")) &&
      !metric.includes("error") && !metric.includes("miss") && !metric.includes("fail")) {
    return "higher";
  }
  return "lower";
}

console.log("=".repeat(114));
console.log(
  "Scenario.Metric".padEnd(48) +
  "Baseline".padStart(12) +
  "Candidate".padStart(12) +
  "Delta".padStart(12) +
  "Change".padStart(12) +
  "Status".padStart(12)
);
console.log("-".repeat(114));

const allScenarios = new Set([
  ...Object.keys(base.scenarios || {}),
  ...Object.keys(cand.scenarios || {}),
]);

const regressions = [];
let improvements = 0;

for (const scenario of allScenarios) {
  const bMetrics = (base.scenarios && base.scenarios[scenario]) || {};
  const cMetrics = (cand.scenarios && cand.scenarios[scenario]) || {};
  const allMetrics = new Set([...Object.keys(bMetrics), ...Object.keys(cMetrics)]);
  const hasMinMs = typeof bMetrics.min_ms === "number" && typeof cMetrics.min_ms === "number";

  for (const metric of allMetrics) {
    const bv = bMetrics[metric];
    const cv = cMetrics[metric];
    const label = `${scenario}.${metric}`;
    const fmt = (v) => v === undefined ? "n/a" : (Number.isInteger(v) ? String(v) : v.toFixed(2));
    let deltaStr = "n/a";
    let pctStr = "n/a";
    let status = "ok";
    const dir = metricDirection(metric);
    const skipForLoad = loaded && hasMinMs && NOISY_WHEN_LOADED.has(metric);

    if (typeof bv === "number" && typeof cv === "number") {
      const delta = cv - bv;
      deltaStr = (delta >= 0 ? "+" : "") + fmt(delta);
      let pct = null;
      if (bv !== 0) {
        pct = ((cv - bv) / bv) * 100;
        pctStr = `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
      } else {
        pctStr = delta === 0 ? "0.0%" : "inf";
      }

      if (dir === "info" || skipForLoad) {
        status = skipForLoad ? "load-skip" : "info";
      } else if (dir === "higher") {
        const regressed = (pct !== null && pct < -threshold) || (bv === 0 && delta < 0);
        const improved = (pct !== null && pct > threshold) || (bv === 0 && delta > 0);
        if (regressed) {
          status = "REGR";
          regressions.push({ label, bv, cv, pctStr });
        } else if (improved) {
          status = "IMPR";
          improvements += 1;
        }
      } else {
        const regressed = (pct !== null && pct > threshold) || (bv === 0 && delta > 0);
        const improved = (pct !== null && pct < -threshold) || (bv === 0 && delta < 0);
        if (regressed) {
          status = "REGR";
          regressions.push({ label, bv, cv, pctStr });
        } else if (improved) {
          status = "IMPR";
          improvements += 1;
        }
      }
    } else {
      status = "info";
    }

    console.log(
      label.padEnd(48) +
      fmt(bv).padStart(12) +
      fmt(cv).padStart(12) +
      deltaStr.padStart(12) +
      pctStr.padStart(12) +
      status.padStart(12)
    );
  }
}

console.log("=".repeat(114));
console.log(
  `Summary: ${regressions.length} regression(s), ${improvements} improvement(s) ` +
  `(threshold: ${threshold}%, mode: ${loaded ? "loaded/min_ms+load-independent" : "full"})`
);
if (regressions.length > 0) {
  for (const r of regressions) {
    console.log(`  REGR ${r.label}: ${r.bv} -> ${r.cv} (${r.pctStr})`);
  }
  if (failOnRegression) process.exit(1);
}
' "$BASELINE" "$CANDIDATE" "$THRESHOLD" "$FAIL_ON_REGRESSION"
