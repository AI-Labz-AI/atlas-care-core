// The observation contract: when was this measured, and does it overlap the
// window the person actually complained about?
//
// The failure this prevents is subtle and very easy to commit. Application
// memory takes ~2.9s to measure and cannot run inside a 5s slow-window without
// consuming most of it, so it is measured AFTER the window closes. A report
// that then says "Chrome was using 6 GB during your slowdown" is asserting
// something it never observed: it measured Chrome afterwards.
//
// So every observation carries its own interval and is classified against the
// window by ARITHMETIC, never by hand. An observation that does not overlap is
// contextual, and contextual evidence may never use during-the-window language.

/** How an observation relates to the reported slow window. */
export const RELATION = Object.freeze({
  /** Its interval intersects the window. It may say "occurred during". */
  CORRELATED: "correlated",
  /** It does not. It describes the machine around the window, not within it. */
  CONTEXTUAL: "contextual",
});

/** How complete the observation is. Never upgraded. */
export const COMPLETENESS = Object.freeze({
  COMPLETE: "complete",
  PARTIAL: "partial",
  UNAVAILABLE: "unavailable",
});

/**
 * Fields every observation MUST declare.
 *
 * The structural guard below rejects an observation missing any of them, so a
 * future measurement cannot be added to the diagnosis without stating when it
 * happened and how complete it is. Whether it overlaps is then DERIVED, which
 * is why `overlapsWindow` is not in this list -- it is not the author's to
 * assert.
 */
export const REQUIRED_OBSERVATION_FIELDS = Object.freeze([
  "id", "source", "startedAt", "endedAt", "completeness",
]);

const isCanonical = (value) => {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
};

/**
 * Do two half-open intervals intersect?
 *
 * Half-open [start, end): an observation that ends exactly when the window
 * begins did not happen during it. Touching is not overlapping.
 */
export function intervalsOverlap(a, b) {
  if (!a || !b) return false;
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

/**
 * Build an observation, deriving its relation to the window.
 *
 * THROWS when a required field is missing. That is deliberate: a silent default
 * would let a future observation be added without declaring its timing, which
 * is precisely the class of mistake this module exists to make impossible.
 */
export function observe(fields, window) {
  for (const key of REQUIRED_OBSERVATION_FIELDS) {
    if (fields[key] === undefined || fields[key] === null) {
      throw new Error(
        `observation "${fields.id ?? "(unnamed)"}" is missing required field "${key}" — ` +
        "every observation must declare when it was measured and how complete it is",
      );
    }
  }
  for (const key of ["startedAt", "endedAt"]) {
    if (!isCanonical(fields[key])) {
      throw new Error(`observation "${fields.id}" has a non-canonical ${key}: ${JSON.stringify(fields[key])}`);
    }
  }
  if (!Object.values(COMPLETENESS).includes(fields.completeness)) {
    throw new Error(`observation "${fields.id}" has an unrecognised completeness: ${fields.completeness}`);
  }
  if ("overlapsWindow" in fields || "relation" in fields) {
    throw new Error(
      `observation "${fields.id}" tried to assert its own overlap — that is derived from its interval, not declared`,
    );
  }

  const startMs = Date.parse(fields.startedAt);
  const endMs = Date.parse(fields.endedAt);
  if (endMs < startMs) throw new Error(`observation "${fields.id}" ends before it starts`);

  const overlaps = window ? intervalsOverlap({ startMs, endMs }, window) : false;
  return Object.freeze({
    ...fields,
    startMs,
    endMs,
    durationMs: endMs - startMs,
    overlapsWindow: overlaps,
    relation: overlaps ? RELATION.CORRELATED : RELATION.CONTEXTUAL,
    // The one sentence a reader needs to know what this evidence can support.
    timingNote: overlaps
      ? "measured during the window you reported as slow"
      : "measured outside that window — it describes the machine around the slowdown, not during it",
  });
}

/**
 * STRUCTURAL GUARD. Every observation in a diagnosis must have gone through
 * `observe()` and therefore carry derived timing.
 *
 * Called on the finished envelope, so a future contributor who hand-builds an
 * observation object and pushes it into the list fails the suite rather than
 * shipping an undeclared measurement.
 */
export function assertObservationsDeclareTiming(observations) {
  const problems = [];
  for (const [index, o] of (observations ?? []).entries()) {
    const label = o?.id ?? `#${index}`;
    for (const key of [...REQUIRED_OBSERVATION_FIELDS, "overlapsWindow", "relation", "timingNote"]) {
      if (o?.[key] === undefined) problems.push(`observation "${label}" is missing "${key}"`);
    }
    if (typeof o?.overlapsWindow !== "boolean") problems.push(`observation "${label}" has a non-boolean overlapsWindow`);
    if (o?.relation !== (o?.overlapsWindow ? RELATION.CORRELATED : RELATION.CONTEXTUAL)) {
      problems.push(`observation "${label}" has a relation that disagrees with its own interval`);
    }
  }
  return problems;
}

/** The window itself, derived from the samples that actually happened. */
export function windowFrom(capture) {
  const samples = capture?.samples ?? [];
  if (samples.length < 2) return null;
  const startMs = samples[0].at;
  const endMs = samples[samples.length - 1].at;
  return {
    startMs,
    endMs,
    startedAt: new Date(startMs).toISOString(),
    endedAt: new Date(endMs).toISOString(),
    observedSeconds: Number(((endMs - startMs) / 1000).toFixed(2)),
  };
}
