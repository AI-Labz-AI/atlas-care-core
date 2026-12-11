// How a diagnosis ended, and what the shell should make of it.
//
// CORRECTED after review. `diagnoseSlow` caught every thrown error and set
// `cancelled = true`, so a TypeError from a parser defect, a missing binary and
// a genuine Ctrl-C all produced the same report: "You cancelled after 3.02s".
// The CLI then exited 0 in every case, so nothing downstream could tell a
// finished diagnosis from a broken one.
//
// `captureSlowMoment` catches abort internally and RETURNS a capture marked
// cancelled -- it does not throw. That catch block was therefore, in practice,
// exclusively the unexpected-failure path.

import { CANCELLED_CODE, isUsableCapture } from "../capture/slow-moment.js";

export const STATUS = Object.freeze({
  /** A completed diagnosis with usable evidence. */
  SUCCESS: "success",
  /** Genuine cancellation, or incomplete evidence, with something useful said. */
  PARTIAL: "partial",
  /** No usable evidence, because something failed unexpectedly. */
  FAILED: "failed",
});

/**
 * Exit codes. Exported as a pure mapping so the contract can be asserted
 * directly rather than inferred from the CLI source.
 */
export const EXIT_CODES = Object.freeze({
  [STATUS.SUCCESS]: 0,
  [STATUS.PARTIAL]: 1,
  [STATUS.FAILED]: 2,
});

/** An unrecognised status is a programming mistake; treat it as failure. */
export function exitCodeFor(status) {
  return EXIT_CODES[status] ?? EXIT_CODES[STATUS.FAILED];
}

/**
 * Is this genuine cancellation?
 *
 * Only three things count, and none of them is "an Error was thrown":
 *   - the abort signal actually fired;
 *   - the thrown object carries the dedicated cancellation code;
 *   - it carries a STRUCTURALLY VALID capture that marks itself cancelled.
 *
 * The last requires validity, because `error.capture` is attacker-shaped input
 * from this module's point of view: it comes from whatever threw.
 */
export function isCancellation(error, signal) {
  if (signal?.aborted === true) return true;
  if (error?.code === CANCELLED_CODE) return true;
  if (isUsableCapture(error?.capture) && error.capture.cancelled === true) return true;
  return false;
}

/**
 * Salvage a partial capture from a thrown object -- only if it is usable.
 *
 * Returns null rather than a fabricated empty capture, so a caller cannot
 * mistake "nothing was recovered" for "a capture that observed nothing".
 */
export function salvageCapture(error) {
  return isUsableCapture(error?.capture) ? error.capture : null;
}

/** Failure text may not leak paths, usernames, arguments or secrets. */
const REDACTIONS = [
  [/\/Users\/[^\s/]+/g, "<home>"],
  [/\/(?:private\/)?(?:tmp|var|opt|usr|etc|Applications|Library|System)\/\S*/g, "<path>"],
  [/(?:^|\s)(--?[A-Za-z][\w-]*)(=\S+)?/g, " <arg>"],
  [/\b[A-Za-z0-9_-]{24,}\b/g, "<redacted>"],
  [/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, "<redacted>"],
];

export const MAX_FAILURE_REASON_LENGTH = 200;

/**
 * A bounded, sanitized description of an unexpected failure.
 *
 * The error's NAME is kept because it is a fixed vocabulary and genuinely
 * useful; the message is redacted and truncated. The stack is never included.
 */
export function sanitizeFailure(error) {
  const name = typeof error?.name === "string" && /^[A-Za-z]{1,40}$/.test(error.name)
    ? error.name
    : "Error";
  let message = typeof error?.message === "string" ? error.message : "";
  for (const [pattern, replacement] of REDACTIONS) message = message.replace(pattern, replacement);
  message = message.replace(/\s+/g, " ").trim();
  if (message.length > MAX_FAILURE_REASON_LENGTH) {
    message = `${message.slice(0, MAX_FAILURE_REASON_LENGTH - 1)}…`;
  }
  return message ? `${name}: ${message}` : name;
}

/**
 * Decide the status from EVIDENCE, not from machine health.
 *
 * A perfectly healthy Mac with a complete capture is `success`; a Mac in
 * distress with a complete capture is also `success`, because the diagnosis
 * did its job. What downgrades the status is missing or interrupted evidence.
 */
export function statusFor({ failureReason = null, window = null, captureComplete = false,
                            cancelled = false, unavailable = [] } = {}) {
  if (failureReason) return STATUS.FAILED;
  // CANCELLATION OUTRANKS A MISSING WINDOW. Stopping early is a user action,
  // not a failure of the tool, and the snapshots taken either side are real
  // evidence even when the capture produced too few samples to define a window.
  // Exiting 2 here would tell a script something broke when nothing did.
  if (cancelled) return STATUS.PARTIAL;
  // Otherwise, no window means the command never observed the thing it exists
  // to observe, and calling that a partial success would overstate it.
  if (!window) return STATUS.FAILED;
  if (!captureComplete || unavailable.length > 0) return STATUS.PARTIAL;
  return STATUS.SUCCESS;
}
