// One recursive, declarative schema system for every contract object.
//
// WHY THIS REPLACES THE PREVIOUS DESIGN
//
// Validation was split: an exact-set check on a proposal's top level, plus
// nested checks someone had to remember to write. Four review rounds found the
// same bug at four depths, each time in whatever layer had not been remembered:
//
//   round 1  the digest covered only an allowlist of top-level fields
//   round 2  the top level was exact-set but nested objects were not
//   round 3  nested objects were closed but the evidence envelope was not
//   round 4  the envelope was closed but its own top-level VALUES were unchecked
//             -- an invalid `expiresAt` parsed to NaN, and `NaN <= now` is
//             false, so a malformed proposal was permanently "not expired"
//
// Each fix was correct and local, and the next round found the same mistake one
// layer over. A pattern that recurs at every depth is not a series of bugs; it
// is a missing abstraction.
//
// So: schemas are DECLARED, and one recursive validator walks them. Objects are
// closed by construction — an unknown field at any depth fails without anyone
// remembering to check for it — and every leaf is typed, so a value can never
// reach a comparison without having been parsed.
//
// Capability-specific SEMANTICS stay separate and explicit (see
// `CAPABILITY_RULES`). Structure and meaning are different questions, and
// mixing them is how a validator quietly starts approving things.
//
// Zero dependencies, as everywhere else in this project.

import { describeKey, isDurableIdentity } from "../assess/identity-contract.js";

// ---------------------------------------------------------------------------
// Type constructors
// ---------------------------------------------------------------------------

export const t = {
  string: ({ minLength = 1, pattern = null, oneOf = null } = {}) => ({ kind: "string", minLength, pattern, oneOf }),
  boolean: ({ is = null } = {}) => ({ kind: "boolean", is }),
  integer: ({ min = null, max = null } = {}) => ({ kind: "integer", min, max }),
  /**
   * A CANONICAL UTC timestamp: exactly what `new Date(ms).toISOString()`
   * emits, and nothing else. Not merely "something Date.parse accepts".
   */
  timestamp: () => ({ kind: "timestamp" }),
  literalNull: () => ({ kind: "null" }),
  array: (items, { unique = false, minItems = 0, maxItems = null } = {}) => ({ kind: "array", items, unique, minItems, maxItems }),
  /** Closed by construction: unknown keys are an error, always. */
  object: (fields, { invariants = [] } = {}) => ({ kind: "object", fields, invariants }),
  /** Value may be one of several shapes. Used sparingly. */
  union: (options) => ({ kind: "union", options }),
  optional: (inner) => ({ kind: "optional", inner }),
};

// ---------------------------------------------------------------------------
// The recursive validator
// ---------------------------------------------------------------------------

/** Returns an array of human-readable errors. Empty means valid. */
/**
 * Is this string the one canonical UTC form the contract accepts?
 *
 * `YYYY-MM-DDTHH:mm:ss.sssZ` -- exactly what `Date.prototype.toISOString`
 * emits, and nothing else. Shared by the `timestamp` schema type and by every
 * caller that takes an instant from outside a validated artifact, so there is
 * one rule rather than two that drift apart.
 */
export function isCanonicalTimestamp(value) {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString() === value;
}

/**
 * Resolve an externally-supplied instant to epoch milliseconds, or explain why
 * it is not usable.
 *
 * Two forms are accepted and no others:
 *   - a SAFE INTEGER epoch-millisecond number. Fractional values are refused:
 *     a sub-millisecond execution time is precision this system does not have,
 *     and accepting it would let two artifacts disagree after rounding.
 *   - a CANONICAL UTC string, the same form the contract schema requires.
 *
 * CORRECTED after review. `validateEvidence` previously did
 *   typeof x === "number" ? x : Date.parse(x)
 * which accepted every locale, slash, RFC-1123 and offset string the schema had
 * just been tightened to reject, plus fractional numbers. The contract said one
 * thing at the artifact boundary and another at the API boundary.
 */
export function resolveInstant(value, label) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { ok: false, reason: `${label} is not a finite number` };
    if (!Number.isSafeInteger(value)) {
      return {
        ok: false,
        reason: `${label} must be a whole number of epoch milliseconds within the safe integer range`,
      };
    }
    return { ok: true, ms: value };
  }
  if (typeof value === "string") {
    if (!isCanonicalTimestamp(value)) {
      return {
        ok: false,
        reason: `${label} must be a canonical UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ), not "${value}"`,
      };
    }
    return { ok: true, ms: Date.parse(value) };
  }
  return { ok: false, reason: `${label} must be a canonical UTC timestamp string or an epoch-millisecond integer` };
}

export function validate(schema, value, path = "value") {
  switch (schema.kind) {
    case "optional":
      return value === undefined ? [] : validate(schema.inner, value, path);

    case "null":
      return value === null ? [] : [`${path} must be null`];

    case "string": {
      if (typeof value !== "string") return [`${path} must be a string`];
      const errors = [];
      if (value.length < schema.minLength) errors.push(`${path} must be at least ${schema.minLength} character(s)`);
      if (schema.pattern && !schema.pattern.test(value)) errors.push(`${path} does not match the required form`);
      if (schema.oneOf && !schema.oneOf.includes(value)) {
        errors.push(`${path} must be one of: ${schema.oneOf.join(", ")}`);
      }
      return errors;
    }

    case "boolean": {
      if (typeof value !== "boolean") return [`${path} must be a boolean`];
      if (schema.is !== null && value !== schema.is) return [`${path} must be ${schema.is}`];
      return [];
    }

    case "integer": {
      if (!Number.isSafeInteger(value)) return [`${path} must be a safe integer`];
      const errors = [];
      if (schema.min !== null && value < schema.min) errors.push(`${path} must be at least ${schema.min}`);
      if (schema.max !== null && value > schema.max) errors.push(`${path} must be at most ${schema.max}`);
      return errors;
    }

    case "timestamp": {
      // Round-trip equality against Date.prototype.toISOString.
      //
      // "Date.parse-compatible" was too weak for a security artifact:
      // "March 4, 2020", "2020/03/04", RFC-1123 strings and offset forms like
      // "+05:00" all parsed, so two artifacts could describe the same instant
      // in different notations, or an ambiguous one in a notation whose
      // meaning depends on the engine. One canonical UTC representation
      // removes the question.
      if (typeof value !== "string") return [`${path} must be a canonical UTC timestamp string`];
      const parsed = Date.parse(value);
      if (!Number.isFinite(parsed)) return [`${path} is not a parseable timestamp`];
      if (!isCanonicalTimestamp(value)) {
        return [`${path} is not in canonical UTC form (YYYY-MM-DDTHH:mm:ss.sssZ)`];
      }
      return [];
    }

    case "array": {
      if (!Array.isArray(value)) return [`${path} must be an array`];
      const errors = [];
      if (value.length < schema.minItems) errors.push(`${path} must have at least ${schema.minItems} item(s)`);
      if (schema.maxItems !== null && value.length > schema.maxItems) {
        errors.push(`${path} must have at most ${schema.maxItems} item(s)`);
      }
      if (schema.unique && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
        errors.push(`${path} must not contain duplicates`);
      }
      value.forEach((item, index) => errors.push(...validate(schema.items, item, `${path}[${index}]`)));
      return errors;
    }

    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return [`${path} must be an object`];
      }
      const errors = [];
      const declared = Object.keys(schema.fields);
      for (const key of Object.keys(value)) {
        if (!declared.includes(key)) errors.push(`${path}.${key} is not a field of this schema version`);
      }
      for (const [key, fieldSchema] of Object.entries(schema.fields)) {
        if (!(key in value)) {
          if (fieldSchema.kind !== "optional") errors.push(`${path}.${key} is missing`);
          continue;
        }
        errors.push(...validate(fieldSchema, value[key], `${path}.${key}`));
      }
      // Cross-field invariants run only on a structurally sound object, so they
      // never have to defend against types.
      if (errors.length === 0) {
        for (const invariant of schema.invariants) {
          const problem = invariant(value, path);
          if (problem) errors.push(problem);
        }
      }
      return errors;
    }

    case "union": {
      for (const option of schema.options) {
        if (validate(option, value, path).length === 0) return [];
      }
      return [`${path} does not match any supported shape`];
    }

    default:
      return [`${path} has an unrecognised schema kind`];
  }
}

// ---------------------------------------------------------------------------
// Shared leaf types
// ---------------------------------------------------------------------------

export const SHA256_HEX = /^[0-9a-f]{64}$/;
const IDENTITY_KEY = /^(?:bundle:[0-9a-f]{12}|pid:\d+)$/;

export const ACTION_SCHEMA_VERSION = "atlas-care.action/1";
export const APPROVAL_SCHEMA_VERSION = "atlas-care.approval/1";
export const POSTCONDITION_SCHEMA_VERSION = "atlas-care.postcondition.application-quit/1";
export const EVIDENCE_SCHEMA_VERSION = "atlas-care.evidence/1";

export const SUPPORTED_CAPABILITIES = Object.freeze(["application.quit"]);
export const SUPPORTED_RISKS = Object.freeze(["read-only", "reversible", "disruptive"]);
export const SUPPORTED_SCOPES = Object.freeze(["single-action"]);
export const APPROVAL_STATUSES = Object.freeze(["non-consumable", "pending", "consumed", "revoked"]);
export const COMPARISONS = Object.freeze(["matched", "mismatched", "indeterminate"]);

/** TTL bounds, named rather than implied. */
export const TTL_BOUNDS = Object.freeze({ minMs: 1_000, maxMs: 60 * 60 * 1000 });

const before = (earlier, later) => Date.parse(earlier) < Date.parse(later);

// ---------------------------------------------------------------------------
// Contract declarations
// ---------------------------------------------------------------------------

export const TARGET = t.object({
  identityKey: t.string({ pattern: IDENTITY_KEY }),
  label: t.string(),
  identityKind: t.union([t.string(), t.literalNull()]),
  durable: t.boolean(),
}, {
  invariants: [
    // The proposal's own claims about its target are RECOMPUTED, never trusted.
    (target, path) => {
      const described = describeKey(target.identityKey);
      if (!described.recognised) return `${path}.identityKey is not a recognised identity form`;
      if (target.identityKind !== described.kind) {
        return `${path}.identityKind claims "${target.identityKind}" but the key is a ${described.kind}`;
      }
      if (target.durable !== isDurableIdentity(described.kind)) {
        return `${path}.durable disagrees with the identity contract`;
      }
      return null;
    },
  ],
});

export const TARGET_EVIDENCE = t.object({
  measuredAt: t.union([t.timestamp(), t.literalNull()]),
  metric: t.union([t.string(), t.literalNull()]),
  observedProcessIds: t.array(t.integer({ min: 1 })),
  processIdsAreNotIdentity: t.string(),
  complete: t.boolean(),
});

export const AUTHORITY = t.object({
  complete: t.boolean({ is: false }),
  reason: t.union([t.string(), t.literalNull()]),
});

export const INDEPENDENT_READ_BACK = t.object({
  source: t.string(),
  mustDifferFromExecutor: t.boolean({ is: true }),
});

/** The approved definition of success. No source or timestamp: it is not an observation. */
export const APPROVED_POSTCONDITION = t.object({
  schemaVersion: t.string({ oneOf: [POSTCONDITION_SCHEMA_VERSION] }),
  targetIdentityKey: t.string({ pattern: IDENTITY_KEY }),
  running: t.boolean(),
  observedProcessCount: t.integer({ min: 0 }),
});

/** An observation. Carries its own source and time; that time is authoritative. */
export const OBSERVED_POSTCONDITION = t.object({
  schemaVersion: t.string({ oneOf: [POSTCONDITION_SCHEMA_VERSION] }),
  targetIdentityKey: t.string({ pattern: IDENTITY_KEY }),
  running: t.boolean(),
  observedProcessCount: t.integer({ min: 0 }),
  source: t.string(),
  observedAt: t.timestamp(),
});

export const VERIFICATION_PLAN = t.object({
  schemaVersion: t.string({ oneOf: [ACTION_SCHEMA_VERSION] }),
  postcondition: t.string(),
  approvedPostcondition: APPROVED_POSTCONDITION,
  independentReadBack: INDEPENDENT_READ_BACK,
  deadlineMs: t.integer({ min: 1, max: 10 * 60 * 1000 }),
  inadmissibleEvidence: t.array(t.string(), { minItems: 1 }),
  admissibleOutcomes: t.array(t.string(), { minItems: 1 }),
  requiresBeforeAndAfter: t.boolean(),
  capability: t.string({ oneOf: SUPPORTED_CAPABILITIES }),
});

export const PROPOSAL = t.object({
  schemaVersion: t.string({ oneOf: [ACTION_SCHEMA_VERSION] }),
  actionId: t.string(),
  createdAt: t.timestamp(),
  expiresAt: t.timestamp(),
  capability: t.string({ oneOf: SUPPORTED_CAPABILITIES }),
  title: t.string(),
  explanation: t.string(),
  target: TARGET,
  targetEvidence: TARGET_EVIDENCE,
  sourceFindingIds: t.array(t.string(), { unique: true }),
  expectedEffect: t.string(),
  risk: t.string({ oneOf: SUPPORTED_RISKS }),
  requiresApproval: t.boolean({ is: true }),
  executable: t.boolean({ is: false }),
  notExecutableReason: t.string(),
  execution: t.literalNull(),
  exclusiveTarget: t.boolean({ is: true }),
  verificationPlan: VERIFICATION_PLAN,
  authority: AUTHORITY,
  digest: t.string({ pattern: SHA256_HEX }),
}, {
  invariants: [
    (proposal, path) =>
      before(proposal.createdAt, proposal.expiresAt)
        ? null
        : `${path}.expiresAt must be strictly after ${path}.createdAt`,
    (proposal, path) => {
      const ttl = Date.parse(proposal.expiresAt) - Date.parse(proposal.createdAt);
      if (ttl < TTL_BOUNDS.minMs) return `${path} lifetime is shorter than the ${TTL_BOUNDS.minMs}ms minimum`;
      if (ttl > TTL_BOUNDS.maxMs) return `${path} lifetime exceeds the ${TTL_BOUNDS.maxMs}ms maximum`;
      return null;
    },
    (proposal, path) =>
      proposal.verificationPlan.capability === proposal.capability
        ? null
        : `${path}.verificationPlan is for a different capability`,
    (proposal, path) =>
      proposal.verificationPlan.approvedPostcondition.targetIdentityKey === proposal.target.identityKey
        ? null
        : `${path}.verificationPlan.approvedPostcondition names a different target`,
  ],
});

/**
 * Verification evidence.
 *
 * DUPLICATES REMOVED (see DUPLICATED_AUTHORITY below): `expectedResult`
 * duplicated the approved postcondition, `measuredAt` duplicated
 * `observedResult.observedAt`, and `postcondition` duplicated a string already
 * bound by the digest. Each is now an unknown field and is rejected.
 */
export const VERIFICATION_EVIDENCE = t.object({
  schemaVersion: t.string({ oneOf: [EVIDENCE_SCHEMA_VERSION] }),
  actionId: t.string(),
  proposalDigest: t.string({ pattern: SHA256_HEX }),
  verifierIdentity: t.string(),
  executorIdentity: t.string(),
  readBackSource: t.string(),
  observedResult: OBSERVED_POSTCONDITION,
  /** Diagnostic only. Named so, and incapable of changing any decision. */
  claimedComparison: t.string({ oneOf: COMPARISONS }),
}, {
  invariants: [
    (evidence, path) =>
      evidence.verifierIdentity === evidence.executorIdentity
        ? `${path}.verifierIdentity is the executor; that is a self-report`
        : null,
    (evidence, path) =>
      evidence.readBackSource === evidence.executorIdentity
        ? `${path}.readBackSource is the executor; that is a self-report`
        : null,
  ],
});

export const APPROVAL_RECEIPT = t.object({
  schemaVersion: t.string({ oneOf: [APPROVAL_SCHEMA_VERSION] }),
  approvalId: t.string({ pattern: /^apr_[0-9a-f]{16}$/ }),
  actionId: t.string(),
  actionDigest: t.string({ pattern: SHA256_HEX }),
  targetIdentityKey: t.string({ pattern: IDENTITY_KEY }),
  approvedAt: t.timestamp(),
  expiresAt: t.timestamp(),
  approvingAuthority: t.string(),
  scope: t.string({ oneOf: SUPPORTED_SCOPES }),
  oneTimeUse: t.boolean({ is: true }),
  status: t.string({ oneOf: APPROVAL_STATUSES }),
  nonConsumableReason: t.union([t.string(), t.literalNull()]),
  consumedAt: t.union([t.timestamp(), t.literalNull()]),
}, {
  invariants: [
    (receipt, path) =>
      before(receipt.approvedAt, receipt.expiresAt)
        ? null
        : `${path}.expiresAt must be strictly after ${path}.approvedAt`,
    (receipt, path) => {
      const ttl = Date.parse(receipt.expiresAt) - Date.parse(receipt.approvedAt);
      if (ttl < TTL_BOUNDS.minMs) return `${path} lifetime is shorter than the ${TTL_BOUNDS.minMs}ms minimum`;
      if (ttl > TTL_BOUNDS.maxMs) return `${path} lifetime exceeds the ${TTL_BOUNDS.maxMs}ms maximum`;
      return null;
    },
    // A target must be durable. A pid is reused and cannot be aimed at.
    (receipt, path) =>
      isDurableIdentity(describeKey(receipt.targetIdentityKey).kind)
        ? null
        : `${path}.targetIdentityKey is not a durable identity`,
    // Status and consumedAt must tell one consistent story.
    (receipt, path) => {
      if (receipt.status === "consumed") {
        if (receipt.consumedAt === null) return `${path}.consumedAt is required when status is consumed`;
        if (Date.parse(receipt.consumedAt) < Date.parse(receipt.approvedAt)) {
          return `${path}.consumedAt precedes ${path}.approvedAt`;
        }
        if (Date.parse(receipt.consumedAt) > Date.parse(receipt.expiresAt)) {
          return `${path}.consumedAt is after ${path}.expiresAt`;
        }
        return null;
      }
      return receipt.consumedAt === null
        ? null
        : `${path}.consumedAt may only be set when status is consumed`;
    },
    (receipt, path) =>
      receipt.status === "non-consumable" && !receipt.nonConsumableReason
        ? `${path}.nonConsumableReason is required when status is non-consumable`
        : null,
    (receipt, path) =>
      receipt.status !== "non-consumable" && receipt.nonConsumableReason !== null
        ? `${path}.nonConsumableReason may only be set when status is non-consumable`
        : null,
  ],
});

// ---------------------------------------------------------------------------
// Cross-artifact lifecycle
// ---------------------------------------------------------------------------
//
// Some rules cannot be expressed by validating one artifact alone: a receipt is
// only meaningful relative to the proposal it approves, and an execution is only
// meaningful relative to the window it was authorised in. Those relationships
// live here so issuance, well-formedness checking, validation and verification
// all consult one definition rather than three similar ones.

/**
 * Every relationship a receipt must hold against its proposal.
 *
 * Returns an array of errors. Callers decide what to do with them; nothing here
 * decides anything on its own.
 */
export function receiptProposalRelationship(receipt, proposal) {
  const errors = [];
  if (receipt.actionId !== proposal.actionId) errors.push("the receipt names a different action than the proposal");
  if (receipt.targetIdentityKey !== proposal.target.identityKey) {
    errors.push("the receipt names a different target than the proposal");
  }

  const approvedAt = Date.parse(receipt.approvedAt);
  const receiptExpiry = Date.parse(receipt.expiresAt);
  const createdAt = Date.parse(proposal.createdAt);
  const proposalExpiry = Date.parse(proposal.expiresAt);

  if (approvedAt < createdAt) errors.push("the receipt was approved before the proposal existed");
  if (approvedAt >= proposalExpiry) errors.push("the receipt was approved at or after the proposal expired");
  if (receiptExpiry > proposalExpiry) {
    // An approval outliving its evidence is authority surviving its own basis.
    errors.push("the receipt outlives the proposal it approves");
  }
  return errors;
}

/**
 * The authorised execution window, and where an observation must fall.
 *
 * `executedAt === createdAt` is ACCEPTED, deliberately: a proposal is usable
 * from the instant it exists, and refusing the boundary would make a valid
 * same-millisecond sequence unverifiable for no safety gain. `executedAt ===
 * expiresAt` is REFUSED: expiry means the window is closed, so the last
 * admissible instant is strictly before it.
 */
export function checkExecutionWindow(proposal, executedMs, observedMs) {
  const createdAt = Date.parse(proposal.createdAt);
  const expiresAt = Date.parse(proposal.expiresAt);

  if (executedMs < createdAt) return "the execution predates the proposal that authorised it";
  if (executedMs >= expiresAt) return "the proposal had already expired when this was executed";
  if (observedMs <= executedMs) return "the evidence was not captured after the execution it claims to verify";
  const { deadlineMs } = proposal.verificationPlan;
  if (observedMs - executedMs > deadlineMs) {
    return `the read-back happened after the ${deadlineMs}ms verification deadline`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Capability-specific semantics — deliberately separate from structure
// ---------------------------------------------------------------------------

export const CAPABILITY_RULES = Object.freeze({
  "application.quit": {
    /** What the approved postcondition must MEAN for this capability. */
    approvedPostcondition: (approved) => {
      if (approved.running !== false) return "a quit's approved postcondition must require running=false";
      if (approved.observedProcessCount !== 0) {
        return "a quit's approved postcondition must require zero remaining processes";
      }
      return null;
    },
    /** Compare an observation against the approved definition. */
    compare: (approved, observed) => {
      if (approved.targetIdentityKey !== observed.targetIdentityKey) {
        return { comparison: "mismatched", reason: "the observation is about a different target" };
      }
      if (approved.running !== observed.running) {
        return {
          comparison: "mismatched",
          reason: `expected running=${approved.running} but observed running=${observed.running}`,
        };
      }
      if (observed.running === false && observed.observedProcessCount !== 0) {
        return {
          comparison: "mismatched",
          reason: `observed running=false but ${observed.observedProcessCount} processes remain`,
        };
      }
      if (approved.observedProcessCount !== observed.observedProcessCount) {
        return {
          comparison: "mismatched",
          reason: `expected ${approved.observedProcessCount} processes but observed ${observed.observedProcessCount}`,
        };
      }
      return { comparison: "matched", reason: null };
    },
  },
});

export function checkCapabilitySemantics(proposal) {
  const rules = CAPABILITY_RULES[proposal?.capability];
  if (!rules) return [`capability "${proposal?.capability}" has no declared semantic rules`];
  const problem = rules.approvedPostcondition(proposal.verificationPlan.approvedPostcondition);
  return problem ? [problem] : [];
}

// ---------------------------------------------------------------------------
// The duplicated-authority inventory
// ---------------------------------------------------------------------------

/**
 * Every field that restates something an approved artifact already says.
 *
 * Recorded here rather than in prose because this is the class of defect that
 * kept recurring: a duplicate is where authority leaks, because two copies can
 * disagree and something has to decide which wins. Each entry is classified,
 * and anything classified `removed` must be rejected as an unknown field.
 */
export const DUPLICATED_AUTHORITY = Object.freeze([
  {
    field: "evidence.expectedResult",
    duplicated: "verificationPlan.approvedPostcondition",
    classification: "removed",
    reasoning:
      "It let a caller supply both sides of its own comparison; a quit 'succeeded' with expected and observed " +
      "both reporting running:true. No requirement needs it: the proposal already defines success.",
  },
  {
    field: "evidence.measuredAt",
    duplicated: "evidence.observedResult.observedAt",
    classification: "removed",
    reasoning:
      "Two observation times with no distinct meaning. Enforcing equality kept both and still stored the same " +
      "authority twice. The observation carries its own time; that one is authoritative.",
  },
  {
    field: "evidence.postcondition",
    duplicated: "proposal.verificationPlan.postcondition",
    classification: "removed",
    reasoning: "A prose string already bound by proposalDigest. Restating it added a second thing to keep in step.",
  },
  {
    field: "evidence.actionId",
    duplicated: "proposal.actionId",
    classification: "necessary-binding",
    reasoning:
      "How evidence is correlated to a proposal before the digest can be recomputed. Mechanically compared " +
      "against the proposal; a mismatch is refused.",
  },
  {
    field: "evidence.proposalDigest",
    duplicated: "recomputed digest of the proposal",
    classification: "necessary-binding",
    reasoning: "The binding itself. Recomputed from the proposal in hand and compared; never trusted.",
  },
  {
    field: "evidence.claimedComparison",
    duplicated: "the computed comparison",
    classification: "diagnostic",
    reasoning:
      "Renamed from `comparison` so its status is unmistakable. Retained to record what a verifier believed, " +
      "and structurally incapable of changing the outcome.",
  },
  {
    field: "receipt.actionId",
    duplicated: "proposal.actionId",
    classification: "necessary-binding",
    reasoning: "Lets a receipt be routed to its proposal. Mechanically compared.",
  },
  {
    field: "receipt.actionDigest",
    duplicated: "recomputed digest of the proposal",
    classification: "necessary-binding",
    reasoning: "The binding. Recomputed and compared, never read from the proposal's own digest field.",
  },
  {
    field: "receipt.targetIdentityKey",
    duplicated: "proposal.target.identityKey",
    classification: "necessary-binding",
    reasoning:
      "Allows a receipt to be filtered by target without loading the proposal. Mechanically compared, and " +
      "independently required to be durable.",
  },
  {
    field: "proposal.digest",
    duplicated: "recomputed digest of the proposal",
    classification: "necessary-binding",
    reasoning:
      "A self-check carried for transport. Every consumer recomputes it; a proposal whose stated digest " +
      "disagrees with its contents is refused.",
  },
]);

/** Fields removed by the sweep. Their presence must now be an unknown-field error. */
export const REMOVED_DUPLICATES = Object.freeze(
  DUPLICATED_AUTHORITY.filter((entry) => entry.classification === "removed").map((entry) => entry.field),
);
