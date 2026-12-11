// Health assessment: measurements in, evidence-backed findings out.
//
// The hard rule here is about EPISTEMICS, not thresholds. Atlas Care can
// measure that memory is under pressure. It cannot measure that memory pressure
// is why the machine felt slow to a person five minutes ago. Those are
// different claims, and a tool that blurs them is the junkware this project
// exists not to be.
//
// So every finding carries:
//   - `evidence`: the actual numbers it was derived from, always
//   - `confidence`: "measured" (the value is read directly) or "indicative"
//     (the values are consistent with a condition but do not establish it)
//
// and the presentation layer is required to render findings as observations,
// never as diagnoses. `topContributors` is deliberately named for what it is --
// the largest current consumers -- and not "the cause".
//
// Thresholds are stated as named constants with their reasoning, so they can be
// argued with. An unexplained magic number in a health tool is a liability.

const GB = 1024 ** 3;

export const THRESHOLDS = Object.freeze({
  // Swap holding data is worth MENTIONING, never worth a severity on its own --
  // it is cumulative over uptime and says nothing about now.
  swapNoteworthyBytes: 1 * GB,
  // Headroom is measured against RECLAIMABLE memory (free + inactive +
  // speculative + purgeable), never against "immediately free". On a healthy
  // Mac free memory is routinely near zero by design.
  reclaimableAttentionFraction: 0.1,
  reclaimableDegradedFraction: 0.05,
  // Storage: proportion first, then an absolute floor, because 10% of a 4TB
  // disk is fine and 10% of a 128GB disk is not.
  diskAttentionFraction: 0.15,
  diskDegradedFraction: 0.07,
  diskDegradedAbsoluteBytes: 10 * GB,
  // Load per core. Above 1.0 the run queue is longer than the CPU can serve.
  loadPerCoreAttention: 1.0,
  loadPerCoreDegraded: 2.0,
  // Long uptime does not itself cause slowness, but it is how leaked memory,
  // stale servers and orphaned helpers accumulate. Reported as context only.
  uptimeNoteworthySeconds: 7 * 86400,
  // A dev process older than this is very likely forgotten rather than in use.
  staleProcessSeconds: 3 * 86400,
});

export const SEVERITY = Object.freeze({ INFO: "info", ATTENTION: "attention", DEGRADED: "degraded" });

const SEVERITY_RANK = { info: 0, attention: 1, degraded: 2 };

function finding({ id, severity, title, detail, evidence, confidence }) {
  return { id, severity, title, detail, evidence, confidence };
}

function evidenceItem(label, value, unit) {
  return { label, value, unit };
}

const bytesToGb = (bytes) => Number((bytes / GB).toFixed(2));

/**
 * Derive findings from a snapshot.
 *
 * A metric that is null produces NO finding. Absence of evidence never becomes
 * evidence of health -- what it becomes is an entry in the snapshot's
 * `unavailable` list, which the presentation layer states out loud.
 */
export function deriveFindings(snapshot) {
  const findings = [];
  const { memory, storage, cpu, device, processes } = snapshot;

  // --- memory ------------------------------------------------------------
  //
  // THE CORRECTION THAT DEFINES THIS SECTION (2026-08-29).
  //
  // The first version reported DEGRADED from three signals -- little free RAM,
  // non-zero swap, and a large compressor. On a real machine all three were
  // true while macOS's own pressure level said `normal` and a five-second
  // sample measured zero compressions, zero pageouts and zero swap traffic.
  // Every one of those three is STATE or HISTORY; none is evidence of what the
  // machine is doing now.
  //
  // The rule that follows: only the kernel's pressure verdict and measured
  // ACTIVITY RATES may raise severity. State and history may inform, and are
  // reported as `info` with their meaning spelled out, but they can never on
  // their own make a machine ATTENTION or DEGRADED.
  const pressure = memory?.pressureLevel ?? { determined: false };
  const activity = snapshot.activity ?? { determined: false };

  // 1. macOS's own verdict outranks everything.
  if (pressure.determined && pressure.code >= 2) {
    findings.push(
      finding({
        id: "memory.pressure-reported",
        severity: pressure.code >= 4 ? SEVERITY.DEGRADED : SEVERITY.ATTENTION,
        title: `macOS reports memory pressure as ${pressure.label}`,
        detail: "This is macOS's own assessment, not an inference drawn from other numbers.",
        evidence: [evidenceItem("Pressure level", pressure.label, "")],
        confidence: "measured",
      }),
    );
  }

  // 2. Measured activity. This is the only other thing that may raise severity.
  if (activity.determined && (activity.activeSwapping || activity.heavyCompression)) {
    const rates = activity.rates ?? {};
    findings.push(
      finding({
        id: "memory.active-pressure",
        severity: activity.activeSwapping ? SEVERITY.DEGRADED : SEVERITY.ATTENTION,
        title: activity.activeSwapping
          ? "The system is actively moving memory to and from disk right now"
          : "The system is compressing memory heavily right now",
        detail:
          "This was measured as a rate of change over a short sampling window, not inferred from " +
          "accumulated totals, so it describes what the machine is doing now.",
        evidence: [
          rates.swapIn !== null && rates.swapIn !== undefined ? evidenceItem("Swap-ins", rates.swapIn, "pages/s") : null,
          rates.swapOut !== null && rates.swapOut !== undefined ? evidenceItem("Swap-outs", rates.swapOut, "pages/s") : null,
          rates.compressions !== null && rates.compressions !== undefined
            ? evidenceItem("Compressions", rates.compressions, "pages/s")
            : null,
          evidenceItem("Sampling window", Math.round((activity.windowMs ?? 0) / 100) / 10, "s"),
        ].filter(Boolean),
        confidence: "measured",
      }),
    );
  }

  // 3. Genuinely low headroom -- measured against RECLAIMABLE memory, not
  //    "immediately free". macOS keeps pages inactive and file-backed on
  //    purpose, so near-zero free memory is normal and is not a fault.
  if (memory?.reclaimableBytes !== null && memory?.totalBytes) {
    const fraction = memory.reclaimableBytes / memory.totalBytes;
    if (fraction <= THRESHOLDS.reclaimableAttentionFraction) {
      findings.push(
        finding({
          id: "memory.low-headroom",
          severity:
            fraction <= THRESHOLDS.reclaimableDegradedFraction ? SEVERITY.DEGRADED : SEVERITY.ATTENTION,
          title: "There is little memory left to hand out",
          detail:
            "This counts memory macOS could reclaim without swapping -- free, inactive, speculative and " +
            "purgeable pages together, not just the 'free' figure.",
          evidence: [
            evidenceItem("Reclaimable", bytesToGb(memory.reclaimableBytes), "GB"),
            evidenceItem("Installed", bytesToGb(memory.totalBytes), "GB"),
            evidenceItem("Reclaimable share", Number((fraction * 100).toFixed(1)), "%"),
          ],
          confidence: "measured",
        }),
      );
    }
  }

  // 4. STATE AND HISTORY -- context only, never severity.
  const swapUsed = memory?.swap?.usedBytes ?? null;
  if (swapUsed !== null && swapUsed >= THRESHOLDS.swapNoteworthyBytes) {
    findings.push(
      finding({
        id: "memory.swap-allocated",
        severity: SEVERITY.INFO,
        title: "Some memory has been written to swap at some point",
        detail:
          "This is how much swap space currently holds data, accumulated over the machine's whole uptime. " +
          "It does not mean the Mac is swapping now" +
          (activity.determined && !activity.activeSwapping
            ? " -- and it is not, because no swap traffic was measured during the sampling window."
            : ".") +
          " Pages written days ago can sit in swap indefinitely without ever being read back.",
        evidence: [
          evidenceItem("Swap holding data", bytesToGb(swapUsed), "GB"),
          memory.swap.totalBytes !== null ? evidenceItem("Swap allocated", bytesToGb(memory.swap.totalBytes), "GB") : null,
        ].filter(Boolean),
        confidence: "measured",
      }),
    );
  }

  if (memory?.compressionRatio !== null && memory?.compressorOccupiedBytes !== null) {
    findings.push(
      finding({
        id: "memory.compressor-holdings",
        severity: SEVERITY.INFO,
        title: "The memory compressor is holding a significant amount of data",
        detail:
          "This describes how much the compressor currently holds and how well it is compressing it. " +
          "It is a level, not a rate" +
          (activity.determined && !activity.heavyCompression
            ? ", and no significant compression activity was measured during the sampling window."
            : ".") +
          " A large, effective compressor is macOS working well, not a fault.",
        evidence: [
          evidenceItem("Data held", bytesToGb(memory.compressedDataBytes), "GB"),
          evidenceItem("Physical memory used to hold it", bytesToGb(memory.compressorOccupiedBytes), "GB"),
          evidenceItem("Compression effectiveness", memory.compressionRatio, "x"),
        ],
        confidence: "measured",
      }),
    );
  }

  // --- cpu ---------------------------------------------------------------
  const load = cpu?.loadAverage?.five ?? null;
  if (load !== null && cpu?.cpuCount) {
    const perCore = load / cpu.cpuCount;
    if (perCore >= THRESHOLDS.loadPerCoreAttention) {
      findings.push(
        finding({
          id: "cpu.saturated",
          severity: perCore >= THRESHOLDS.loadPerCoreDegraded ? SEVERITY.DEGRADED : SEVERITY.ATTENTION,
          title: "More work is queued than the CPU can run at once",
          evidence: [
            evidenceItem("Load average (5 min)", load, ""),
            evidenceItem("Logical cores", cpu.cpuCount, ""),
            evidenceItem("Load per core", Number(perCore.toFixed(2)), ""),
          ],
          confidence: "measured",
        }),
      );
    }
  }

  // --- storage -----------------------------------------------------------
  if (storage?.availableBytes !== null && storage?.totalBytes) {
    const freeFraction = storage.availableBytes / storage.totalBytes;
    const degraded =
      freeFraction <= THRESHOLDS.diskDegradedFraction ||
      storage.availableBytes <= THRESHOLDS.diskDegradedAbsoluteBytes;
    if (degraded || freeFraction <= THRESHOLDS.diskAttentionFraction) {
      findings.push(
        finding({
          id: "storage.low-space",
          severity: degraded ? SEVERITY.DEGRADED : SEVERITY.ATTENTION,
          title: "Disk space is limited",
          detail: "macOS needs free disk space for swap and temporary files; running short can slow the whole system.",
          evidence: [
            evidenceItem("Available", bytesToGb(storage.availableBytes), "GB"),
            evidenceItem("Volume size", bytesToGb(storage.totalBytes), "GB"),
            evidenceItem("Free share", Number((freeFraction * 100).toFixed(1)), "%"),
          ],
          confidence: "measured",
        }),
      );
    }
  }

  // --- accumulated state --------------------------------------------------
  if (device?.uptimeSeconds !== null && device?.uptimeSeconds >= THRESHOLDS.uptimeNoteworthySeconds) {
    findings.push(
      finding({
        id: "uptime.long",
        severity: SEVERITY.INFO,
        title: "This Mac has been running for a long time without a restart",
        detail:
          "Long uptime is not a problem in itself. It is simply how forgotten processes, leaked memory and " +
          "stale development servers accumulate, so it is worth knowing alongside the numbers above.",
        evidence: [evidenceItem("Uptime", Math.floor(device.uptimeSeconds / 86400), "days")],
        confidence: "measured",
      }),
    );
  }

  const stale = (processes ?? []).filter(
    (process) =>
      typeof process.elapsedSeconds === "number" &&
      process.elapsedSeconds >= THRESHOLDS.staleProcessSeconds &&
      /node|python|wrangler|workerd|vite|webpack|esbuild|next/i.test(process.command ?? ""),
  );
  if (stale.length > 0) {
    findings.push(
      finding({
        id: "processes.long-running-dev",
        severity: SEVERITY.INFO,
        title: `${stale.length} development process${stale.length === 1 ? "" : "es"} ${stale.length === 1 ? "has" : "have"} been running for days`,
        detail:
          "These may be in active use. Atlas Care cannot tell whether you still need them, so it will not " +
          "suggest stopping any specific one without you confirming what it is.",
        evidence: stale
          .slice(0, 5)
          .map((process) =>
            evidenceItem(
              `pid ${process.pid}`,
              Number((process.elapsedSeconds / 86400).toFixed(1)),
              "days running",
            ),
          ),
        confidence: "measured",
      }),
    );
  }

  // --- contradictions -----------------------------------------------------
  //
  // When authoritative signals disagree, say so. Silently preferring one is how
  // a tool becomes unfalsifiable: the reader cannot tell that the question was
  // ever close. Surfacing the disagreement is also the honest way to admit that
  // a point-in-time capture has limits.
  if (pressure.determined && activity.determined) {
    const kernelSaysCalm = pressure.code === 1;
    const ratesSayBusy = activity.activeSwapping || activity.heavyCompression;
    if (kernelSaysCalm && ratesSayBusy) {
      findings.push(
        finding({
          id: "memory.signals-disagree",
          severity: SEVERITY.ATTENTION,
          title: "Memory signals disagree with each other",
          detail:
            "macOS reports pressure as normal, but measured activity shows the machine moving memory. " +
            "Atlas Care is reporting both rather than choosing between them. A longer sample would settle it.",
          evidence: [
            evidenceItem("macOS pressure level", pressure.label, ""),
            evidenceItem("Measured swap traffic", (activity.rates?.swapIn ?? 0) + (activity.rates?.swapOut ?? 0), "pages/s"),
          ],
          confidence: "measured",
        }),
      );
    }
  }

  return findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
}

/**
 * Overall status is the worst finding severity -- never an average.
 *
 * Averaging would let a pile of healthy metrics dilute one real problem, which
 * is precisely the failure mode that makes a health indicator worthless.
 */
export function assessOverall(findings, snapshot) {
  // If nothing could be measured, the honest answer is that we do not know.
  const measuredAnything =
    snapshot?.memory?.totalBytes !== null || snapshot?.storage?.totalBytes !== null;
  if (!measuredAnything) return "UNKNOWN";

  // If neither the kernel's verdict nor an activity sample was available, the
  // question "is this machine under memory pressure" was not answered -- and a
  // machine can feel slow for exactly that reason. Reporting HEALTHY on the
  // strength of the remaining metrics would overclaim, so an otherwise-clean
  // result is UNKNOWN instead.
  const pressureDetermined = snapshot?.memory?.pressureLevel?.determined === true;
  const activityDetermined = snapshot?.activity?.determined === true;
  const worstSeverity = findings.reduce(
    (worst, item) => (SEVERITY_RANK[item.severity] > SEVERITY_RANK[worst] ? item.severity : worst),
    SEVERITY.INFO,
  );
  if (!pressureDetermined && !activityDetermined && worstSeverity === SEVERITY.INFO) {
    return "UNKNOWN";
  }

  let worst = SEVERITY.INFO;
  for (const item of findings) {
    if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[worst]) worst = item.severity;
  }
  return { info: "HEALTHY", attention: "ATTENTION", degraded: "DEGRADED" }[worst];
}
