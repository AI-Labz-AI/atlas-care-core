// Rendering and assessment for a Slow Moment Capture.
//
// The language rules here are the product, and two of them are load-bearing:
//
//   A clean capture says "No slowdown signal was observed during this capture."
//   It must NEVER say "Nothing is wrong with your Mac."
//
// Those are different claims. The first is what was measured; the second is a
// verdict on a machine the tool watched for thirty seconds. A person who came
// to Atlas Care because their Mac felt slow deserves the first and is misled by
// the second.
//
//   A causal claim requires a measured sequence that supports it. "Large" is
//   never sufficient. Chrome being the biggest thing on the machine is true
//   every day, including every day the machine felt fine.

import { BEHAVIOUR, ACTIVITY_THRESHOLDS } from "../capture/slow-moment.js";
import { CATEGORY_LABELS } from "../assess/classify.js";
import { containsSensitive } from "../collect/privacy.js";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const SUMMARY_LIMIT = 500;

const PRESSURE_LABEL = { 1: "normal", 2: "warning", 4: "critical" };

function envelope(status, summary, artifacts = {}, nextActions = []) {
  return { status, summary: String(summary).slice(0, SUMMARY_LIMIT), next_actions: nextActions, artifacts };
}

const BEHAVIOUR_WORDS = {
  [BEHAVIOUR.CONSISTENTLY_HIGH]: "was elevated throughout",
  [BEHAVIOUR.NEWLY_ELEVATED]: "began during the capture",
  [BEHAVIOUR.BRIEF_SPIKE]: "spiked briefly",
  [BEHAVIOUR.QUIET]: "stayed quiet",
  [BEHAVIOUR.NOT_MEASURED]: "was not measured",
};

/**
 * Findings, each tied to the measured sequence that produced it.
 *
 * A finding may only assert change if the series shows change. `confidence` is
 * `measured` when a rate crossed a threshold in the data, and `indicative` when
 * the pattern is suggestive but a single window cannot establish it.
 */
export function assessCapture(summary) {
  const findings = [];
  if (!summary?.determined) return findings;

  const observed = (behaviour) => behaviour !== BEHAVIOUR.QUIET && behaviour !== BEHAVIOUR.NOT_MEASURED;

  if (observed(summary.behaviour.swapping)) {
    findings.push({
      id: "capture.swapping",
      severity: summary.behaviour.swapping === BEHAVIOUR.CONSISTENTLY_HIGH ? "degraded" : "attention",
      title: `Swap activity ${BEHAVIOUR_WORDS[summary.behaviour.swapping]}`,
      detail:
        "The system was moving memory between RAM and disk during the capture. This is measured as a rate " +
        "of change across intervals, so it describes the window itself, not accumulated history.",
      evidence: summary.series
        .filter((point) => point.swapPagesPerSecond !== null)
        .slice(0, 6)
        .map((point, index) => ({ label: `interval ${index + 1}`, value: point.swapPagesPerSecond, unit: "pages/s" })),
      confidence: "measured",
    });
  }

  if (observed(summary.behaviour.compressing)) {
    findings.push({
      id: "capture.compressing",
      severity: "attention",
      title: `Memory compression ${BEHAVIOUR_WORDS[summary.behaviour.compressing]}`,
      detail: "macOS was compressing memory to avoid swapping during the capture.",
      evidence: summary.series
        .filter((point) => point.compressionPagesPerSecond !== null)
        .slice(0, 6)
        .map((point, index) => ({ label: `interval ${index + 1}`, value: point.compressionPagesPerSecond, unit: "pages/s" })),
      confidence: "measured",
    });
  }

  // Page-outs. Classified by summarizeCapture but never assessed, so a capture
  // with 10,000 pages/s of page-out traffic and otherwise quiet counters
  // returned zero findings and claimed no slowdown signal.
  //
  // A page-out is the kernel writing a dirty page to disk to reclaim it. It is
  // a weaker signal than swap traffic -- normal file-backed writeback also
  // counts -- so sustained page-outs are ATTENTION rather than DEGRADED unless
  // something else corroborates them.
  if (observed(summary.behaviour.pagingOut)) {
    findings.push({
      id: "capture.paging-out",
      severity: "attention",
      title: `Page-out activity ${BEHAVIOUR_WORDS[summary.behaviour.pagingOut]}`,
      detail:
        "The kernel was writing memory pages out to disk during the capture. Some of this is ordinary " +
        "file writeback rather than memory pressure, so it is reported as a signal to weigh alongside the " +
        "others rather than as a fault on its own.",
      evidence: summary.series
        .filter((point) => point.pageOutPagesPerSecond !== null)
        .slice(0, 6)
        .map((point, index) => ({ label: `interval ${index + 1}`, value: point.pageOutPagesPerSecond, unit: "pages/s" })),
      confidence: "measured",
    });
  }

  // Kernel pressure. SUSTAINED pressure counts, not only a CHANGE in it.
  //
  // The original rule fired only on `changed`, so a machine reporting `critical`
  // on every single sample produced no finding at all -- and if the rate
  // counters happened to be quiet, the capture reported "No slowdown signal was
  // observed" while macOS was screaming. A constant emergency is still an
  // emergency; the change is not what makes it one.
  if (summary.pressure.determined && summary.pressure.worst >= 2) {
    const sustained = !summary.pressure.changed;
    findings.push({
      id: sustained ? "capture.pressure-sustained" : "capture.pressure-changed",
      severity: summary.pressure.worst >= 4 ? "degraded" : "attention",
      title: sustained
        ? `macOS reported memory pressure as ${PRESSURE_LABEL[summary.pressure.worst] ?? summary.pressure.worst} for the whole capture`
        : "macOS's own memory-pressure level changed during the capture",
      detail: "This is macOS's own assessment, not an inference from other numbers.",
      evidence: [
        { label: "At start", value: PRESSURE_LABEL[summary.pressure.start] ?? summary.pressure.start, unit: "" },
        { label: "At end", value: PRESSURE_LABEL[summary.pressure.end] ?? summary.pressure.end, unit: "" },
        { label: "Worst seen", value: PRESSURE_LABEL[summary.pressure.worst] ?? summary.pressure.worst, unit: "" },
      ],
      confidence: "measured",
    });
  }

  if (summary.load.determined && summary.load.start !== null && summary.load.peak !== null) {
    const rose = summary.load.peak >= summary.load.start * 1.5 && summary.load.peak - summary.load.start >= 1;
    if (rose) {
      findings.push({
        id: "capture.load-rose",
        severity: "attention",
        title: "CPU load rose during the capture",
        evidence: [
          { label: "At start", value: summary.load.start, unit: "" },
          { label: "Peak", value: summary.load.peak, unit: "" },
          { label: "At end", value: summary.load.end, unit: "" },
        ],
        confidence: "measured",
      });
    }
  }

  // A process that genuinely consumed CPU during the window. This is the one
  // process-level claim the data supports, and only because it is a measured
  // delta -- "large" would not have earned it.
  const busy = (summary.movers?.cpu ?? []).filter(
    (process) => process.percentOfOneCore >= ACTIVITY_THRESHOLDS.busyCpuPercentOfOneCore,
  );
  if (busy.length > 0) {
    findings.push({
      id: "capture.busy-processes",
      severity: "attention",
      title: `${busy.length} process${busy.length === 1 ? "" : "es"} used significant CPU during the capture`,
      detail:
        "Measured as CPU-time consumed across the window divided by the window's length. This is not the " +
        "lifetime-average figure ps reports, which cannot describe a current spike.",
      evidence: busy.slice(0, 5).map((process) => ({
        label: process.name,
        value: process.percentOfOneCore,
        unit: "% of one core",
      })),
      confidence: "measured",
    });
  }

  return findings.sort(
    (a, b) => ({ degraded: 2, attention: 1, info: 0 })[b.severity] - ({ degraded: 2, attention: 1, info: 0 })[a.severity],
  );
}

/** Build the capture envelope. */
export function buildCaptureReport(capture, summary) {
  const authority = { complete: false, device: "local", source: "macos-interval-sampling" };

  if (!summary?.determined) {
    return envelope(
      "failed",
      `The capture produced no usable measurement: ${summary?.reason ?? "no samples"}. No conclusion is being drawn from it.`,
      { capture: { authority: { ...authority, reason: summary?.reason ?? "no samples" }, summary: null } },
    );
  }

  const findings = assessCapture(summary);
  const clean = findings.length === 0;

  const artifact = {
    authority: { ...authority, complete: capture.complete },
    window: {
      requestedSeconds: summary.requestedSeconds,
      observedSeconds: summary.observedSeconds,
      intervalSeconds: summary.intervalSeconds,
      intervals: summary.intervals,
      cancelled: summary.cancelled,
      missed: summary.missed,
    },
    behaviour: summary.behaviour,
    pressure: summary.pressure,
    load: summary.load,
    movers: summary.movers,
    series: summary.series,
    findings,
  };

  if (!capture.complete) {
    const why = summary.cancelled
      ? "it was cancelled before completing"
      : summary.missed.length > 0
        ? `${summary.missed.length} sample${summary.missed.length === 1 ? "" : "s"} could not be read`
        : "not every planned sample was taken";
    return envelope(
      "partial",
      `The capture is incomplete: ${why}. What was measured is reported below; the unmeasured intervals are named and nothing is inferred to fill them.`,
      { capture: artifact },
      ["Run the capture again, ideally while the Mac actually feels slow."],
    );
  }

  return envelope(
    "success",
    clean
      ? `No slowdown signal was observed during this ${summary.observedSeconds}-second capture.`
      : `${findings.length} signal${findings.length === 1 ? "" : "s"} observed during this ${summary.observedSeconds}-second capture. Most notable: ${findings[0].title.toLowerCase()}.`,
    { capture: artifact },
    clean ? ["If the Mac feels slow at a particular moment, run the capture during it."] : [],
  );
}

/** Plain-text rendering. */
export function renderCapture(report) {
  const capture = report.artifacts?.capture;
  const lines = [];
  const push = (text = "") => lines.push(text);

  push("ATLAS CARE — SLOW MOMENT CAPTURE");
  push("=".repeat(60));
  push();

  if (!capture?.summary && !capture?.window) {
    push(report.summary);
    return lines.join("\n");
  }

  const { window: win } = capture;
  push(`WINDOW   ${win.observedSeconds}s actually observed, sampled every ${win.intervalSeconds}s (${win.intervals} intervals)`);
  if (win.requestedSeconds !== win.observedSeconds) {
    push(`         (${win.requestedSeconds}s was requested — the figure above is what was measured)`);
  }
  if (win.cancelled) push("         cancelled before completing");
  if (win.missed.length > 0) push(`         ${win.missed.length} sample(s) incomplete — listed below`);
  push();

  push("WHAT CHANGED");
  push("-".repeat(60));
  if (capture.findings.length === 0) {
    // A clean result must be scoped to what was ACTUALLY MEASURED.
    //
    // The previous version printed one blanket sentence -- "swap, compression,
    // page-outs, CPU load and macOS's own pressure level all stayed within
    // normal range" -- whenever there were no findings, including on a PARTIAL
    // capture where one of those signals was never read. The report then went
    // on to print a NOT MEASURED section listing the very signal it had just
    // called normal. Naming the measured signals individually makes that
    // contradiction impossible to express.
    const measured = namedSignalStatus(capture);
    const quiet = measured.filter((signal) => signal.state === "quiet").map((signal) => signal.label);
    const unmeasured = measured.filter((signal) => signal.state === "not-measured").map((signal) => signal.label);

    if (capture.authority.complete && unmeasured.length === 0) {
      for (const line of wrap(
        `No slowdown signal was observed during this capture. ${listOf(quiet)} all stayed within normal range for the whole window.`,
        56,
      )) push(`  ${line}`);
    } else if (quiet.length > 0) {
      for (const line of wrap(
        `No slowdown signal was observed in what could be measured. ${listOf(quiet)} stayed within normal range.`,
        56,
      )) push(`  ${line}`);
      push();
      for (const line of wrap(
        `This capture is incomplete: ${listOf(unmeasured)} ${unmeasured.length === 1 ? "was" : "were"} not measured, ` +
          "so nothing is being claimed about it.",
        56,
      )) push(`  ${line}`);
    } else {
      for (const line of wrap(
        "Nothing could be measured during this capture, so no conclusion is being drawn from it. " +
          "This is not a statement that the Mac is healthy.",
        56,
      )) push(`  ${line}`);
    }
    push();
    for (const line of wrap(
      "This says what was measured during these seconds. It is not a verdict that nothing is wrong " +
        "with the Mac — a slowdown that comes and goes will not appear unless the capture runs while it is happening.",
      56,
    )) push(`  ${line}`);
  }
  for (const finding of capture.findings) {
    const tag = { degraded: "[degraded]", attention: "[attention]", info: "[note]" }[finding.severity];
    push(`  ${tag} ${finding.title}`);
    if (finding.detail) for (const line of wrap(finding.detail, 56)) push(`      ${line}`);
    const evidence = finding.evidence
      .map((item) => `${item.label}: ${item.value}${item.unit ? ` ${item.unit}` : ""}`)
      .join("  ·  ");
    if (evidence) push(`      evidence — ${evidence}`);
    push();
  }
  push();

  push("SIGNALS THAT STAYED NORMAL");
  push("-".repeat(60));
  const quiet = Object.entries(capture.behaviour).filter(([, value]) => value === BEHAVIOUR.QUIET);
  if (quiet.length === 0) push("  (none — every measured signal showed some activity)");
  for (const [name] of quiet) push(`  ${name} — stayed quiet for the whole window`);
  if (capture.pressure.determined && !capture.pressure.changed) {
    push(`  macOS pressure level — ${PRESSURE_LABEL[capture.pressure.start] ?? capture.pressure.start} throughout, never changed`);
  }
  push();

  const notMeasured = Object.entries(capture.behaviour).filter(([, value]) => value === BEHAVIOUR.NOT_MEASURED);
  if (notMeasured.length > 0 || win.missed.length > 0) {
    push("NOT MEASURED");
    push("-".repeat(60));
    for (const [name] of notMeasured) push(`  ${name} — no usable readings`);
    for (const entry of win.missed) push(`  sample ${entry.index + 1}: ${entry.reason}`);
    push();
  }

  push("WHAT ACTUALLY USED THE MACHINE");
  push("-".repeat(60));
  if (!capture.movers.determined) {
    push(`  ${capture.movers.reason}`);
  } else {
    push(`  CPU consumed over ${capture.movers.windowSeconds}s — measured, not lifetime-average:`);
    if (capture.movers.cpu.length === 0) push("    (nothing consumed measurable CPU)");
    for (const process of capture.movers.cpu) {
      push(
        `    ${String(process.percentOfOneCore).padStart(6)}% of one core   ` +
          `${String(CATEGORY_LABELS[process.category] ?? process.category).padEnd(20)} ${process.name}`,
      );
    }
    if (capture.movers.memory.length > 0) {
      push();
      push("  Memory growth during the window:");
      for (const process of capture.movers.memory.slice(0, 5)) {
        push(
          `    +${(process.grewByBytes / MB).toFixed(0).padStart(5)} MB          ` +
            `${String(CATEGORY_LABELS[process.category] ?? process.category).padEnd(20)} ${process.name}`,
        );
      }
    }
  }
  push();

  push("WHAT TO CHECK NEXT");
  push("-".repeat(60));
  for (const action of report.next_actions.length ? report.next_actions : ["Nothing further — the capture was clean."]) {
    for (const line of wrap(action, 56)) push(`  ${line}`);
  }
  push();
  push("-".repeat(60));
  push("Atlas Care sampled this machine's own counters. It changed nothing.");
  push("Process arguments were not recorded — only executable identity.");

  const text = lines.join("\n");
  // Final guard at the boundary: nothing sensitive may leave, regardless of
  // what any upstream layer did.
  return containsSensitive(text)
    ? "ATLAS CARE — SLOW MOMENT CAPTURE\n\nThe report was withheld because it failed the sensitive-content check.\nThis is a bug in Atlas Care, not a finding about your Mac."
    : text;
}

/**
 * The state of each signal the clean-capture wording is allowed to name.
 * A signal is only "quiet" when it was actually measured and found quiet.
 */
export function namedSignalStatus(capture) {
  const behaviourState = (value) => (value === BEHAVIOUR.NOT_MEASURED ? "not-measured" : value === BEHAVIOUR.QUIET ? "quiet" : "active");
  return [
    { label: "swap activity", state: behaviourState(capture.behaviour.swapping) },
    { label: "memory compression", state: behaviourState(capture.behaviour.compressing) },
    { label: "page-outs", state: behaviourState(capture.behaviour.pagingOut) },
    { label: "CPU load", state: capture.load?.determined ? "quiet" : "not-measured" },
    {
      label: "macOS's own pressure level",
      state: capture.pressure?.determined ? "quiet" : "not-measured",
    },
  ];
}

/** "a, b and c" */
export function listOf(items) {
  if (items.length === 0) return "nothing";
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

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

export { PRESSURE_LABEL };
