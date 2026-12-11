// Action proposals — described, never executed.
//
// NOTHING IN THIS SPRINT EXECUTES ANYTHING. There is no executor, no mutating
// probe, and no code path from a proposal to a running command. This file
// defines what Atlas Care would have to produce, and what an approval would
// have to bind to, BEFORE such a path could exist.
//
// Designing the contract first is deliberate. The alternative -- build an
// executor, then bolt approval on -- is how `risk: "approval-gated"` came to
// exist in Atlas as a label that no gate reads, documented in that codebase as
// "do not rely on this label as a safety control". A label that looks like a
// gate is worse than no label, because it stops people looking for the gate.
//
// THREAT MODEL
//
// Each of these shaped a field or a rule below.
//
//  1. APPROVAL REPLAY — an approval used more than once.
//     -> receipts are one-time-use, with an explicit `consumed` transition.
//  2. APPROVAL APPLIED TO A DIFFERENT ACTION — approve one thing, execute
//     another. -> a receipt binds to the proposal's DIGEST, not its type or
//     target label.
//  3. TARGET CHANGED BETWEEN MEASUREMENT AND EXECUTION — the app restarted, or
//     the measurement aged. -> proposals carry `measuredAt` and an expiry, and
//     the verification plan requires re-measurement before execution.
//  4. STALE PID REUSE — a pid identifying Chrome at 10:00 identifies something
//     else at 10:05. -> a pid may be EVIDENCE but can never be the target
//     identity; `assertDurableTarget` refuses it.
//  5. TARGET APPLICATION RESTARTING — same app, all-new processes.
//     -> identity is the bundle location, which survives a restart; the pids in
//     evidence are explicitly marked non-durable.
//  6. EVIDENCE BECOMING STALE — numbers from ten minutes ago.
//     -> `expiresAt`, short by default, and evidence carries its own timestamp.
//  7. PARTIAL OR UNKNOWN MEASUREMENT — proposing action on a guess.
//     -> a proposal built from incomplete authority is `executable: false` with
//     a stated reason, and cannot be approved.
//  8. APPROVAL EXPIRY — an approval that outlives its context.
//     -> receipts carry their own `expiresAt`, independent of the proposal's.
//  9. CONCURRENT ACTIONS — two approvals racing on one target.
//     -> proposals declare `exclusiveTarget`, so a future executor can refuse
//     overlapping work rather than interleaving it.
// 10. SUCCESS CLAIMED FROM COMMAND EXIT — "it returned 0, so it worked".
//     -> the verification plan requires an INDEPENDENT read-back; exit status
//     is explicitly not admissible evidence.
// 11. SENSITIVE DATA IN AN APPROVAL ARTIFACT — usernames, paths, arguments.
//     -> proposals carry identity digests and labels only, and a serialization
//     guard rejects anything that looks like a path, home directory or secret.
// 12. DESCRIPTION SAYING ONE THING WHILE THE EXECUTOR DOES ANOTHER —
//     -> the human-readable title/explanation are INSIDE the digest, so
//     changing the words changes the digest and invalidates any approval.

import { createHash } from "node:crypto";

import { describeKey, isDurableIdentity } from "../assess/identity-contract.js";
import {
  validateProposalShape, comparePostconditions, approvedQuitPostcondition,
  validateEvidenceShape, POSTCONDITION_SCHEMA_VERSION, EVIDENCE_SCHEMA_VERSION, TTL_BOUNDS,
} from "./schema.js";
import { checkExecutionWindow, resolveInstant } from "./contract-schema.js";

export const ACTION_SCHEMA_VERSION = "atlas-care.action/1";
export const SUPPORTED_ACTION_SCHEMAS = Object.freeze([ACTION_SCHEMA_VERSION]);

/** How long a proposal's evidence is considered fresh enough to act on. */
export const PROPOSAL_TTL_MS = 5 * 60 * 1000;

export const RISK = Object.freeze({
  /** Reads only. Nothing in this sprint produces anything else. */
  READ_ONLY: "read-only",
  /** Reversible by the user without data loss (e.g. reopening an app). */
  REVERSIBLE: "reversible",
  /** Not reversible without effort or possible loss. */
  DISRUPTIVE: "disruptive",
});

/**
 * Structural validation now lives in `contract-schema.js` and is recursive, so
 * this is a thin alias kept for call sites. There is no separate top-level
 * field list to drift from the nested ones -- that split is exactly what four
 * review rounds kept finding bugs in.
 */
export function hasExactProposalFields(proposal) {
  const result = validateProposalShape(proposal);
  return result.ok ? { ok: true } : { ok: false, detail: result.errors.join("; ") };
}

/**
 * Canonical JSON: keys sorted at every level, no incidental whitespace.
 * Two structurally identical proposals must produce byte-identical output, or
 * the digest means nothing.
 */
export function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(",")}}`;
}

/**
 * Digest of the WHOLE proposal, excluding only `digest` itself.
 *
 * CORRECTED after review. This was an allowlist of thirteen field names, and
 * the file claimed "Excluded: nothing" while in fact excluding six -- including
 * `targetEvidence`, so `complete: false` could be flipped to `true` after
 * approval without changing the digest. That defeated the entire
 * incomplete-measurement refusal.
 *
 * An allowlist is the wrong shape here: it fails open, silently, every time
 * someone adds a field and forgets to list it. Hashing everything-but-the-digest
 * fails closed instead -- a new field is bound automatically, and if it was not
 * declared in PROPOSAL_FIELDS it fails schema validation first.
 */
export function digestOf(proposal) {
  const { digest, ...rest } = proposal ?? {};
  void digest;
  return createHash("sha256").update(canonicalize(rest)).digest("hex");
}

/**
 * A target must be DURABLE. A pid is not.
 *
 * PIDs are reused, so a proposal aimed at pid 5785 may, by the time anyone acts
 * on it, be aimed at an unrelated process. A pid is admissible as evidence of
 * what was measured and inadmissible as the thing to act upon.
 */
export function assertDurableTarget(target) {
  const described = describeKey(target?.identityKey);
  if (!described.recognised) {
    return { ok: false, reason: `target identity "${target?.identityKey}" is not a recognised identity key` };
  }
  if (!isDurableIdentity(described.kind)) {
    return {
      ok: false,
      reason:
        `target identity "${target.identityKey}" is a ${described.kind}, which is not durable — ` +
        "process ids are reused, so it may refer to something else by the time anything acts on it",
    };
  }
  return { ok: true, kind: described.kind };
}

/** Patterns that must never appear anywhere in a serialized proposal. */
const FORBIDDEN_IN_PROPOSAL = [
  /\/Users\/[^/\s"]+/,
  /\/home\/[^/\s"]+/,
  /\.app(?:\/|")/,
  /--?[a-z-]*(?:token|password|secret|key)\b/i,
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{16,})\b/,
];

export function findSensitiveContent(proposal) {
  const serialized = canonicalize(proposal);
  return FORBIDDEN_IN_PROPOSAL.filter((pattern) => pattern.test(serialized)).map(String);
}

/**
 * Build a proposal.
 *
 * `executable` is hard-coded false and `execution` hard-coded null. They are
 * not parameters: this sprint cannot produce an executable proposal even by
 * mistake, and a future sprint that wants one must change this file and face a
 * review.
 */
export function buildProposal({
  actionId,
  capability,
  title,
  explanation,
  target,
  expectedEffect,
  risk = RISK.REVERSIBLE,
  sourceFindingIds = [],
  evidence = {},
  now = () => Date.now(),
  ttlMs = PROPOSAL_TTL_MS,
  authorityComplete = false,
  notExecutableReason = "Atlas Care has no executor. This describes an action; it cannot perform one.",
}) {
  const createdAtMs = now();
  // A malformed TTL must not produce a malformed proposal. Zero, negative,
  // fractional and out-of-range values are refused here rather than silently
  // yielding an expiresAt at or before createdAt.
  if (!Number.isSafeInteger(ttlMs) || ttlMs < TTL_BOUNDS.minMs || ttlMs > TTL_BOUNDS.maxMs) {
    throw new Error(
      `ttlMs must be a safe integer between ${TTL_BOUNDS.minMs} and ${TTL_BOUNDS.maxMs}; received ${ttlMs}`,
    );
  }
  const durable = assertDurableTarget(target);

  const proposal = {
    schemaVersion: ACTION_SCHEMA_VERSION,
    actionId,
    createdAt: new Date(createdAtMs).toISOString(),
    expiresAt: new Date(createdAtMs + ttlMs).toISOString(),
    capability,
    title,
    explanation,
    target: {
      identityKey: target?.identityKey ?? null,
      label: target?.label ?? null,
      identityKind: durable.ok ? durable.kind : null,
      durable: durable.ok,
    },
    // What was measured, when, and by what -- kept separate from the target so
    // nobody can mistake evidence (which includes non-durable pids) for
    // identity (which may not).
    targetEvidence: {
      measuredAt: evidence.measuredAt ?? null,
      metric: evidence.metric ?? null,
      observedProcessIds: evidence.observedProcessIds ?? [],
      processIdsAreNotIdentity:
        "Process ids are recorded as evidence of what was measured. They are reused by the operating " +
        "system and must never be used to aim an action.",
      complete: authorityComplete,
    },
    sourceFindingIds,
    expectedEffect,
    risk,
    requiresApproval: true,
    // Not parameters. See above.
    executable: false,
    notExecutableReason,
    execution: null,
    exclusiveTarget: true,
    verificationPlan: buildVerificationPlan({ capability, expectedEffect, targetIdentityKey: target?.identityKey ?? null }),
    authority: { complete: false, reason: "no action has been taken, so there is nothing to vouch for" },
  };

  proposal.digest = digestOf(proposal);
  return proposal;
}

/**
 * What a future executor would have to prove.
 *
 * `inadmissible` is the load-bearing field. the caller learned this the hard
 * way and encodes it as a distinct `verifying` state between "exited 0" and
 * "verified": a clean exit buys the right to be checked, nothing more.
 */
export function buildVerificationPlan({ capability, expectedEffect, targetIdentityKey }) {
  return {
    schemaVersion: ACTION_SCHEMA_VERSION,
    postcondition: expectedEffect,
    // The structured, approved definition of success. Inside the proposal and
    // therefore inside the digest, so a caller cannot redefine what "worked"
    // means after the fact.
    approvedPostcondition: approvedQuitPostcondition(targetIdentityKey),
    // The read-back must not be the thing that did the work.
    independentReadBack: {
      source: "re-run the same read-only probes that produced the original measurement",
      mustDifferFromExecutor: true,
    },
    deadlineMs: 30_000,
    inadmissibleEvidence: [
      "the command exited zero",
      "the executor reported success",
      "no error was raised",
    ],
    admissibleOutcomes: ["success", "failed", "partial", "unknown"],
    requiresBeforeAndAfter: true,
    capability,
  };
}

/**
 * The state machine a future executor must follow.
 *
 * There is deliberately NO `executing -> verified` edge. A clean exit moves to
 * `verifying` and buys only the right to be checked. This is the shape ATLAS
 * Bridge arrived at after the same mistake, and encoding it as transitions
 * rather than convention means the shortcut cannot be taken by accident.
 */
export const ACTION_STATES = Object.freeze({
  proposed: ["approved", "expired", "withdrawn"],
  approved: ["executing", "expired", "withdrawn"],
  executing: ["verifying", "failed"],
  verifying: ["verified", "failed", "partial", "unknown"],
  verified: [],
  failed: [],
  partial: [],
  unknown: [],
  expired: [],
  withdrawn: [],
});

export function canTransition(from, to) {
  return Array.isArray(ACTION_STATES[from]) && ACTION_STATES[from].includes(to);
}

/**
 * A verification plan with nothing to check would pass vacuously. Refusing an
 * empty plan at construction is what stops "nothing to verify" from silently
 * standing in for "verified".
 */
export function assertUsablePlan(plan) {
  if (!plan?.postcondition || String(plan.postcondition).trim().length < 10) {
    return { ok: false, reason: "a verification plan needs a stated postcondition; an empty plan passes vacuously" };
  }
  if (!plan.independentReadBack?.source) {
    return { ok: false, reason: "a verification plan needs an independent read-back source" };
  }
  if (plan.independentReadBack.mustDifferFromExecutor !== true) {
    return { ok: false, reason: "verification must not be performed by whatever did the work" };
  }
  return { ok: true };
}

/**
 * The complete evidence a verification outcome must carry.
 *
 * CORRECTED after review. `verificationOutcome` previously accepted
 * `{ status: "success", evidence: { reMeasured: true } }` -- a CLAIM, not
 * evidence. A boolean asserting that something was re-measured is exactly the
 * executor self-report the whole contract exists to reject.
 *
 * Evidence must be independently attributable: it must say what was expected,
 * what was actually observed, who observed it, from what source, when, and
 * whether the two matched. Every one of those is required, because any one
 * missing is enough to make the rest unfalsifiable.
 */
export const VERIFICATION_EVIDENCE_FIELDS = Object.freeze([
  "schemaVersion",
  "actionId",
  "proposalDigest",
  "verifierIdentity",
  "executorIdentity",
  "readBackSource",
  "observedResult",
  "claimedComparison",
]);

/** Things that are never evidence, however confidently they are reported. */
export const INADMISSIBLE_EVIDENCE = Object.freeze([
  "the command exited zero",
  "the executor reported success",
  "no error was raised",
  "a boolean asserting the work was done",
]);

/**
 * Check evidence structurally, temporally, and against the APPROVED proposal.
 *
 * THE CURRENT SCHEMA, stated plainly because these comments previously
 * described fields that no longer exist:
 *
 *   - `approvedPostcondition` exists ONLY in the proposal. Evidence cannot
 *     carry, restate or redefine it. There is no `expectedResult` field in the
 *     evidence envelope and no "audit metadata" copy of the expectation --
 *     both were removed, because a second copy of the success criterion is a
 *     second place for it to disagree.
 *   - `observedAt` exists ONLY in `observedResult`. There is no `measuredAt` on
 *     the envelope and therefore no equality rule between two times; the single
 *     observation time is what gets ordered against execution.
 *   - Evidence binds to its proposal through `actionId` and `proposalDigest`,
 *     nothing else.
 *   - `claimedComparison` is DIAGNOSTIC ONLY. The real comparison is computed
 *     here from the proposal's approved postcondition and the observed result.
 *     What the caller claims is never read as the answer.
 *
 * The history of how it got here -- caller-supplied expectations, an unenforced
 * second timestamp, an open envelope, an unrevalidated proposal -- is kept in
 * the decision record rather than repeated as stale commentary on live code.
 */
export function validateEvidence({ evidence, proposal, executedAt = null }) {
  // 1. The proposal must be one this version understands, revalidated here.
  if (!proposal) return { ok: false, reason: "the proposal being verified must be supplied" };
  const shape = validateProposalShape(proposal);
  if (!shape.ok) return { ok: false, reason: `the proposal is malformed — ${shape.errors.join("; ")}` };
  if (proposal.digest !== digestOf(proposal)) {
    return { ok: false, reason: "the proposal's own digest does not match its contents" };
  }

  // 2. The evidence envelope must be exactly the supported shape, at every depth.
  const evidenceErrors = validateEvidenceShape(evidence);
  if (evidenceErrors.length > 0) {
    return { ok: false, reason: `the evidence shape is invalid — ${evidenceErrors.join("; ")}` };
  }

  // 3. Bindings, each compared against its authority.
  if (evidence.actionId !== proposal.actionId) {
    return { ok: false, reason: "the evidence describes a different action" };
  }
  if (evidence.proposalDigest !== digestOf(proposal)) {
    return { ok: false, reason: "the evidence is bound to a different version of the proposal" };
  }

  // 4. Temporal ordering, from the ONE authoritative observation time and the
  //    shared execution-window rule.
  //
  //    Execution was previously checked against the proposal's EXPIRY but not
  //    its CREATION, so an execution dated before the proposal existed could be
  //    verified against it -- authorising work retroactively.
  if (executedAt === null || executedAt === undefined) {
    return { ok: false, reason: "executedAt is required — without it, nothing proves the read-back followed the work" };
  }
  // ONE timestamp rule, shared with the contract schema. A canonical UTC string
  // or a safe-integer epoch millisecond value -- nothing else.
  const executed = resolveInstant(executedAt, "executedAt");
  if (!executed.ok) return { ok: false, reason: executed.reason };
  const executedMs = executed.ms;
  // Both proposal and evidence timestamps have already passed canonical
  // validation above, so these parses cannot yield NaN.
  const observedMs = Date.parse(evidence.observedResult.observedAt);
  const windowProblem = checkExecutionWindow(proposal, executedMs, observedMs);
  if (windowProblem) return { ok: false, reason: windowProblem };

  // 5. The comparison is COMPUTED against the approved postcondition.
  const computed = comparePostconditions(
    proposal.verificationPlan.approvedPostcondition,
    evidence.observedResult,
    { targetIdentityKey: proposal.target.identityKey, capability: proposal.capability },
  );
  if (computed.comparison !== "matched") {
    return { ok: false, reason: `the results do not match: ${computed.reason ?? computed.comparison}`, computed };
  }
  return { ok: true, computed };
}

/**
 * Outcome shape a future verifier must return. Nothing produces one this
 * sprint, because nothing executes.
 *
 * `success` requires evidence that passes `validateEvidence` AND an explicit
 * `matched` comparison. Absence of a mismatch is not a match.
 */
export function verificationOutcome({ status, evidence = null, mismatchReason = null, proposal = null, executedAt = null }) {
  if (!["success", "failed", "partial", "unknown"].includes(status)) {
    throw new Error(`"${status}" is not an admissible verification outcome`);
  }
  let computed = null;
  if (status === "success") {
    const check = validateEvidence({ evidence, proposal, executedAt });
    if (!check.ok) {
      throw new Error(`a success outcome requires independent read-back evidence — ${check.reason}`);
    }
    computed = check.computed;
  }
  return {
    schemaVersion: ACTION_SCHEMA_VERSION,
    status,
    evidence,
    // What Atlas Care computed, kept separate from what the caller claimed.
    computedComparison: computed?.comparison ?? null,
    claimedComparison: evidence?.claimedComparison ?? null,
    mismatchReason: mismatchReason ?? computed?.reason ?? null,
    // Never set this sprint: nothing has been verified because nothing ran.
    verifiedAt: null,
  };
}

export { validateProposalShape, comparePostconditions, approvedQuitPostcondition, validateEvidenceShape, POSTCONDITION_SCHEMA_VERSION, EVIDENCE_SCHEMA_VERSION, TTL_BOUNDS };

