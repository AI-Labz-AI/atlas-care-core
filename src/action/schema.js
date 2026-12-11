// Adapter over the recursive contract schema.
//
// Structure validation now lives in one place (`contract-schema.js`), declared
// rather than hand-written per level. This file keeps the names the rest of the
// code already uses and adds the capability-specific semantics on top.

import {
  validate, PROPOSAL, VERIFICATION_EVIDENCE, APPROVAL_RECEIPT, APPROVED_POSTCONDITION,
  OBSERVED_POSTCONDITION, checkCapabilitySemantics, CAPABILITY_RULES,
  ACTION_SCHEMA_VERSION, POSTCONDITION_SCHEMA_VERSION, EVIDENCE_SCHEMA_VERSION,
  APPROVAL_SCHEMA_VERSION, SUPPORTED_CAPABILITIES, SUPPORTED_RISKS, TTL_BOUNDS,
} from "./contract-schema.js";

export {
  ACTION_SCHEMA_VERSION, POSTCONDITION_SCHEMA_VERSION, EVIDENCE_SCHEMA_VERSION,
  APPROVAL_SCHEMA_VERSION, SUPPORTED_CAPABILITIES, SUPPORTED_RISKS, TTL_BOUNDS,
  CAPABILITY_RULES,
};

/**
 * Full proposal validation: structure at every depth, then capability meaning.
 * Structure first, so semantic rules never have to defend against types.
 */
export function validateProposalShape(proposal) {
  const errors = validate(PROPOSAL, proposal, "proposal");
  if (errors.length > 0) return { ok: false, errors };
  const semantic = checkCapabilitySemantics(proposal);
  return semantic.length > 0 ? { ok: false, errors: semantic } : { ok: true };
}

export function validateEvidenceShape(evidence) {
  return validate(VERIFICATION_EVIDENCE, evidence, "evidence");
}

export function validateReceiptShape(receipt) {
  return validate(APPROVAL_RECEIPT, receipt, "receipt");
}

export function validateApprovedPostcondition(value, { targetIdentityKey, capability } = {}) {
  const errors = validate(APPROVED_POSTCONDITION, value, "approvedPostcondition");
  if (errors.length > 0) return errors;
  if (targetIdentityKey && value.targetIdentityKey !== targetIdentityKey) {
    errors.push("approvedPostcondition names a different target than the proposal");
  }
  const rules = CAPABILITY_RULES[capability];
  if (rules) {
    const problem = rules.approvedPostcondition(value);
    if (problem) errors.push(problem);
  }
  return errors;
}

export function validatePostcondition(name, value) {
  return validate(OBSERVED_POSTCONDITION, value, name);
}

/** The one approved meaning of a successful application.quit. */
export function approvedQuitPostcondition(targetIdentityKey) {
  return Object.freeze({
    schemaVersion: POSTCONDITION_SCHEMA_VERSION,
    targetIdentityKey,
    running: false,
    observedProcessCount: 0,
  });
}

/** Compare an observation against an approved postcondition, by capability. */
export function comparePostconditions(approved, observed, { targetIdentityKey, capability = "application.quit" } = {}) {
  const problems = [
    ...validate(APPROVED_POSTCONDITION, approved, "approvedPostcondition"),
    ...validate(OBSERVED_POSTCONDITION, observed, "observedResult"),
  ];
  if (problems.length > 0) return { comparison: "indeterminate", reason: problems.join("; ") };
  if (targetIdentityKey && approved.targetIdentityKey !== targetIdentityKey) {
    return { comparison: "mismatched", reason: "the approved postcondition is about a different target" };
  }
  const rules = CAPABILITY_RULES[capability];
  if (!rules) return { comparison: "indeterminate", reason: `no comparator for capability "${capability}"` };
  return rules.compare(approved, observed);
}
