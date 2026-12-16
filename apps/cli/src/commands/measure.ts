import {
  DEFAULT_WORKSPACE,
  configDir,
  getLedger,
  loadConfig,
  shouldSendTelemetry,
  benchmarkUrl,
  parseBenchmarkAggregate,
  readBenchmarkJson,
  workspaceNameForHome,
  type BenchmarkAggregate,
} from "@oneshot-gtm/core";
import type { CallTechniqueArmStats, CallTechniqueMeasureView } from "@oneshot-gtm/shared-types";
import { emitJson, header, note, setJsonMode, warn } from "../output.ts";

export { benchmarkUrl, parseBenchmarkAggregate } from "@oneshot-gtm/core";
export type { BenchmarkAggregate, BenchmarkMetrics } from "@oneshot-gtm/core";

type BenchmarkStatus = "ok" | "opted-out" | "unavailable";
const BENCHMARK_TIMEOUT_MS = 10000;

function renderMetric(label: string, local: string, cohort: string): void {
  note(`  ${label.padEnd(20)} ${local.padStart(10)}   cohort ${cohort.padStart(10)}`);
}

function renderBenchmark(aggregate: BenchmarkAggregate): void {
  header("measure · benchmark");
  note(`Your install vs ${aggregate.cohortSize.toLocaleString()} opted-in installs\n`);
  renderMetric(
    "commands run",
    aggregate.local.commandsRun.toLocaleString(),
    aggregate.cohort.commandsRun.toLocaleString(),
  );
  renderMetric(
    "success rate",
    `${(aggregate.local.successRate * 100).toFixed(1)}%`,
    `${(aggregate.cohort.successRate * 100).toFixed(1)}%`,
  );
  renderMetric(
    "median duration",
    `${Math.round(aggregate.local.medianDurationMs)} ms`,
    `${Math.round(aggregate.cohort.medianDurationMs)} ms`,
  );
}

function emitBenchmarkJson(status: BenchmarkStatus, aggregate?: BenchmarkAggregate): void {
  emitJson({
    command: "measure benchmark",
    status,
    ...(aggregate ? aggregate : {}),
  });
}

export async function commandMeasureBenchmark(
  opts: { json?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (opts.json) setJsonMode(true);
  const cfg = loadConfig();

  if (!shouldSendTelemetry(cfg, env)) {
    if (opts.json) emitBenchmarkJson("opted-out");
    else {
      header("measure · benchmark");
      note(
        "Telemetry sharing is disabled, so this install is not included in the opt-in cohort. Enable it with `oneshot-gtm config telemetry on` to view benchmarks.",
      );
    }
    return;
  }

  const endpoint = benchmarkUrl(env);
  let aggregate: BenchmarkAggregate | null = null;
  try {
    if (endpoint && cfg.clientId) {
      const url = new URL(endpoint);
      url.searchParams.set("anonymous_machine_id", cfg.clientId);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), BENCHMARK_TIMEOUT_MS);
      try {
        const response = await fetch(url, {
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
        if (response.ok) aggregate = parseBenchmarkAggregate(await readBenchmarkJson(response));
      } finally {
        clearTimeout(timeoutId);
      }
    }
  } catch {
    // The comparison is informational; a bad aggregate must not crash the CLI.
  }

  if (!aggregate) {
    if (opts.json) emitBenchmarkJson("unavailable");
    else {
      header("measure · benchmark");
      warn("Benchmark data is unavailable. The cohort may still be warming up; try again later.");
    }
    return;
  }

  if (opts.json) emitBenchmarkJson("ok", aggregate);
  else renderBenchmark(aggregate);
}

const pct = (r: number | null): string => (r === null ? "—" : `${(r * 100).toFixed(1)}%`);

function formatDuration(sec: number | null, known: number): string {
  if (sec === null || known === 0) return "—";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function renderArmLine(r: CallTechniqueArmStats): void {
  const pos = r.reached > 0 ? `${r.positive}/${r.reached} (${pct(r.positiveRate)})` : "—";
  const booked = r.reached > 0 ? `${r.meetings}/${r.reached} (${pct(r.meetingRate)})` : "—";
  const dpb = r.dialsPerMeeting !== null ? r.dialsPerMeeting.toFixed(1) : "—";
  const talk = formatDuration(r.medianReachedDurationSec, r.durationKnown);
  note(
    `  ${r.label.padEnd(20)} dials ${String(r.dials).padStart(4)}  icp ${String(r.reached).padStart(4)}  pos ${pos.padStart(15)}  booked ${booked.padStart(15)}  dials/book ${dpb.padStart(5)}  talk ${talk.padStart(5)}`,
  );
}

export async function commandMeasureCalls(
  opts: { sinceDays?: number; play?: string; json?: boolean } = {},
): Promise<void> {
  if (opts.json) setJsonMode(true);
  if (opts.sinceDays != null && (!Number.isFinite(opts.sinceDays) || opts.sinceDays <= 0)) {
    throw new Error("sinceDays must be a positive number");
  }
  let sinceIso: string | undefined;
  if (opts.sinceDays != null) {
    const sinceDate = new Date(Date.now() - opts.sinceDays * 24 * 3600 * 1000);
    if (!Number.isFinite(sinceDate.getTime())) {
      throw new Error("sinceDays is out of range");
    }
    sinceIso = sinceDate.toISOString();
  }
  const playName = opts.play?.trim() || undefined;
  const stats = getLedger().callTechniqueStats({
    ...(sinceIso ? { sinceIso } : {}),
    ...(playName ? { playName } : {}),
  });
  let workspace = DEFAULT_WORKSPACE;
  try {
    workspace = workspaceNameForHome(configDir()) ?? DEFAULT_WORKSPACE;
  } catch {
    // Fallback to default label if registry cannot be read.
  }
  const view: CallTechniqueMeasureView = {
    workspace,
    plays: stats.plays,
    total: stats.total,
    arms: stats.arms,
  };
  if (opts.json) {
    await emitJson({ command: "measure calls", ...view });
    return;
  }
  header(`measure · calls · ${view.workspace}`);
  if (view.total.dials === 0) {
    note("No logged calls in this window.");
    return;
  }
  if (view.arms.length > 1) renderArmLine(view.total);
  for (const arm of view.arms) renderArmLine(arm);
}
