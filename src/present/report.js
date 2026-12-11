// The Atlas Care result envelope, and its plain-English rendering.
//
// The four status words
// carry the same meanings they do there:
//
//   success  - the complete health picture was captured within bounds
//   partial  - some of it was captured; what is missing is named
//   failed   - nothing usable could be captured
//   blocked  - the caller is not permitted to inspect this device
//
// `authority.complete` starts false and is only ever flipped true on the
// complete path, so a partial capture cannot be mistaken for a whole one.
//
// The rendering rules are the product. Findings are rendered as OBSERVATIONS,
// never diagnoses: the section is called "What Atlas found", the contributor
// list is called "Largest current consumers", and nothing anywhere says "this
// is why your computer is slow". Atlas Care can prove what a machine is doing.
// It cannot prove what made a person feel it was slow, and the language is not
// allowed to blur that.

import { redactProcess } from "../collect/privacy.js";
import { deriveFindings, assessOverall } from "../assess/health.js";
import { groupByCategory, topConsumers, displayName, CATEGORY_LABELS } from "../assess/classify.js";

const GB = 1024 ** 3;
const SUMMARY_LIMIT = 500;

const gb = (bytes) => (typeof bytes === "number" ? `${(bytes / GB).toFixed(1)} GB` : "unknown");
const pct = (value) => (typeof value === "number" ? `${value.toFixed(0)}%` : "unknown");

function envelope(status, summary, artifacts = {}, nextActions = []) {
  return { status, summary: String(summary).slice(0, SUMMARY_LIMIT), next_actions: nextActions, artifacts };
}

/**
 * Recommendations are derived from findings, never invented alongside them.
 *
 * Every recommendation declares its own risk and whether it needs approval, and
 * in this read-only slice `action` is always null -- there is no executor yet,
 * and a recommendation that names an action Atlas cannot perform would be a
 * promise the product does not keep. Whether a suggestion requires approval is
 * decided here, once, rather than at the point of execution, so the answer
 * cannot drift between the two.
 */
export function deriveRecommendations(findings, snapshot) {
  const recommendations = [];
  const has = (id) => findings.some((finding) => finding.id === id);

  // Keyed on the findings that indicate a REAL current constraint. Deliberately
  // NOT on memory.swap-allocated or memory.compressor-holdings: those are state
  // and history, and suggesting someone close applications because of memory
  // written to swap days ago would be the same overclaim in a new place.
  if (has("memory.low-headroom") || has("memory.active-pressure") || has("memory.pressure-reported")) {
    // The largest group is frequently `system`, and "close macOS" is not advice
    // -- it is nonsense, and acting on it would be harmful. A recommendation
    // may only ever name something the person can actually and safely act on,
    // so the system category is excluded from consideration here rather than
    // merely discouraged. Caught by dogfooding: on a real machine `system` was
    // the top group at 636 processes, and the untouched version of this rule
    // told the user to close it.
    const actionable = groupByCategory(snapshot.processes ?? []).filter(
      (group) => group.category !== "system",
    );
    const biggest = actionable[0];
    recommendations.push({
      id: "reduce-memory-demand",
      title: "Free up memory by closing something you are not using",
      rationale:
        biggest
          ? `Of the things you can safely close, ${biggest.label.toLowerCase()} is the largest group ` +
            `(${biggest.processCount} processes). Closing what you no longer need is the safest way to relieve pressure. ` +
            "macOS system processes are excluded — those are not yours to close."
          : "Closing applications you are no longer using is the safest way to relieve memory pressure.",
      risk: "requires-approval",
      requiresApproval: true,
      action: null,
    });
  }

  if (has("uptime.long")) {
    recommendations.push({
      id: "consider-restart",
      title: "Consider restarting when convenient",
      rationale:
        "A restart clears accumulated memory, orphaned helper processes and stale development servers in one step. " +
        "It is not urgent, and Atlas Care will never do it for you without asking.",
      risk: "requires-approval",
      requiresApproval: true,
      action: null,
    });
  }

  if (has("processes.long-running-dev")) {
    recommendations.push({
      id: "review-dev-processes",
      title: "Review the development processes that have been running for days",
      rationale:
        "Atlas Care can tell you they are old. It cannot tell whether you still need them, so this is a review " +
        "suggestion rather than a cleanup action.",
      risk: "requires-approval",
      requiresApproval: true,
      action: null,
    });
  }

  // Nothing measurably wrong, but the person asked because something felt
  // wrong. Saying "you're fine" and stopping would be dismissive and would also
  // be overclaiming -- one short sample cannot rule out intermittent pressure.
  // Naming the next diagnostic step is the honest response.
  const foundNothingActionable = !findings.some(
    (item) => item.severity === "attention" || item.severity === "degraded",
  );
  if (foundNothingActionable) {
    const sampled = snapshot?.activity?.determined === true;
    recommendations.push({
      id: "sample-during-slowness",
      title: "If it feels slow again, measure it while it is happening",
      rationale: sampled
        ? "Nothing measurable was wrong during this check, and a few seconds of sampling cannot rule out " +
          "pressure that comes and goes. Running Atlas Care at the moment the Mac feels slow is what would " +
          "catch it -- the activity rates are the part that would differ."
        : "Memory activity was not sampled this time, so whether the Mac is under pressure right now was " +
          "not established. Running Atlas Care without --no-sample answers that question.",
      risk: "read-only",
      requiresApproval: false,
      action: null,
    });
  }

  if (has("storage.low-space")) {
    recommendations.push({
      id: "reclaim-disk",
      title: "Reclaim disk space",
      rationale: "macOS needs free space for swap and temporary files. Atlas Care does not delete anything on its own.",
      risk: "requires-approval",
      requiresApproval: true,
      action: null,
    });
  }

  return recommendations;
}

/** Build the full Atlas Care envelope from a captured snapshot. */
export function buildCareReport(snapshot) {
  const authority = {
    complete: false,
    device: "local",
    source: "macos-system-probes",
    capturedAt: snapshot?.capturedAt ?? null,
  };

  if (!snapshot || (snapshot.memory?.totalBytes === null && snapshot.storage?.totalBytes === null)) {
    return envelope(
      "failed",
      "Atlas Care could not read this Mac's system state, so it has nothing to report. No health assessment is being inferred from any other source.",
      { care: { authority: { ...authority, reason: "no system probe returned usable data" }, health: null } },
    );
  }

  const findings = deriveFindings(snapshot);
  const overall = assessOverall(findings, snapshot);
  const recommendations = deriveRecommendations(findings, snapshot);
  const groups = groupByCategory(snapshot.processes ?? []);
  const consumers = topConsumers(snapshot.processes ?? [], 8);

  const care = {
    authority,
    health: {
      overall,
      device: snapshot.device,
      resources: { memory: snapshot.memory, cpu: snapshot.cpu, storage: snapshot.storage },
      activity: snapshot.activity ?? { determined: false, reason: "no activity sample was taken" },
      // Bounded by construction. groupByCategory carries each group's full
      // process list, which is useful internally and is 798 entries on a real
      // machine -- embedding it made the envelope 291 KB. The per-process
      // detail a consumer actually needs is already in `topProcesses`, so the
      // contributor summary keeps only the aggregate.
      topContributors: groups.slice(0, 5).map(({ processes, ...group }) => group),
      topProcesses: consumers.map((row) => ({
        ...redactProcess(row, row.category),
        ppid: row.ppid,
        cpuPercent: row.cpuPercent,
      })),
      findings,
      recommendations,
    },
    unavailable: snapshot.unavailable ?? [],
  };

  // Partial when any probe failed or the capture overran -- an incomplete
  // picture is never presented as a whole one.
  const incomplete = (snapshot.unavailable ?? []).length > 0 || snapshot.captureWithinBudget === false;
  if (incomplete) {
    const missing = (snapshot.unavailable ?? []).map((entry) => entry.probe).join(", ") || "the full capture";
    care.authority.reason = `could not read: ${missing}`;
    return envelope(
      "partial",
      `System health for this Mac is incomplete (${overall} based on what could be read). Not measured: ${missing}.`,
      { care },
      ["Re-run Atlas Care; if a probe keeps failing, that itself is worth investigating."],
    );
  }

  care.authority.complete = true;
  return envelope("success", summarize(overall, findings, snapshot), { care });
}

function summarize(overall, findings, snapshot) {
  const top = findings[0];
  const device = snapshot.device ?? {};
  const machine = [device.cpuModel, device.memTotalBytes ? gb(device.memTotalBytes) : null]
    .filter(Boolean)
    .join(", ");
  const lead =
    overall === "HEALTHY"
      ? "Nothing needs attention right now."
      : top
        ? `Most notable: ${top.title.toLowerCase()}.`
        : "";
  return `System health is ${overall}${machine ? ` on this ${machine} Mac` : ""}. ${lead}`.trim();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const STATUS_LINE = {
  HEALTHY: "HEALTHY   — nothing needs your attention",
  ATTENTION: "ATTENTION — worth knowing about, nothing is broken",
  DEGRADED: "DEGRADED  — something is measurably constrained",
  UNKNOWN: "UNKNOWN   — not enough could be measured to say",
};

/**
 * Plain-text rendering. Calm and factual by design: no colour, no bars, no
 * exclamation marks, no urgency. A person should be able to read this and feel
 * informed rather than alarmed -- and should be able to check every claim,
 * which is why every finding prints its own evidence.
 */
export function renderText(report) {
  const care = report.artifacts?.care;
  if (!care?.health) {
    return ["ATLAS CARE", "", report.summary, ""].join("\n");
  }
  const { health } = care;
  const lines = [];
  const push = (text = "") => lines.push(text);

  push("ATLAS CARE — SYSTEM HEALTH");
  push("=".repeat(60));
  push();

  const device = health.device ?? {};
  const osLabel = [device.os?.name, device.os?.version].filter(Boolean).join(" ");
  push(`DEVICE   ${[device.cpuModel, osLabel].filter(Boolean).join("  ·  ") || "unknown"}`);
  if (device.memTotalBytes || device.cpuCount || device.uptimeSeconds !== null) {
    const parts = [];
    if (device.memTotalBytes) parts.push(`${gb(device.memTotalBytes)} memory`);
    if (device.cpuCount) parts.push(`${device.cpuCount} cores`);
    if (device.uptimeSeconds !== null) parts.push(`up ${Math.floor(device.uptimeSeconds / 86400)} days`);
    push(`         ${parts.join("  ·  ")}`);
  }
  push();
  push(`STATUS   ${STATUS_LINE[health.overall] ?? health.overall}`);
  push();

  // --- what is happening ---
  push("WHAT ATLAS FOUND");
  push("-".repeat(60));
  if (health.findings.length === 0) {
    push("  No findings. Every metric Atlas Care checked was within normal range.");
  }
  for (const finding of health.findings) {
    const tag = { degraded: "[degraded]", attention: "[attention]", info: "[note]" }[finding.severity];
    push(`  ${tag} ${finding.title}`);
    if (finding.detail) {
      for (const line of wrap(finding.detail, 56)) push(`      ${line}`);
    }
    const evidence = finding.evidence
      .map((item) => `${item.label}: ${item.value}${item.unit ? ` ${item.unit}` : ""}`)
      .join("  ·  ");
    if (evidence) push(`      evidence — ${evidence}`);
    if (finding.confidence === "indicative") {
      push("      (consistent with this condition; not proof of it)");
    }
    push();
  }

  // --- contributors ---
  push("LARGEST CURRENT CONSUMERS");
  push("-".repeat(60));
  push("  These are what is using the most memory right now. That is not the");
  push("  same as saying they are the cause of any slowness.");
  push();
  for (const group of health.topContributors) {
    const bound = group.sharedPagesMayBeDoubleCounted ? " (see note)" : "";
    push(
      `  ${group.label.padEnd(22)} ${gb(group.summedRssBytes).padStart(9)}${bound}  ` +
        `${group.processCount} process${group.processCount === 1 ? "" : "es"}`,
    );
  }
  if (health.topContributors.length > 0) {
    push();
    for (const line of wrap(
      "Note on these numbers: this is resident memory — pages mapped right now — added up across " +
        "processes. It is NOT an upper bound on real usage. It counts pages shared between processes " +
        "once for each process, which inflates a multi-process total; and it cannot see compressed " +
        "memory at all, which is charged to a process but is not resident. So it can differ from what " +
        "an application is actually charged for in either direction.",
      58,
    )) {
      push(`  ${line}`);
    }
    push();
    for (const line of wrap("Run `atlas-care --apps` for per-application footprint, which is the figure Activity Monitor shows.", 58)) {
      push(`  ${line}`);
    }
  }
  push();

  // --- snapshot ---
  push("RESOURCE SNAPSHOT");
  push("-".repeat(60));
  const memory = health.resources.memory ?? {};
  const cpu = health.resources.cpu ?? {};
  const storage = health.resources.storage ?? {};
  push(`  Memory installed     ${gb(memory.totalBytes)}`);
  push(`  Immediately free     ${gb(memory.freeBytes)}`);
  if (memory.compressedDataBytes !== null) {
    push(`  Held compressed      ${gb(memory.compressedDataBytes)} stored in ${gb(memory.compressorOccupiedBytes)} of RAM` +
      (memory.compressionRatio ? `  (${memory.compressionRatio}x)` : ""));
  }
  push(`  Swap in use          ${gb(memory.swap?.usedBytes)}${memory.swap?.totalBytes ? ` of ${gb(memory.swap.totalBytes)}` : ""}`);
  if (cpu.loadAverage?.five !== null && cpu.cpuCount) {
    push(`  CPU load (5 min)     ${cpu.loadAverage.five} across ${cpu.cpuCount} cores  (${pct((cpu.loadAverage.five / cpu.cpuCount) * 100)} of capacity)`);
  }
  push(`  Disk available       ${gb(storage.availableBytes)}${storage.totalBytes ? ` of ${gb(storage.totalBytes)}` : ""}`);
  push();

  // The distinction the whole assessment now turns on.
  push("MEMORY PRESSURE — IS IT HAPPENING NOW?");
  push("-".repeat(60));
  const pressure = memory.pressureLevel ?? { determined: false };
  push(`  macOS's own verdict  ${pressure.determined ? pressure.label : "could not be read"}`);
  const activity = health.activity ?? { determined: false };
  if (!activity.determined) {
    push(`  Measured activity    not sampled (${activity.reason ?? "unknown"})`);
  } else {
    const rates = activity.rates ?? {};
    push(`  Measured over        ${Math.round((activity.windowMs ?? 0) / 100) / 10}s`);
    push(`    swap-ins           ${rates.swapIn ?? "unknown"} pages/s`);
    push(`    swap-outs          ${rates.swapOut ?? "unknown"} pages/s`);
    push(`    compressions       ${rates.compressions ?? "unknown"} pages/s`);
    push(`    page-outs          ${rates.pageOuts ?? "unknown"} pages/s`);
    if (activity.quiet) {
      for (const line of wrap(
        "No swapping and no significant compression were happening during the sample. Memory that is " +
          "already in swap or already compressed is accumulated history, not something the machine is doing now.",
        56,
      )) push(`  ${line}`);
    }
  }
  push();

  // --- processes ---
  push("TOP PROCESSES BY MEMORY");
  push("-".repeat(60));
  for (const process of health.topProcesses) {
    push(
      `  ${gb(process.rssBytes).padStart(9)}  ${String(CATEGORY_LABELS[process.category] ?? process.category).padEnd(20)} ${process.name}`,
    );
  }
  push();

  // --- recommendations ---
  push("RECOMMENDED ACTIONS");
  push("-".repeat(60));
  if (health.recommendations.length === 0) {
    push("  None. Nothing Atlas Care measured suggests an action is needed.");
  }
  for (const recommendation of health.recommendations) {
    push(`  • ${recommendation.title}`);
    for (const line of wrap(recommendation.rationale, 56)) push(`      ${line}`);
    push(
      recommendation.requiresApproval
        ? "      Atlas will not do this on its own — it needs your approval."
        : "      This is read-only: running it again changes nothing.",
    );
    push();
  }

  if ((care.unavailable ?? []).length > 0) {
    push("NOT MEASURED");
    push("-".repeat(60));
    for (const entry of care.unavailable) push(`  ${entry.probe}: ${entry.reason}`);
    push();
  }

  push("-".repeat(60));
  push("Atlas Care read this machine's own system counters. It changed nothing.");
  return lines.join("\n");
}

/** Minimal greedy word wrap -- keeps the report readable in a terminal. */
export function wrap(text, width) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    if (line && (line + " " + word).length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export { displayName };
