// Approval receipts — bound to an exact proposal, and never consumable here.
//
// NOTHING IN THIS SPRINT CAN BE EXECUTED OR CONSUMED. Every receipt this code
// can produce is `status: "non-consumable"`, because there is no executor for
// it to authorize. `consume()` exists so the one-time-use semantics are
// designed and tested now, and it refuses every receipt this sprint can build.
//
// THE RULE THAT SHAPES EVERYTHING HERE
//
// An approval binds to the PROPOSAL'S DIGEST, never to an action type, a target
// label, or a capability name. Approving "stop Chrome" as a category would let
// any later proposal calling itself that inherit the approval. Approving
// digest `a1b2c3…` authorizes exactly the bytes a person was shown -- including
// the title and explanation they read, which is why those are inside the digest.
//
// Every validation failure is a REFUSAL, never a downgrade. There is no path
// through this file that turns a bad receipt into a weaker-but-usable one.

import { createHash } from "node:crypto";

import { ACTION_SCHEMA_VERSION, SUPPORTED_ACTION_SCHEMAS, canonicalize, digestOf, hasExactProposalFields } from "./proposal.js";
import { validateProposalShape, validateReceiptShape, TTL_BOUNDS } from "./schema.js";
import { receiptProposalRelationship } from "./contract-schema.js";

export const APPROVAL_SCHEMA_VERSION = "atlas-care.approval/1";
export const SUPPORTED_APPROVAL_SCHEMAS = Object.freeze([APPROVAL_SCHEMA_VERSION]);

/** Approvals are short-lived on purpose: they authorize a measured moment. */
export const APPROVAL_TTL_MS = 2 * 60 * 1000;

export const APPROVAL_STATUS = Object.freeze({
  /** The only status this sprint can produce. */
  NON_CONSUMABLE: "non-consumable",
  PENDING: "pending",
  CONSUMED: "consumed",
  REVOKED: "revoked",
});

/**
 * Which statuses may ever authorize execution.
 *
 * CORRECTED after review. Validation previously rejected only REVOKED and
 * CONSUMED, so an unknown status like "banana" survived, and a NON_CONSUMABLE
 * receipt -- whose entire declared meaning is that it authorizes nothing --
 * returned valid:true against an executable proposal.
 *
 * The list is what may authorize, not what may not. An unrecognised status
 * therefore fails by default rather than by omission.
 */
export const AUTHORIZING_STATUSES = Object.freeze([APPROVAL_STATUS.PENDING]);

export function isRecognisedStatus(status) {
  return Object.values(APPROVAL_STATUS).includes(status);
}

export const REFUSAL = Object.freeze({
  EXPIRED: "approval-expired",
  PROPOSAL_EXPIRED: "proposal-expired",
  DIGEST_MISMATCH: "digest-mismatch",
  ACTION_ID_MISMATCH: "action-id-mismatch",
  TARGET_MISMATCH: "target-mismatch",
  UNSUPPORTED_SCHEMA: "unsupported-schema",
  ALREADY_CONSUMED: "already-consumed",
  MISSING_AUTHORITY: "missing-authority",
  NOT_EXECUTABLE: "proposal-not-executable",
  INCOMPLETE_MEASUREMENT: "proposal-measurement-incomplete",
  REVOKED: "approval-revoked",
  UNKNOWN_STATUS: "unrecognised-status",
  NON_AUTHORIZING_STATUS: "status-cannot-authorize",
  MALFORMED_PROPOSAL: "proposal-shape-invalid",
});

/**
 * Issue a receipt for a specific proposal.
 *
 * `status` is hard-coded NON_CONSUMABLE. It is not a parameter, so this sprint
 * cannot mint an authorizing receipt even by accident.
 */
export function issueReceipt({
  proposal,
  approvingAuthority,
  scope = "single-action",
  now = () => Date.now(),
  ttlMs = APPROVAL_TTL_MS,
}) {
  const approvedAtMs = now();
  if (!Number.isSafeInteger(ttlMs) || ttlMs < TTL_BOUNDS.minMs || ttlMs > TTL_BOUNDS.maxMs) {
    throw new Error(`ttlMs must be a safe integer between ${TTL_BOUNDS.minMs} and ${TTL_BOUNDS.maxMs}; received ${ttlMs}`);
  }

  // The proposal must be one this version understands BEFORE anything is issued
  // for it. Issuing an approval for an artifact you have not validated is
  // approving something you have not read.
  const proposalCheck = validateProposalShape(proposal);
  if (!proposalCheck.ok) {
    throw new Error(`cannot issue a receipt for an invalid proposal: ${proposalCheck.errors.join("; ")}`);
  }
  if (proposal.digest !== digestOf(proposal)) {
    throw new Error("cannot issue a receipt: the proposal's stated digest does not match its contents");
  }

  const proposalCreatedMs = Date.parse(proposal.createdAt);
  const proposalExpiryMs = Date.parse(proposal.expiresAt);
  if (approvedAtMs < proposalCreatedMs) {
    throw new Error("cannot issue a receipt dated before the proposal was created");
  }
  if (approvedAtMs >= proposalExpiryMs) {
    throw new Error("cannot issue a receipt for a proposal that has already expired");
  }

  // REFUSE rather than clamp.
  //
  // Silently shortening the requested authority duration would mean the caller
  // and the artifact disagree about how long the approval lasts, and the caller
  // would have no way to know. A refusal is surprising once; a silent clamp is
  // surprising every time someone reads the receipt.
  if (approvedAtMs + ttlMs > proposalExpiryMs) {
    throw new Error(
      `a receipt lasting ${ttlMs}ms would outlive the proposal, which expires in ` +
        `${proposalExpiryMs - approvedAtMs}ms; request a shorter ttlMs rather than having it silently clamped`,
    );
  }

  const receipt = {
    schemaVersion: APPROVAL_SCHEMA_VERSION,
    approvalId: `apr_${createHash("sha256")
      .update(`${proposal.actionId}:${approvedAtMs}:${proposal.digest}`)
      .digest("hex")
      .slice(0, 16)}`,
    actionId: proposal.actionId,
    // The binding. Not the type, not the label -- the exact bytes.
    actionDigest: proposal.digest,
    targetIdentityKey: proposal.target?.identityKey ?? null,
    approvedAt: new Date(approvedAtMs).toISOString(),
    expiresAt: new Date(approvedAtMs + ttlMs).toISOString(),
    approvingAuthority,
    scope,
    oneTimeUse: true,
    status: APPROVAL_STATUS.NON_CONSUMABLE,
    nonConsumableReason:
      "Atlas Care has no executor. This receipt records what a person would be agreeing to; " +
      "it authorizes nothing and cannot be consumed.",
    consumedAt: null,
  };
  // A receipt this code emits must satisfy the same schema everything else is
  // held to. If issuance can produce something validation would reject, one of
  // the two is wrong and it must surface here, not later.
  const errors = [
    ...validateReceiptShape(receipt),
    ...receiptProposalRelationship(receipt, proposal),
  ];
  if (errors.length > 0) throw new Error(`issueReceipt produced an invalid receipt: ${errors.join("; ")}`);
  return receipt;
}

/**
 * Structural and SEMANTIC well-formedness, from the one declarative schema.
 *
 * The previous version checked field NAMES only, so a receipt with an invalid
 * `approvedAt`, `oneTimeUse: false`, an arbitrary `scope`, a malformed digest,
 * or a `consumedAt` contradicting its own status all returned wellFormed:true.
 * "Every key is present" is not well-formed.
 */
export function hasExactFields(receipt) {
  const errors = validateReceiptShape(receipt);
  return errors.length === 0 ? { ok: true } : { ok: false, detail: errors.join("; ") };
}

/**
 * Validate a receipt against the proposal it claims to authorize.
 *
 * Order matters only for the quality of the message; every check is fatal.
 * Returns `{ valid: false, refusal, detail }` or `{ valid: true }`.
 */
export function validateReceipt({ receipt, proposal, now = () => Date.now(), consumedIds = new Set() }) {
  const refuse = (refusal, detail) => ({ valid: false, refusal, detail });

  const shape = hasExactFields(receipt);
  if (!shape.ok) {
    return refuse(REFUSAL.UNSUPPORTED_SCHEMA, `receipt shape is not exactly the supported set — ${shape.detail}`);
  }
  if (!SUPPORTED_APPROVAL_SCHEMAS.includes(receipt?.schemaVersion)) {
    return refuse(REFUSAL.UNSUPPORTED_SCHEMA, `approval schema "${receipt?.schemaVersion}" is not supported`);
  }
  if (!SUPPORTED_ACTION_SCHEMAS.includes(proposal?.schemaVersion)) {
    return refuse(REFUSAL.UNSUPPORTED_SCHEMA, `action schema "${proposal?.schemaVersion}" is not supported`);
  }
  if (!receipt.approvingAuthority) {
    return refuse(REFUSAL.MISSING_AUTHORITY, "no approving authority is recorded");
  }
  // The proposal's shape is validated too. An unknown proposal field must not
  // ride along inside a digest that happens to match.
  const proposalShape = hasExactProposalFields(proposal);
  if (!proposalShape.ok) {
    return refuse(REFUSAL.MALFORMED_PROPOSAL, `proposal shape is not exactly the supported set — ${proposalShape.detail}`);
  }
  // NESTED shapes too. Top-level exactness was not enough: target.command,
  // execution.command and verificationPlan.independentReadBack.trustExecutor
  // all passed, being hashed but never understood. Validated HERE, at the
  // authorization boundary, not only at construction -- a proposal can be built
  // anywhere but may only be approved through this path.
  const nested = validateProposalShape(proposal);
  if (!nested.ok) {
    return refuse(REFUSAL.MALFORMED_PROPOSAL, `proposal contains fields this schema version does not define — ${nested.errors.join("; ")}`);
  }

  // Status is checked against what MAY authorize, so anything unrecognised
  // fails by default rather than by omission.
  if (!isRecognisedStatus(receipt.status)) {
    return refuse(REFUSAL.UNKNOWN_STATUS, `"${receipt.status}" is not a recognised approval status`);
  }
  if (receipt.status === APPROVAL_STATUS.REVOKED) {
    return refuse(REFUSAL.REVOKED, "this approval was revoked");
  }
  if (receipt.status === APPROVAL_STATUS.CONSUMED || receipt.consumedAt || consumedIds.has(receipt.approvalId)) {
    return refuse(REFUSAL.ALREADY_CONSUMED, "this approval has already been used");
  }
  if (!AUTHORIZING_STATUSES.includes(receipt.status)) {
    return refuse(
      REFUSAL.NON_AUTHORIZING_STATUS,
      receipt.status === APPROVAL_STATUS.NON_CONSUMABLE
        ? receipt.nonConsumableReason ?? "this receipt authorizes nothing"
        : `a receipt with status "${receipt.status}" cannot authorize execution`,
    );
  }
  // Cross-artifact relationships, from the one shared definition so issuance,
  // well-formedness and validation cannot drift apart.
  const relationship = receiptProposalRelationship(receipt, proposal);
  if (relationship.length > 0) {
    const refusal = relationship[0].includes("different action")
      ? REFUSAL.ACTION_ID_MISMATCH
      : relationship[0].includes("different target")
        ? REFUSAL.TARGET_MISMATCH
        : REFUSAL.EXPIRED;
    return refuse(refusal, relationship.join("; "));
  }

  // The binding check. Recomputed from the proposal in hand, never trusted from
  // the proposal's own `digest` field -- otherwise an attacker could edit the
  // proposal and its stated digest together.
  const recomputed = digestOf(proposal);
  if (receipt.actionDigest !== recomputed) {
    return refuse(
      REFUSAL.DIGEST_MISMATCH,
      "the proposal has changed since it was approved; the approval covers different content",
    );
  }

  const nowMs = now();
  if (Date.parse(receipt.expiresAt) <= nowMs) {
    return refuse(REFUSAL.EXPIRED, "this approval has expired");
  }
  if (Date.parse(proposal.expiresAt) <= nowMs) {
    return refuse(REFUSAL.PROPOSAL_EXPIRED, "the measurement behind this proposal is stale; re-measure first");
  }
  // An approval may never outlive the thing it approves. Otherwise a receipt
  // could still validate against a proposal whose evidence has already gone
  // stale -- authority surviving its own basis.
  if (Date.parse(receipt.expiresAt) > Date.parse(proposal.expiresAt)) {
    return refuse(
      REFUSAL.EXPIRED,
      "the approval outlives the proposal it covers; an approval may never be valid longer than its evidence",
    );
  }

  if (proposal.executable !== true) {
    return refuse(REFUSAL.NOT_EXECUTABLE, proposal.notExecutableReason ?? "this proposal is not executable");
  }
  if (proposal.targetEvidence?.complete !== true) {
    return refuse(
      REFUSAL.INCOMPLETE_MEASUREMENT,
      "the measurement behind this proposal was partial or unknown, so it cannot be acted on",
    );
  }

  return { valid: true };
}

/**
 * Attempt to consume a receipt.
 *
 * This sprint's receipts are all NON_CONSUMABLE, so this always refuses. It
 * exists so replay prevention is designed and tested before an executor could
 * rely on it, and so the refusal is provable rather than assumed.
 */
export function consume({ receipt, proposal, now = () => Date.now(), consumedIds = new Set() }) {
  const validation = validateReceipt({ receipt, proposal, now, consumedIds });
  if (!validation.valid) return { consumed: false, ...validation };

  if (receipt.status === APPROVAL_STATUS.NON_CONSUMABLE) {
    return { consumed: false, valid: false, refusal: REFUSAL.NOT_EXECUTABLE, detail: receipt.nonConsumableReason };
  }

  consumedIds.add(receipt.approvalId);
  return {
    consumed: true,
    receipt: { ...receipt, status: APPROVAL_STATUS.CONSUMED, consumedAt: new Date(now()).toISOString() },
  };
}

/**
 * STRUCTURAL AND INTERNAL-SEMANTIC VALIDITY ONLY. This function does not, and
 * must not, answer whether a receipt authorizes execution.
 *
 * CORRECTED after review. This previously returned
 *   { wellFormed: true, authorizes: true }
 * for a bare `pending` receipt with NO proposal supplied -- an authorization
 * claim made without a proposal to check against, without any digest, action or
 * target relationship, without knowing whether the proposal was still fresh or
 * its measurement complete, and without `validateReceipt` ever being called.
 * Worse, it said `authorizes: true` for the very same receipt/proposal pair that
 * `validateReceipt` refused, so the two functions openly disagreed about the
 * only question that matters.
 *
 * The result is now `authorizingStatus`, named for exactly what it observes:
 * the receipt's status is one that is *capable of reaching* the authorization
 * checks. It is diagnostic. It is not permission, and it is not a precondition
 * anything may act on.
 *
 * `validateReceipt` is the sole authorization decision, and it is the only
 * function permitted to return `valid: true` for that question. `consume` calls
 * `validateReceipt`, never this.
 */
export function isWellFormed({ receipt, proposal }) {
  const errors = validateReceiptShape(receipt);
  if (errors.length > 0) return { wellFormed: false, detail: errors.join("; ") };

  // Standalone well-formedness stops here. With a proposal in hand, "well
  // formed" must mean "well formed FOR THIS PROPOSAL" -- previously a receipt
  // naming a different action or a different target still returned true,
  // because only the digest was compared.
  if (proposal) {
    const proposalCheck = validateProposalShape(proposal);
    if (!proposalCheck.ok) {
      return { wellFormed: false, detail: `the supplied proposal is invalid: ${proposalCheck.errors.join("; ")}` };
    }
    if (proposal.digest !== digestOf(proposal)) {
      return { wellFormed: false, detail: "the proposal's stated digest does not match its contents" };
    }
    if (receipt.actionDigest !== digestOf(proposal)) {
      return { wellFormed: false, detail: "the receipt does not describe this proposal" };
    }
    const relationship = receiptProposalRelationship(receipt, proposal);
    if (relationship.length > 0) return { wellFormed: false, detail: relationship.join("; ") };
  }

  // DIAGNOSTIC ONLY -- see the contract note above. This says the status could
  // reach the authorization checks, not that it would survive them.
  return { wellFormed: true, authorizingStatus: AUTHORIZING_STATUSES.includes(receipt.status) };
}

/** Stable serialization, for tests and for anything that stores a receipt. */
export function serializeReceipt(receipt) {
  return canonicalize(receipt);
}

export { ACTION_SCHEMA_VERSION };
