// Whether this Mac is under pressure -- and whether we actually know.
//
// CORRECTED after review. The recommendation layer previously derived
// "no pressure" from an EMPTY FINDINGS ARRAY, then strengthened that absence
// into current claims: "No pressure of any kind was measured on this Mac",
// "free memory this Mac is not short of", and DO_NOT_TOUCH advice for every
// application.
//
// A failed or unavailable probe also produces no finding. "No finding was
// produced" and "the signal was measured and was quiet" are different facts,
// and only one of them supports telling someone their Mac has memory to spare.
//
// So pressure is modelled in three states per DOMAIN, and a quiet verdict is
// only ever derived from a source that actually reported.

export const PRESSURE_STATE = Object.freeze({
  /** A qualifying finding exists. Something is measurably wrong now. */
  MEASURED_PRESENT: "MEASURED_PRESENT",
  /** At least one source for this domain reported, and none indicated pressure. */
  MEASURED_QUIET: "MEASURED_QUIET",
  /** No source for this domain reported. Nothing is known either way. */
  NOT_MEASURED: "NOT_MEASURED",
});

const SEVERITY_RANK = Object.freeze({ degraded: 3, attention: 2, info: 1 });

/** Findings per domain. A finding can only exist because something measured it. */
export const DOMAIN_FINDINGS = Object.freeze({
  memory: ["memory.low-headroom", "memory.active-pressure", "memory.pressure-reported",
           "capture.swapping", "capture.paging-out", "capture.compressing"],
  cpu: ["cpu.saturated", "capture.load-rose"],
  storage: ["storage.low-space"],
});

/**
 * Which sources could have reported on each domain, and did they?
 *
 * These read the snapshot's OWN availability fields. Nothing is inferred from
 * an unrelated metric being present -- a readable process table says nothing
 * about whether the kernel's pressure verdict was obtained.
 */
export function domainSources(snapshot) {
  const kernelPressure = snapshot?.memory?.pressureLevel;
  const activity = snapshot?.activity;
  const load = snapshot?.cpu?.loadAverage;
  const storage = snapshot?.storage;

  return {
    memory: [
      { id: "kernel-pressure-level", reported: kernelPressure?.determined === true },
      { id: "sampled-activity-rates", reported: activity?.determined === true },
    ],
    cpu: [
      { id: "load-average", reported: Number.isFinite(load?.one) || Number.isFinite(load?.five) },
    ],
    storage: [
      { id: "free-space", reported: Number.isFinite(storage?.availableBytes) },
    ],
  };
}

/**
 * Resolve one domain to a state.
 *
 * MEASURED_QUIET requires a source that REPORTED. An empty findings array with
 * no reporting source resolves to NOT_MEASURED, which is the whole point.
 */
export function domainState(domain, { snapshot = null, findings = [] } = {}) {
  const ids = DOMAIN_FINDINGS[domain] ?? [];
  const hits = (findings ?? []).filter(
    (f) => ids.includes(f.id) && (SEVERITY_RANK[f.severity] ?? 0) >= SEVERITY_RANK.attention,
  );
  const sources = domainSources(snapshot)[domain] ?? [];
  const reporting = sources.filter((s) => s.reported);

  if (hits.length > 0) {
    return {
      domain,
      state: PRESSURE_STATE.MEASURED_PRESENT,
      findingIds: hits.map((f) => f.id).sort(),
      severity: hits.reduce(
        (worst, f) => ((SEVERITY_RANK[f.severity] ?? 0) > (SEVERITY_RANK[worst] ?? 0) ? f.severity : worst),
        null,
      ),
      sourcesReporting: reporting.map((s) => s.id),
      sourcesMissing: sources.filter((s) => !s.reported).map((s) => s.id),
    };
  }

  return {
    domain,
    state: reporting.length > 0 ? PRESSURE_STATE.MEASURED_QUIET : PRESSURE_STATE.NOT_MEASURED,
    findingIds: [],
    severity: null,
    sourcesReporting: reporting.map((s) => s.id),
    sourcesMissing: sources.filter((s) => !s.reported).map((s) => s.id),
  };
}

/**
 * Every domain, plus the two questions the report needs to answer honestly:
 * is anything wrong, and is the answer trustworthy across the board.
 */
export function assessPressure({ snapshot = null, findings = [] } = {}) {
  const domains = {};
  for (const domain of Object.keys(DOMAIN_FINDINGS)) {
    domains[domain] = domainState(domain, { snapshot, findings });
  }
  const list = Object.values(domains);

  const unmeasured = list.filter((d) => d.state === PRESSURE_STATE.NOT_MEASURED).map((d) => d.domain);
  const present = list.filter((d) => d.state === PRESSURE_STATE.MEASURED_PRESENT);

  return {
    domains,
    anyPressurePresent: present.length > 0,
    presentDomains: present.map((d) => d.domain),
    findingIds: [...new Set(present.flatMap((d) => d.findingIds))].sort(),
    /**
     * ONLY true when EVERY domain reported and none showed pressure. This is
     * the gate on the sentence "no pressure of any kind was measured", which
     * must not be said while a domain is unmeasured.
     */
    allDomainsMeasured: unmeasured.length === 0,
    unmeasuredDomains: unmeasured,
    /** What to say instead, when something was not measured. */
    unmeasuredExplanation: unmeasured.length === 0
      ? null
      : `${listPhrase(unmeasured)} pressure could not be measured on this Mac` +
        `${describeMissingSources(list)}`,
  };
}

/** "a", "a and b", "a, b and c" -- so the sentence reads like English. */
function listPhrase(items) {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function describeMissingSources(list) {
  const missing = [...new Set(list.flatMap((d) => (d.state === PRESSURE_STATE.NOT_MEASURED ? d.sourcesMissing : [])))];
  return missing.length > 0 ? ` (no reading from: ${missing.join(", ")})` : "";
}
