// The recommendation layer: what is actually worth doing about this machine.
//
// Built directly against what dogfooding Sprint 5's `--plan` revealed:
//
//   1. It recommended quitting Chrome, ChatGPT and VS Code on a machine it had
//      just assessed as HEALTHY, with every pressure rate measured at zero.
//      The only gate was a 512 MB size threshold.
//   2. Every proposal contradicted itself, explaining in its own text that
//      "a large application is not by itself evidence that anything is wrong"
//      while proposing that the user act on exactly that.
//   3. The four findings the assessment actually produced -- swap allocated,
//      compressor holdings, long uptime, long-running dev processes -- were
//      unusable by the plan, whose citable set had ZERO overlap with them.
//   4. A PARTIAL application total (a lower bound) was compared against a
//      minimum threshold and silently dropped, though its true value is higher
//      and might well have exceeded it.
//
// So: size never justifies an action. Pressure must be measured. Evidence never
// improves. And the layer is allowed to conclude that nothing is worth doing.
//
// NOTHING HERE EXECUTES. `atlasCanExecute` is false on every recommendation,
// structurally, and is asserted in tests.

import { EVIDENCE, EVIDENCE_STRENGTH, weakest, supportsAction, isPreciseTotal } from "./evidence.js";
import { confirmedFootprintBytes } from "../collect/app-memory.js";
import { assessPressure, DOMAIN_FINDINGS, PRESSURE_STATE } from "./pressure-state.js";

export { EVIDENCE, PRESSURE_STATE };

/** What Atlas Care is suggesting the person do -- or deliberately not do. */
export const STANCE = Object.freeze({
  // Evidence supports doing this now.
  ACT: "ACT",
  // Something is worth a human look, but Atlas Care cannot justify an action.
  INVESTIGATE: "INVESTIGATE",
  // Explicitly leave this alone. The point of this stance is to PREVENT
  // unnecessary optimisation, which is a real harm and the most common one.
  DO_NOT_TOUCH: "DO_NOT_TOUCH",
});

export const REVERSIBILITY = Object.freeze({
  REVERSIBLE: "reversible",
  DISRUPTIVE: "disruptive-but-recoverable",
  IRREVERSIBLE: "irreversible",
});

export const RISK_LEVEL = Object.freeze({ LOW: "low", MEDIUM: "medium", HIGH: "high" });
export const EFFORT = Object.freeze({ LOW: "low", MEDIUM: "medium", HIGH: "high" });

const REVERSIBILITY_RANK = Object.freeze({
  [REVERSIBILITY.REVERSIBLE]: 0,
  [REVERSIBILITY.DISRUPTIVE]: 1,
  [REVERSIBILITY.IRREVERSIBLE]: 2,
});
const RISK_RANK = Object.freeze({ [RISK_LEVEL.LOW]: 0, [RISK_LEVEL.MEDIUM]: 1, [RISK_LEVEL.HIGH]: 2 });
const EFFORT_RANK = Object.freeze({ [EFFORT.LOW]: 0, [EFFORT.MEDIUM]: 1, [EFFORT.HIGH]: 2 });
const SEVERITY_RANK = Object.freeze({ degraded: 3, attention: 2, info: 1 });

/**
 * Findings that constitute EVIDENCE OF PRESSURE -- an actual problem, now.
 *
 * Deliberately narrow. `memory.swap-allocated` and
 * `memory.compressor-holdings` are LEVELS accumulated over uptime, not rates,
 * and both were present on a machine measured as completely quiet. They
 * describe macOS working, not a fault, so they are not in this set.
 */
export const PRESSURE_FINDINGS = Object.freeze([
  "memory.low-headroom",
  "memory.active-pressure",
  "memory.pressure-reported",
  "cpu.saturated",
  "storage.low-space",
  "capture.swapping",
  "capture.paging-out",
  "capture.compressing",
  "capture.load-rose",
]);

/** Pressure findings specifically about memory, for memory-freeing advice. */
const MEMORY_PRESSURE_FINDINGS = Object.freeze([
  "memory.low-headroom", "memory.active-pressure", "memory.pressure-reported",
  "capture.swapping", "capture.paging-out", "capture.compressing",
]);

/**
 * Is there measured evidence of pressure right now?
 *
 * An `info` finding is not pressure. A finding describing an accumulated level
 * is not pressure. Only findings in PRESSURE_FINDINGS, at a severity above
 * informational, count.
 */
export function pressureEvidence(findings, ids = PRESSURE_FINDINGS) {
  const relevant = (findings ?? []).filter(
    (f) => ids.includes(f.id) && (SEVERITY_RANK[f.severity] ?? 0) >= SEVERITY_RANK.attention,
  );
  return {
    present: relevant.length > 0,
    findingIds: relevant.map((f) => f.id).sort(),
    severity: relevant.reduce(
      (worst, f) => ((SEVERITY_RANK[f.severity] ?? 0) > (SEVERITY_RANK[worst] ?? 0) ? f.severity : worst),
      null,
    ),
  };
}

function recommendation(fields) {
  return Object.freeze({
    ...fields,
    // STRUCTURAL, not configurable. There is no executor, and no recommendation
    // may imply otherwise.
    atlasCanExecute: false,
  });
}

/**
 * Build recommendations from trusted evidence only.
 *
 * `applicationMemory` is a Sprint 5 bounded-completion result; `findings` come
 * from the real assessment; `capture` is an optional Slow Moment summary.
 * Anything absent produces weaker evidence, never a stronger assumption.
 */
export function buildRecommendations({
  applicationMemory = null,
  findings = [],
  capture = null,
  snapshot = null,
} = {}) {
  const out = [];

  // THREE-STATE PRESSURE, per domain.
  //
  // CORRECTED after review. This previously read `pressureEvidence(findings)`,
  // which reports `present: false` for an empty findings array -- including
  // when the pressure probes failed and produced no findings BECAUSE NOTHING
  // WAS MEASURED. That unsupported absence was then rendered as "No pressure of
  // any kind was measured on this Mac" and "memory this Mac is not short of".
  const pressure = assessPressure({ snapshot, findings });
  const memoryDomain = pressure.domains.memory;
  const memoryMeasured = memoryDomain.state !== PRESSURE_STATE.NOT_MEASURED;
  const memoryPressure = {
    present: memoryDomain.state === PRESSURE_STATE.MEASURED_PRESENT,
    findingIds: memoryDomain.findingIds,
    severity: memoryDomain.severity,
  };
  const anyPressure = {
    present: pressure.anyPressurePresent,
    findingIds: pressure.findingIds,
  };
  const findingIds = new Set((findings ?? []).map((f) => f.id));

  // Materiality is measured, not assumed. With no physical-memory figure there
  // is no basis for calling anything material, and the layer says so rather
  // than picking a number.
  const physicalMemoryBytes = snapshot?.memory?.totalBytes ?? null;
  const materialityFloorBytes = Number.isFinite(physicalMemoryBytes)
    ? physicalMemoryBytes * MATERIALITY_SHARE_OF_MEMORY
    : null;
  const isMaterial = (bytes) => (materialityFloorBytes === null ? null : bytes >= materialityFloorBytes);

  // ---- APPLICATION MEMORY -------------------------------------------------
  for (const app of applicationMemory?.applications ?? []) {
    if (confirmedFootprintBytes(app) === null) {
      out.push(recommendation({
        id: `app.unavailable:${app.key}`, targetKey: app.key,
        title: `Memory reading unavailable for ${app.label}`,
        stance: STANCE.INVESTIGATE, evidenceState: EVIDENCE.UNAVAILABLE,
        observed: `Care could not confirm a memory measurement for ${app.label}.`,
        whyItMatters: "Without a confirmed reading, Care cannot estimate what closing this application would free.",
        expectedHumanAction: "Leave it running. You can repeat the scan while the slowdown is happening.",
        evidenceIds: [`application-memory:${app.key}`],
        unknowns: [app.reasoning || "No confirmed footprint was available."],
        observedBytes: null, recoverableBytes: null, impactSeverity: null,
        reversibility: REVERSIBILITY.REVERSIBLE, risk: RISK_LEVEL.LOW, effort: EFFORT.LOW, requiresAdmin: false,
      }));
      continue;
    }
    const complete = app.completeness === "complete";
    const state = complete ? EVIDENCE.MEASURED : EVIDENCE.PARTIAL;
    const gb = (app.footprintBytes / 1024 ** 3).toFixed(2);
    // A lower bound is described as such EVERYWHERE it appears.
    const amount = complete ? `${gb} GB` : `at least ${gb} GB`;

    if (!memoryMeasured) {
      // NOT MEASURED. Nothing may be claimed about whether this Mac has memory
      // to spare, so this is neither an action nor a reassurance.
      out.push(recommendation({
        id: `app.pressure-unknown:${app.key}`,
        targetKey: app.key,
        title: `Cannot advise on ${app.label} — memory pressure was not measured`,
        stance: STANCE.INVESTIGATE,
        observed: `${app.label} accounts for ${amount} across ${app.measuredProcessCount} process(es).`,
        whyItMatters:
          "Atlas Care could not measure whether this Mac is under memory pressure, so it cannot say " +
          "whether this application is a problem or whether closing it would help. It will not guess " +
          "in either direction.",
        evidenceIds: [`application-memory:${app.key}`],
        // The application total may be solid; what is UNKNOWN is whether it
        // matters. weakest() carries that through rather than hiding it.
        evidenceState: weakest(state, EVIDENCE.UNKNOWN),
        expectedHumanAction: "None on this evidence. Run a capture while the Mac feels slow.",
        reversibility: REVERSIBILITY.REVERSIBLE,
        risk: RISK_LEVEL.LOW,
        effort: EFFORT.LOW,
        requiresAdmin: false,
        impactSeverity: null,
        recoverableBytes: null,
        observedBytes: app.footprintBytes,
        unknowns: [
          memoryDomain.sourcesMissing.length > 0
            ? `memory pressure could not be measured (no reading from: ${memoryDomain.sourcesMissing.join(", ")})`
            : "memory pressure could not be measured",
          ...(complete ? [] : [`${app.label}'s total is a lower bound — ${describeShortfall(app)}`]),
        ],
      }));
      continue;
    }

    if (!memoryPressure.present) {
      // THE CORRECTION AT THE HEART OF THIS SPRINT. A large application on a
      // machine with no measured memory pressure is not a problem, and telling
      // someone to close it costs them their work for no measured benefit.
      out.push(recommendation({
        id: `app.leave-alone:${app.key}`,
        targetKey: app.key,
        title: `Leave ${app.label} alone`,
        stance: STANCE.DO_NOT_TOUCH,
        observed: `${app.label} accounts for ${amount} of memory across ${app.measuredProcessCount} process(es).`,
        whyItMatters:
          "Being large is not the same as being a problem. Memory pressure was measured on this Mac and " +
          "none was found, so closing this application would cost you whatever is open in it and free " +
          "memory the system is not currently short of.",
        evidenceIds: [`application-memory:${app.key}`],
        evidenceState: state,
        expectedHumanAction: "None. Leave it running.",
        reversibility: REVERSIBILITY.REVERSIBLE,
        risk: RISK_LEVEL.LOW,
        effort: EFFORT.LOW,
        requiresAdmin: false,
        impactSeverity: null,
        // NOT a recoverable amount -- there is nothing to recover, because the
        // advice is to leave it running. This exists only so the largest
        // applications are the ones named individually below.
        recoverableBytes: null,
        observedBytes: app.footprintBytes,
        unknowns: complete
          ? []
          : [`${app.label}'s total is a lower bound — ${describeShortfall(app)}`],
      }));
      continue;
    }

    // Pressure IS measured. Two further questions decide what to say:
    // is the total complete, and is the amount large enough to matter?
    // MATERIALITY ON A LOWER BOUND.
    //
    // A PARTIAL total may only be judged material when the lower bound ALREADY
    // clears the floor -- then the true value clears it too. A lower bound
    // BELOW the floor proves nothing: the real figure is higher and may well be
    // above it. Declaring such an application "too small to help" would be the
    // exact defect found in the Sprint 5 plan, where Logi Tune's 0.45 GB lower
    // bound was compared against a 0.50 GB minimum and silently dropped.
    const material = complete
      ? isMaterial(app.footprintBytes)
      : (isMaterial(app.footprintBytes) === true ? true : null);

    if (material === false) {
      // Too small to relieve the measured pressure. Say so explicitly rather
      // than dropping it, and do not suggest closing it.
      out.push(recommendation({
        id: `app.too-small:${app.key}`,
        targetKey: app.key,
        title: `Leave ${app.label} alone — too small to help`,
        stance: STANCE.DO_NOT_TOUCH,
        observed:
          `${app.label} accounts for ${amount}, which is under ` +
          `${(MATERIALITY_SHARE_OF_MEMORY * 100).toFixed(0)}% of this Mac's memory.`,
        whyItMatters:
          "Memory pressure was measured, but quitting this would not return enough memory to plausibly " +
          "relieve it. You would lose whatever is open in it for no measurable gain.",
        evidenceIds: [`application-memory:${app.key}`, ...memoryPressure.findingIds],
        evidenceState: weakest(state, EVIDENCE.MEASURED),
        expectedHumanAction: "None. Leave it running.",
        reversibility: REVERSIBILITY.REVERSIBLE,
        risk: RISK_LEVEL.LOW,
        effort: EFFORT.LOW,
        requiresAdmin: false,
        impactSeverity: null,
        recoverableBytes: null,
        observedBytes: app.footprintBytes,
        unknowns: complete ? [] : [`${app.label}'s total is a lower bound — ${describeShortfall(app)}`],
      }));
      continue;
    }

    if (material === null) {
      // Physical memory unknown, so materiality cannot be judged. That is a
      // reason to investigate, never a reason to assume it matters.
      out.push(recommendation({
        id: `app.unknown-materiality:${app.key}`,
        targetKey: app.key,
        title: `Check ${app.label}`,
        stance: STANCE.INVESTIGATE,
        observed: `${app.label} accounts for ${amount}, and this Mac is under measured memory pressure.`,
        whyItMatters: materialityFloorBytes === null
          ? "Atlas Care could not read this Mac's total memory, so it cannot say whether quitting this " +
            "application would return enough to matter."
          : "This application's total is a lower bound below the level that would matter — but the real " +
            "figure is higher and may well be above it. Atlas Care will not call it too small on evidence " +
            "that cannot support the claim.",
        evidenceIds: [`application-memory:${app.key}`, ...memoryPressure.findingIds],
        evidenceState: materialityFloorBytes === null ? EVIDENCE.UNKNOWN : weakest(state, EVIDENCE.MEASURED),
        expectedHumanAction: `Look at ${app.label} yourself before deciding.`,
        reversibility: REVERSIBILITY.REVERSIBLE,
        risk: RISK_LEVEL.LOW,
        effort: EFFORT.LOW,
        requiresAdmin: false,
        impactSeverity: memoryPressure.severity,
        recoverableBytes: null,
        unknowns: materialityFloorBytes === null
          ? ["this Mac's total physical memory could not be read, so materiality is unknown"]
          : [`${app.label}'s total is a lower bound — ${describeShortfall(app)} — so whether it is large enough to matter is unknown`],
      }));
      continue;
    }

    if (supportsAction(state)) {
      out.push(recommendation({
        id: `app.quit:${app.key}`,
        targetKey: app.key,
        title: `Consider quitting ${app.label}`,
        stance: STANCE.ACT,
        observed:
          `${app.label} accounts for ${amount} across ${app.measuredProcessCount} process(es), ` +
          `and this Mac is under measured memory pressure (${memoryPressure.findingIds.join(", ")}).`,
        whyItMatters:
          "Memory pressure was measured, and this application accounts for a large, completely measured " +
          "share of memory. Quitting it would return that memory to the system.",
        evidenceIds: [`application-memory:${app.key}`, ...memoryPressure.findingIds],
        evidenceState: weakest(state, EVIDENCE.MEASURED),
        expectedHumanAction: `Save your work in ${app.label}, then quit it.`,
        reversibility: REVERSIBILITY.REVERSIBLE,
        risk: RISK_LEVEL.LOW,
        effort: EFFORT.LOW,
        requiresAdmin: false,
        impactSeverity: memoryPressure.severity,
        recoverableBytes: app.footprintBytes,
        unknowns: [],
      }));
    } else {
      out.push(recommendation({
        id: `app.investigate:${app.key}`,
        targetKey: app.key,
        title: `Check what ${app.label} is doing`,
        stance: STANCE.INVESTIGATE,
        observed:
          `${app.label} accounts for ${amount} — a lower bound, not a total — ` +
          `while this Mac is under measured memory pressure.`,
        whyItMatters:
          "This application could not be measured completely, so Atlas Care cannot say how much memory " +
          "quitting it would actually return. That is a reason to look, not a reason to act blindly.",
        evidenceIds: [`application-memory:${app.key}`, ...memoryPressure.findingIds],
        // PARTIAL and MEASURED combine to PARTIAL. It never becomes MEASURED.
        evidenceState: weakest(state, EVIDENCE.MEASURED),
        expectedHumanAction: `Look at what ${app.label} has open before deciding anything.`,
        reversibility: REVERSIBILITY.REVERSIBLE,
        risk: RISK_LEVEL.LOW,
        effort: EFFORT.LOW,
        requiresAdmin: false,
        impactSeverity: memoryPressure.severity,
        // Deliberately null: a lower bound is not a recoverable amount.
        recoverableBytes: null,
        unknowns: [`${app.label}'s total is a lower bound — ${describeShortfall(app)}`],
      }));
    }
  }

  // Applications never attempted are NOT zero, and the report says so.
  if ((applicationMemory?.applicationsNotAttempted ?? 0) > 0) {
    out.push(recommendation({
      id: "app.not-attempted",
      title: `${applicationMemory.applicationsNotAttempted} smaller application(s) were not measured`,
      stance: STANCE.INVESTIGATE,
      observed:
        `Atlas Care measured the ${applicationMemory.candidatesConsidered} largest applications and did not ` +
        `attempt the remaining ${applicationMemory.applicationsNotAttempted}.`,
      whyItMatters:
        "Not measured is not the same as using no memory. These applications are unaccounted for rather " +
        "than known to be small.",
      evidenceIds: ["application-memory:coverage"],
      evidenceState: EVIDENCE.NOT_MEASURED,
      expectedHumanAction: "Nothing, unless you suspect an application Atlas Care did not reach.",
      reversibility: REVERSIBILITY.REVERSIBLE,
      risk: RISK_LEVEL.LOW,
      effort: EFFORT.LOW,
      requiresAdmin: false,
      impactSeverity: null,
      recoverableBytes: null,
      unknowns: [`the memory used by ${applicationMemory.applicationsNotAttempted} application(s) was never measured`],
    }));
  }

  // ---- STORAGE ------------------------------------------------------------
  if (findingIds.has("storage.low-space")) {
    const finding = findings.find((f) => f.id === "storage.low-space");
    out.push(recommendation({
      id: "storage.free-space",
      title: "Free up disk space",
      stance: STANCE.ACT,
      observed: "The startup disk is low on free space.",
      whyItMatters:
        "macOS uses free disk space for swap and for the compressor's backing store. Running low makes " +
        "memory pressure worse and can stop applications saving.",
      evidenceIds: ["storage.low-space"],
      evidenceState: EVIDENCE.MEASURED,
      expectedHumanAction: "Empty the Bin, then remove large files you no longer need.",
      reversibility: REVERSIBILITY.IRREVERSIBLE,
      risk: RISK_LEVEL.MEDIUM,
      effort: EFFORT.MEDIUM,
      requiresAdmin: false,
      impactSeverity: finding?.severity ?? "attention",
      recoverableBytes: null,
      unknowns: ["Atlas Care did not examine what is using the space, and will not delete anything"],
    }));
  }

  // ---- LONG-RUNNING DEVELOPMENT PROCESSES ---------------------------------
  if (findingIds.has("processes.long-running-dev")) {
    out.push(recommendation({
      id: "processes.review-long-running",
      title: "Check whether long-running development processes are still needed",
      stance: STANCE.INVESTIGATE,
      observed: "Several development processes have been running for days.",
      whyItMatters:
        "These are often still in use, and they are also how forgotten servers accumulate. Atlas Care " +
        "cannot tell which, so it will not name one to stop.",
      evidenceIds: ["processes.long-running-dev"],
      evidenceState: EVIDENCE.MEASURED,
      expectedHumanAction: "Look at the list yourself and stop anything you recognise as finished.",
      reversibility: REVERSIBILITY.REVERSIBLE,
      risk: RISK_LEVEL.LOW,
      effort: EFFORT.LOW,
      requiresAdmin: false,
      impactSeverity: null,
      recoverableBytes: null,
      unknowns: ["whether any of these processes is still doing work you need"],
    }));
  }

  // ---- UPTIME -------------------------------------------------------------
  // Only offered ALONGSIDE measured pressure. "Have you tried turning it off
  // and on again" is not advice on a machine with nothing wrong with it.
  const restartPressure = pressureEvidence(findings, [...DOMAIN_FINDINGS.cpu, ...DOMAIN_FINDINGS.memory]);
  if (findingIds.has("uptime.long") && restartPressure.present) {
    out.push(recommendation({
      id: "uptime.restart",
      title: "Consider restarting this Mac",
      stance: STANCE.INVESTIGATE,
      observed: "This Mac has been running for a long time. The scan also found processor or memory pressure.",
      whyItMatters:
        "Restarting closes running apps and background tasks. If you still feel a slowdown, a fresh session can help you check whether it persists.",
      evidenceIds: ["uptime.long", ...restartPressure.findingIds],
      evidenceState: EVIDENCE.MEASURED,
      expectedHumanAction: "If the slowdown persists, save your work before choosing a convenient time to restart.",
      reversibility: REVERSIBILITY.DISRUPTIVE,
      risk: RISK_LEVEL.MEDIUM,
      effort: EFFORT.MEDIUM,
      requiresAdmin: false,
      impactSeverity: restartPressure.severity,
      recoverableBytes: null,
      unknowns: ["whether a restart would resolve the measured pressure"],
    }));
  } else if (findingIds.has("uptime.long") && pressure.allDomainsMeasured) {
    out.push(recommendation({
      id: "uptime.leave-alone",
      title: "Long uptime is not a reason to restart",
      stance: STANCE.DO_NOT_TOUCH,
      observed: "This Mac has been running for a long time without a restart.",
      whyItMatters:
        "The scan found no processor or memory pressure that calls for a restart. You can keep your current session.",
      evidenceIds: ["uptime.long"],
      evidenceState: EVIDENCE.MEASURED,
      expectedHumanAction: "None.",
      reversibility: REVERSIBILITY.REVERSIBLE,
      risk: RISK_LEVEL.LOW,
      effort: EFFORT.LOW,
      requiresAdmin: false,
      impactSeverity: null,
      recoverableBytes: null,
      unknowns: [],
    }));
  }

  // ---- ACCUMULATED LEVELS THAT ARE NOT PROBLEMS ---------------------------
  for (const [id, label] of [
    ["memory.swap-allocated", "swap holding data"],
    ["memory.compressor-holdings", "the memory compressor's holdings"],
  ]) {
    if (!findingIds.has(id) || memoryPressure.present || !memoryMeasured) continue;
    out.push(recommendation({
      id: `levels.leave-alone:${id}`,
      title: `${label[0].toUpperCase()}${label.slice(1)} is not a problem to fix`,
      stance: STANCE.DO_NOT_TOUCH,
      observed: `Atlas Care observed ${label}, accumulated over this machine's uptime.`,
      whyItMatters:
        "This is a level, not a rate. It records what has happened since boot, and no corresponding " +
        "activity was measured during the sampling window. It is macOS working, not a fault.",
      evidenceIds: [id],
      evidenceState: EVIDENCE.MEASURED,
      expectedHumanAction: "None. There is nothing here to act on.",
      reversibility: REVERSIBILITY.REVERSIBLE,
      risk: RISK_LEVEL.LOW,
      effort: EFFORT.LOW,
      requiresAdmin: false,
      impactSeverity: null,
      recoverableBytes: null,
      unknowns: [],
    }));
  }

  const allRanked = collapseLeaveAlone(rankRecommendations(out));

  // Cap the number of things to actually DO. Anything past the cap is demoted
  // to an investigation rather than deleted -- it is still true, it is just not
  // among the few things worth doing first.
  let actionsKept = 0;
  const ranked = allRanked.map((r) => {
    if (r.stance !== STANCE.ACT) return r;
    actionsKept += 1;
    if (actionsKept <= MAX_ACTIONS) return r;
    return Object.freeze({
      ...r,
      stance: STANCE.INVESTIGATE,
      title: r.title.replace(/^Consider quitting /, "Also worth considering: "),
      // Demotion must be structural, not cosmetic: eligibilityFor() reads
      // stance, and a demoted entry can no longer authorise a preview.
      unknowns: [...r.unknowns, `only the ${MAX_ACTIONS} largest actions are listed as actions`],
    });
  });
  const actionable = ranked.filter((r) => r.stance === STANCE.ACT);

  return {
    schemaVersion: "atlas-care.recommendations/1",
    // STRUCTURAL: this whole layer describes; it does not act.
    executorExists: false,
    previewOnly: true,
    recommendations: ranked,
    // The layer is ALLOWED to conclude that nothing is worth doing.
    noActionRecommended: actionable.length === 0,
    noActionReason: actionable.length > 0
      ? null
      : describeNoAction({ ranked, pressure, applicationMemory }),
    pressure,
    pressureMeasured: anyPressure.present,
    pressureFindingIds: anyPressure.findingIds,
    memoryPressureMeasured: memoryPressure.present,
    memoryPressureState: memoryDomain.state,
    allDomainsMeasured: pressure.allDomainsMeasured,
    unmeasuredDomains: pressure.unmeasuredDomains,
    unknowns: [...new Set(ranked.flatMap((r) => r.unknowns))],
    rankingRule: RANKING_RULE,
    materialityFloorBytes,
    machineTotalBytes: null,
    machineTotalOmittedBecause:
      "shared dirty pages can be charged to more than one related process, so adding application " +
      "footprints together would produce a number larger than the memory actually in use",
  };
}

/**
 * Collapse the tail of per-application leave-alone entries into one summary.
 * Nothing is deleted -- the count and the total are still reported, and the
 * largest applications keep their own line, because those are the ones a person
 * is actually tempted to close.
 */
function collapseLeaveAlone(ranked) {
  const isAppLeaveAlone = (r) =>
    r.stance === STANCE.DO_NOT_TOUCH && (r.id.startsWith("app.leave-alone:") || r.id.startsWith("app.too-small:"));
  const entries = ranked.filter(isAppLeaveAlone);
  if (entries.length <= MAX_NAMED_LEAVE_ALONE + 1) return ranked;

  // CORRECTED after dogfooding. The named entries were whichever sorted first,
  // which put VS Code, Messages and Python on their own lines and buried Chrome
  // at 6 GB inside "the other 9" -- hiding the one application a person is
  // actually tempted to close. Name the LARGEST, since those are the ones the
  // section exists to protect.
  const bySize = [...entries].sort(
    (a, b) => (b.observedBytes ?? 0) - (a.observedBytes ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const named = new Set(bySize.slice(0, MAX_NAMED_LEAVE_ALONE).map((r) => r.id));
  const collapsed = bySize.filter((r) => !named.has(r.id));
  const summary = recommendation({
    id: "app.leave-alone:others",
    title: `Leave the other ${collapsed.length} measured application(s) alone`,
    stance: STANCE.DO_NOT_TOUCH,
    observed: `${collapsed.length} further application(s) were measured and none is large enough to be worth closing.`,
    whyItMatters:
      "They are listed here so it is clear they were measured and considered, not overlooked. Closing " +
      "them would not help.",
    evidenceIds: collapsed.flatMap((r) => r.evidenceIds).filter((id) => id.startsWith("application-memory:")),
    evidenceState: collapsed.reduce((state, r) => weakest(state, r.evidenceState), EVIDENCE.MEASURED),
    expectedHumanAction: "None.",
    reversibility: REVERSIBILITY.REVERSIBLE,
    risk: RISK_LEVEL.LOW,
    effort: EFFORT.LOW,
    requiresAdmin: false,
    impactSeverity: null,
    recoverableBytes: null,
    unknowns: collapsed.flatMap((r) => r.unknowns),
  });
  return [...ranked.filter((r) => !collapsed.some((c) => c.id === r.id)), summary];
}

function describeShortfall(app) {
  const parts = [];
  if (app.deniedCount > 0) parts.push(`${app.deniedCount} process(es) denied`);
  if (app.vanishedCount > 0) parts.push(`${app.vanishedCount} exited mid-measurement`);
  if (app.changedIdentityCount > 0) parts.push(`${app.changedIdentityCount} changed identity`);
  if (app.unmeasuredBudgetCount > 0) parts.push(`${app.unmeasuredBudgetCount} not reached within budget`);
  if (app.timedOutCount > 0) parts.push(`${app.timedOutCount} not reached within the time budget`);
  if (app.unconfirmedIdentityCount > 0) parts.push(`${app.unconfirmedIdentityCount} identity unconfirmed`);
  if (app.unclassifiedCount > 0) parts.push(`${app.unclassifiedCount} unclassified`);
  if (app.appearedCount > 0) parts.push(`${app.appearedCount} started after measurement began`);
  return parts.length > 0 ? parts.join(", ") : "some processes were not measured";
}

function describeNoAction({ ranked, pressure, applicationMemory }) {
  if (ranked.length === 0) {
    return "Atlas Care found nothing it could observe well enough to advise on.";
  }
  // NAME WHAT WAS NOT MEASURED, first and plainly. Saying "no pressure was
  // measured" while a domain went unread is the claim this review rejected.
  if (!pressure.allDomainsMeasured) {
    return (
      `${capitalise(pressure.unmeasuredExplanation)}. ` +
      "Atlas Care will not tell you this Mac is fine on evidence it does not have, and will not " +
      "suggest closing anything to fix a problem it could not look for."
    );
  }
  if (!pressure.anyPressurePresent) {
    const measured = (applicationMemory?.applications ?? []).length;
    return (
      "Every pressure signal was measured and all were quiet. " +
      (measured > 0
        ? `${measured} application(s) were measured and some are large, but size alone is not a fault. `
        : "") +
      "Everything below is either an observation worth knowing or something to deliberately leave alone."
    );
  }
  if (pressure.domains.memory.state !== PRESSURE_STATE.MEASURED_PRESENT) {
    return "Pressure was measured, but not memory pressure, so quitting applications is not indicated.";
  }
  return "Pressure was measured, but no recommendation is supported by evidence strong enough to act on.";
}

function capitalise(text) {
  return String(text).charAt(0).toUpperCase() + String(text).slice(1);
}

/**
 * How much memory an application must account for before quitting it is worth
 * suggesting -- expressed as a SHARE OF PHYSICAL MEMORY, which Atlas Care
 * measures, rather than as an absolute constant nobody can defend.
 *
 * PROVISIONAL, and deliberately named, exported and tested at its boundaries
 * rather than buried. It is a judgement sized against one machine, not a
 * universal truth: 2% is ~0.16 GB on 8 GB, ~0.48 GB on 24 GB and ~1.28 GB on
 * 64 GB. It has NOT been tuned to make any dogfood output look cleaner.
 *
 * Found necessary by dogfooding: without a floor, the layer recommended
 * quitting Messages at 0.27 GB on a 24 GB machine under pressure. Freeing 1% of
 * memory cannot plausibly relieve that pressure, and quitting Messages costs
 * the person their conversation window for nothing. Suggesting it IS the
 * unnecessary optimisation this layer exists to prevent.
 *
 * Applications below it are not dropped -- they become explicit DO_NOT_TOUCH
 * entries, because "too small to help" is a useful thing to be told.
 */
export const MATERIALITY_SHARE_OF_MEMORY = 0.02;

/** No more than this many things to actually do. A list of 12 is not advice. */
export const MAX_ACTIONS = 5;

/**
 * How many applications to NAME individually in "leave this alone".
 *
 * Found by dogfooding: with no pressure, every measured application produced
 * its own leave-alone entry -- 12 of them, including Spotlight at 0.10 GB.
 * The section exists to stop someone closing the big thing they were eyeing,
 * and nobody was eyeing Spotlight. The rest are collapsed into one line, so the
 * protection survives without the noise.
 */
export const MAX_NAMED_LEAVE_ALONE = 3;

/**
 * The single authoritative eligibility decision, in the form buildPlan needs.
 *
 * Derived from the FINAL ranked recommendations, after demotion past
 * MAX_ACTIONS -- so a demoted entry cannot become a proposal, and nothing that
 * is INVESTIGATE or DO_NOT_TOUCH can either. `buildPlan` fails closed without
 * this, and cannot reconstruct it from footprint size.
 */
export function eligibilityFor(advice) {
  return (advice?.recommendations ?? [])
    .filter((r) => r.stance === STANCE.ACT && typeof r.targetKey === "string")
    .map((r) => ({
      key: r.targetKey,
      recommendationId: r.id,
      evidenceState: r.evidenceState,
    }));
}

export const RANKING_RULE = Object.freeze([
  "1. stance — actions first, then investigations, then things to leave alone",
  "2. evidence strength — MEASURED before PARTIAL before ESTIMATED and weaker",
  "3. measured impact severity — degraded before attention",
  "4. likely usefulness — more memory demonstrably recoverable first",
  "5. reversibility — reversible before disruptive before irreversible",
  "6. risk — low before high",
  "7. effort — low before high",
  "8. recommendation id, ascending — so ties are still a total order",
]);

const STANCE_RANK = Object.freeze({ [STANCE.ACT]: 0, [STANCE.INVESTIGATE]: 1, [STANCE.DO_NOT_TOUCH]: 2 });

/**
 * Deterministic ranking. Lexicographic over an explicit, defensible tuple --
 * NOT a weighted score. A single invented number would let two incomparable
 * things trade off against each other invisibly, and would be impossible to
 * defend when someone asks why one line sits above another.
 *
 * The final key is the id, so the order is TOTAL: identical input always
 * produces identical output.
 */
export function rankRecommendations(recommendations) {
  return [...recommendations].sort((a, b) =>
    STANCE_RANK[a.stance] - STANCE_RANK[b.stance] ||
    EVIDENCE_STRENGTH[b.evidenceState] - EVIDENCE_STRENGTH[a.evidenceState] ||
    (SEVERITY_RANK[b.impactSeverity] ?? 0) - (SEVERITY_RANK[a.impactSeverity] ?? 0) ||
    (b.recoverableBytes ?? 0) - (a.recoverableBytes ?? 0) ||
    REVERSIBILITY_RANK[a.reversibility] - REVERSIBILITY_RANK[b.reversibility] ||
    RISK_RANK[a.risk] - RISK_RANK[b.risk] ||
    EFFORT_RANK[a.effort] - EFFORT_RANK[b.effort] ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}
