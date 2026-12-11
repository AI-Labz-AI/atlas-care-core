// Building non-executable proposals from real measurements.
//
// A preview is only worth showing if it is honest, so the eligibility rules are
// strict and each one exists for a stated reason:
//
//   - BUNDLED APPLICATIONS ONLY. A bundle location is durable identity; a pid
//     is not, and PIDs are reused. An unbundled process therefore cannot be the
//     target of a future action at all, no matter how much memory it uses.
//   - NEVER SYSTEM PROCESSES. "Quit macOS" is not advice. System-owned
//     applications are excluded before any other consideration.
//   - MEASURED, NOT INFERRED. A proposal requires a real footprint figure.
//   - PARTIAL MEASUREMENTS ARE MARKED. An application whose processes were not
//     all measured carries that fact into the proposal, where it blocks
//     approval rather than being footnoted.
//
// Everything produced here is `executable: false`. There is no executor.

import { buildProposal, RISK, findSensitiveContent } from "./proposal.js";
import { describeKey } from "../assess/identity-contract.js";

/** Applications macOS owns. Never proposed for closing, at any size. */
const SYSTEM_APPLICATIONS = /^(?:Finder|Dock|SystemUIServer|WindowServer|loginwindow|Spotlight|Siri|ControlCenter|NotificationCenter|CoreServices|System Settings|System Preferences)$/i;

/**
 * SUPERSEDED AS AN ELIGIBILITY POLICY.
 *
 * `minFootprintBytes: 512MB` was a second, independent opinion about what is
 * worth suggesting, and it disagreed with the recommendation layer's. Review
 * reproduced the consequences: on a 64 GB Mac an application above 512 MB but
 * below the 2% materiality floor was advised as DO_NOT_TOUCH and simultaneously
 * given a quit proposal in the same command output; a PARTIAL application
 * advised as INVESTIGATE received one too.
 *
 * There is now exactly ONE authoritative eligibility decision -- the
 * recommendation layer's ACT set -- and `buildPlan` cannot invent its own.
 * `maxProposals` is retained purely as a structural cap on output size; the
 * real limit is MAX_ACTIONS, applied upstream after ranking and demotion.
 *
 * The constant remains exported because `isEligibleTarget` still encodes the
 * two rules that are properties of a TARGET rather than opinions about
 * priority: durable identity, and never a system application.
 */
export const PLAN_THRESHOLDS = Object.freeze({
  minFootprintBytes: 512 * 1024 * 1024,
  maxProposals: 5,
});

export function isEligibleTarget(application) {
  if (!application) return { eligible: false, reason: "no application record" };

  const described = describeKey(application.key);
  if (!described.durable) {
    return {
      eligible: false,
      reason:
        "this process is not inside an application bundle, so it has no durable identity — " +
        "a process id is reused and cannot be used to aim a future action",
    };
  }
  if (SYSTEM_APPLICATIONS.test(application.application ?? "")) {
    return { eligible: false, reason: "macOS system applications are never proposed for closing" };
  }
  if (!Number.isFinite(application.footprintBytes) || application.footprintBytes <= 0) {
    return { eligible: false, reason: "no measured footprint" };
  }
  // NO SIZE RULE HERE. Whether an amount is worth acting on is a judgement
  // about priority, and it belongs to the recommendation layer, which decides
  // it against MEASURED physical memory. Two independent opinions produced two
  // contradictory answers in the same output.
  return { eligible: true };
}

/**
 * Turn a footprint measurement into non-executable proposals.
 *
 * `measuredAt` and the observed pids travel as EVIDENCE, clearly separated from
 * the target identity, so nothing downstream can mistake a pid for something to
 * act upon.
 */
export function buildPlan(footprintResult, { now = () => Date.now(), findings = null, eligibility = null } = {}) {
  // PROVENANCE MUST BE REAL.
  //
  // CORRECTED after review. This hard-coded
  //   sourceFindingIds: ["memory.low-headroom", "memory.active-pressure"]
  // regardless of what was actually assessed. A healthy Mac with one large
  // application received a proposal citing memory-pressure findings that were
  // never produced -- fabricated diagnostic provenance, which is precisely the
  // failure this project exists to avoid.
  //
  // Findings are now supplied by the caller or not claimed at all. When none
  // are supplied the proposal cites nothing and says plainly that it rests on
  // measured footprint alone. A large footprint is NOT evidence of pressure.
  const suppliedIds = new Set((findings ?? []).map((finding) => finding.id).filter(Boolean));
  const cite = (candidateIds) => candidateIds.filter((id) => suppliedIds.has(id));
  const pressureIsMeasured = cite(["memory.low-headroom", "memory.active-pressure", "memory.pressure-reported", "capture.swapping", "capture.pressure-sustained"]).length > 0;

  const proposals = [];
  const skipped = [];

  // FAIL CLOSED. Without an explicit eligibility set from the recommendation
  // layer there is no authority to propose anything, and buildPlan will not
  // manufacture one from footprint size.
  const authorised = eligibility === null ? null : new Map(eligibility.map((e) => [e.key, e]));

  for (const application of footprintResult?.applications ?? []) {
    if (authorised === null) {
      skipped.push({
        label: application.application,
        reason: "no recommendation authorised a preview for this application",
      });
      continue;
    }
    const authority = authorised.get(application.key);
    if (!authority) {
      skipped.push({
        label: application.application,
        reason: "the recommendation layer did not classify this application as worth acting on",
      });
      continue;
    }
    const targetCheck = isEligibleTarget(application);
    if (!targetCheck.eligible) {
      skipped.push({ label: application.application, reason: targetCheck.reason });
      continue;
    }
    if (proposals.length >= PLAN_THRESHOLDS.maxProposals) break;

    const gb = (application.footprintBytes / 1024 ** 3).toFixed(2);
    const partial = application.allProcessesMeasured === false;
    const citedFindings = cite([
      "memory.low-headroom", "memory.active-pressure", "memory.pressure-reported",
      "capture.swapping", "capture.pressure-sustained",
    ]);

    proposals.push(
      buildProposal({
        actionId: `act_${application.key.replace(/[^a-z0-9]/gi, "")}_${proposals.length}`,
        capability: "application.quit",
        title: `Quit ${application.application}`,
        explanation:
          `${application.application} is currently charged for about ${gb} GB of memory. ` +
          "Quitting it would return that memory to the system. Atlas Care cannot do this — " +
          "it is describing what a person could choose to do." +
          (pressureIsMeasured
            ? " Memory pressure was measured on this machine; the findings are cited below."
            : " No memory pressure was measured — this rests on the footprint figure alone, " +
              "and a large application is not by itself evidence that anything is wrong.") +
          (partial
            ? " Note: not all of this application's processes were measured, so the figure is a lower bound."
            : ""),
        target: { identityKey: application.key, label: application.application },
        expectedEffect:
          `${application.application} is no longer running, and memory charged to it is released. ` +
          "Verified by re-measuring, not by any command reporting success.",
        risk: RISK.REVERSIBLE,
        sourceFindingIds: citedFindings,
        evidence: {
          measuredAt: footprintResult?.measuredAt ?? new Date(now()).toISOString(),
          metric: footprintResult?.metric ?? null,
          // Evidence only. `processIdsAreNotIdentity` in the proposal says so.
          observedProcessIds: [],
        },
        // A partial measurement can never support an executable proposal.
        authorityComplete: !partial && footprintResult?.complete === true,
        now,
        notExecutableReason:
          "Atlas Care has no executor and no mutating capability. This is a description of a possible " +
          "action, not an offer to perform one.",
      }),
    );
  }

  return {
    schemaVersion: "atlas-care.plan/1",
    generatedAt: new Date(now()).toISOString(),
    previewOnly: true,
    executorExists: false,
    proposals,
    skipped,
    // PROVENANCE, kept BESIDE the proposals rather than inside them: a proposal
    // is a closed, digest-bound artifact and adding fields to it would change
    // the Sprint 4 contract. This records which recommendation authorised each
    // preview, so advice and preview can be checked against each other.
    provenance: proposals.map((proposal) => ({
      actionId: proposal.actionId,
      targetKey: proposal.target.identityKey,
      recommendationId: authorised?.get(proposal.target.identityKey)?.recommendationId ?? null,
      evidenceState: authorised?.get(proposal.target.identityKey)?.evidenceState ?? null,
    })),
    // Stated so a reader can tell an empty preview from an unauthorised one.
    eligibilitySource: eligibility === null
      ? "none supplied — no proposal can be created without one"
      : "the recommendation layer's final ACT set",
    // Stated rather than implied, so a reader of the JSON knows which it is.
    pressureWasMeasured: pressureIsMeasured,
    findingsSupplied: findings !== null,
    // Checked here rather than trusted: if any proposal carries a path,
    // username or secret-shaped string, the whole plan is withheld.
    sensitiveContentFound: proposals.flatMap((proposal) => findSensitiveContent(proposal)),
  };
}

/** Plain-text preview. Says what it is, repeatedly and without hedging. */
export function renderPlan(plan) {
  const lines = [];
  const push = (text = "") => lines.push(text);

  push("ATLAS CARE — ACTION PREVIEW");
  push("=".repeat(66));
  push();
  push("  PREVIEW ONLY. Atlas Care cannot perform any of these actions.");
  push("  No approval is being requested and none is being granted.");
  push("  Nothing on this Mac has been changed.");
  push();

  if (plan.sensitiveContentFound.length > 0) {
    push("  The preview was withheld: a proposal contained content that must not");
    push("  leave this machine. That is a bug in Atlas Care, not a finding about");
    push("  your Mac.");
    return lines.join("\n");
  }

  if (plan.proposals.length === 0) {
    push("  No action proposals. Nothing measured meets the bar for suggesting");
    push("  you close it.");
  }

  for (const proposal of plan.proposals) {
    push(`  ${proposal.title}`);
    push(`    ${proposal.explanation}`);
    push();
    push(`    target        ${proposal.target.label}  (${proposal.target.identityKind})`);
    push(`    risk          ${proposal.risk}`);
    push(`    executable    ${proposal.executable}   — ${proposal.notExecutableReason}`);
    push(`    approval      required, and none exists`);
    push(
      `    based on     ${
        proposal.sourceFindingIds.length > 0
          ? `measured findings: ${proposal.sourceFindingIds.join(", ")}`
          : "measured footprint only — no pressure finding was produced"
      }`,
    );
    push(`    digest        ${proposal.digest.slice(0, 16)}…`);
    push(`    expires       ${proposal.expiresAt}`);
    push();
    push("    Before anything could be done, the target would have to be");
    push("    re-measured — these numbers age, and the application may have");
    push("    restarted with entirely different processes.");
    push();
  }

  if (plan.skipped.length > 0) {
    push("  NOT PROPOSED");
    push("  " + "-".repeat(62));
    for (const entry of plan.skipped.slice(0, 8)) {
      push(`    ${String(entry.label ?? "unknown").padEnd(24)} ${entry.reason}`);
    }
    push();
  }

  push("-".repeat(66));
  push("Atlas Care read this machine's own counters. It changed nothing, and it");
  push("has no capability to change anything.");
  return lines.join("\n");
}
