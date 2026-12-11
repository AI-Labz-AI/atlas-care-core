// The grouping-identity contract.
//
// WHY THIS EXISTS
//
// Three defects in one sprint, all the same mistake at different levels:
//
//   1. Unbundled processes were keyed by display name, so /opt/homebrew/bin/node
//      and /usr/local/bin/node became one "node" application with their memory
//      summed.
//   2. Bundled applications were keyed by display name, so /Applications/Foo.app
//      and a second Foo.app under a home directory became one "Foo".
//   3. The code said "reported individually" while the implementation grouped
//      anyway -- documentation and runtime disagreed about what identity meant.
//
// Each time the fix was local and each time the same error reappeared one level
// up. The generalisation: A LABEL IS NOT AN IDENTITY. What a thing is called is
// chosen for a human to read; what it IS must come from evidence.
//
// HOW THIS AVOIDS BEING TWO LISTS THAT DRIFT TOGETHER
//
// The guard does not enumerate known keys. It PROBES the real implementation
// with adversarial inputs: pairs of processes that share a display label but
// differ in identity evidence. If a future implementation keys on the label,
// those pairs collide and the contract fails -- regardless of how the keys are
// named or how many there are. The test exercises behaviour, not a list.

/** Kinds of evidence that may establish identity. A display label is not among them. */
export const IDENTITY_EVIDENCE = Object.freeze({
  /** The exact filesystem location of the outermost application bundle. */
  BUNDLE_LOCATION: "bundle-location",
  /** A single process, identified for this measurement only. Not durable. */
  PROCESS_INSTANCE: "process-instance",
});

/**
 * Identity kinds that are DURABLE -- meaningful beyond the measurement that
 * produced them, and therefore usable as a future action's target.
 *
 * A process instance is deliberately excluded. PIDs are reused by the operating
 * system, so a pid that identified Chrome at 10:00 may identify something else
 * at 10:05. It is fine as evidence of what was measured; it must never be what
 * an action is aimed at.
 */
export const DURABLE_EVIDENCE = Object.freeze([IDENTITY_EVIDENCE.BUNDLE_LOCATION]);

export function isDurableIdentity(evidenceKind) {
  return DURABLE_EVIDENCE.includes(evidenceKind);
}

/**
 * Parse a grouping key into its declared kind.
 *
 * Keys are `bundle:<digest>` or `pid:<n>`. Anything else is unrecognised, and
 * unrecognised fails closed rather than being assumed durable.
 */
export function describeKey(key) {
  if (typeof key !== "string") return { recognised: false, kind: null, durable: false };
  if (/^bundle:[0-9a-f]{12}$/.test(key)) {
    return { recognised: true, kind: IDENTITY_EVIDENCE.BUNDLE_LOCATION, durable: true };
  }
  if (/^pid:\d+$/.test(key)) {
    return { recognised: true, kind: IDENTITY_EVIDENCE.PROCESS_INSTANCE, durable: false };
  }
  return { recognised: false, kind: null, durable: false };
}

/**
 * Does a key appear to be derived from a display label?
 *
 * Deliberately crude and deliberately strict: if the label can be read out of
 * the key, the key is a label. The bundle digest passes because a digest of a
 * path contains neither the path nor the application name.
 */
export function keyLeaksLabel(key, label) {
  if (typeof key !== "string" || typeof label !== "string" || !label.trim()) return false;
  const normalised = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  const flatKey = normalised(key);
  const flatLabel = normalised(label);
  if (!flatLabel) return false;
  return flatKey.includes(flatLabel);
}

/**
 * A digest is an OPAQUE IDENTIFIER, NOT A SECRET.
 *
 * Stated here rather than left implied, because the distinction decides how
 * much the digest is allowed to protect. `bundle:<digest>` is a truncated
 * SHA-256 of a filesystem path -- a low-entropy string drawn from a small,
 * guessable space. Someone who suspects a path can hash it and compare.
 *
 * What it therefore DOES provide: two records can be compared for identity
 * without the comparison carrying a username, a home directory or a project
 * name into an artifact a person may paste elsewhere.
 *
 * What it DOES NOT provide: confidentiality of the path. Nothing in Atlas Care
 * may rely on the digest to hide anything, and no security decision may rest on
 * an attacker being unable to reverse it.
 */
export const DIGEST_DISCLOSURE = Object.freeze({
  opaque: true,
  secret: false,
  reasoning:
    "A truncated SHA-256 of a filesystem path. Paths are low-entropy and guessable, so this identifies " +
    "without confidentiality: it lets two records be compared for sameness without carrying a username or " +
    "path into an artifact. No security decision may depend on it being irreversible.",
});
