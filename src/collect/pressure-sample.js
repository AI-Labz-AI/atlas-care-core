// Bounded, read-only sampling of memory ACTIVITY over a short window.
//
// This module exists because of a real diagnostic error. The first version of
// Atlas Care reported DEGRADED from three signals -- little free RAM, non-zero
// swap, and a large compressor -- every one of which is STATE or HISTORY, not
// current activity. On the machine it was reporting on, the kernel's own
// pressure level was `normal` and a five-second sample showed zero
// compressions, zero pageouts, zero swapins and zero swapouts.
//
// vm_stat mixes two fundamentally different kinds of number and does not label
// which is which:
//
//   STATE  (a level, valid now)     Pages free / active / inactive / wired /
//                                   speculative / purgeable, stored in and
//                                   occupied by the compressor
//   COUNTER (cumulative since boot) Compressions, Decompressions, Pageins,
//                                   Pageouts, Swapins, Swapouts
//
// A counter's absolute value says only that something happened at some point in
// the machine's uptime. On a 17-day-old machine that is nearly meaningless. Only
// the DELTA over a known interval is evidence about now, and that is the single
// thing this file produces.

import { runProbe } from "./safe-exec.js";
import { parseVmStat } from "./snapshot.js";

/** Counters in vm_stat that are cumulative-since-boot, so only deltas mean anything. */
export const RATE_COUNTERS = Object.freeze([
  "Compressions",
  "Decompressions",
  "Pageins",
  "Pageouts",
  "Swapins",
  "Swapouts",
]);

export const SAMPLE_BOUNDS = Object.freeze({
  defaultWindowMs: 3_000,
  maxWindowMs: 10_000,
  minWindowMs: 500,
});

/**
 * Take two readings separated by a bounded window and return per-second rates.
 *
 * Cancellable via `signal`. If anything prevents a clean pair of readings the
 * result is `{ available: false, reason }` -- never a fabricated zero, because
 * "no activity measured" and "activity could not be measured" must not look
 * alike to the assessment layer.
 */
export async function samplePressure({
  run = runProbe,
  now = () => Date.now(),
  sleep = (ms, signal) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener?.("abort", () => {
        clearTimeout(timer);
        reject(new Error("cancelled"));
      }, { once: true });
    }),
  windowMs = SAMPLE_BOUNDS.defaultWindowMs,
  signal,
} = {}) {
  const bounded = Math.min(SAMPLE_BOUNDS.maxWindowMs, Math.max(SAMPLE_BOUNDS.minWindowMs, windowMs));

  const first = await run("vm_stat");
  if (!first.ok) return { available: false, reason: `the first reading failed: ${first.reason}` };
  const startedAt = now();

  try {
    await sleep(bounded, signal);
  } catch {
    return { available: false, reason: "the sampling window was cancelled" };
  }

  const second = await run("vm_stat");
  if (!second.ok) return { available: false, reason: `the second reading failed: ${second.reason}` };

  const elapsedMs = now() - startedAt;
  if (elapsedMs <= 0) return { available: false, reason: "the sampling window had no measurable duration" };

  const before = parseVmStat(first.stdout);
  const after = parseVmStat(second.stdout);
  const seconds = elapsedMs / 1000;

  const rates = {};
  for (const counter of RATE_COUNTERS) {
    if (typeof before[counter] !== "number" || typeof after[counter] !== "number") {
      rates[counter] = null;
      continue;
    }
    const delta = after[counter] - before[counter];
    // A counter that went backwards means something reset underneath us; that
    // is not a measurement, so it is reported as unknown rather than clamped.
    rates[counter] = delta < 0 ? null : { pages: delta, pagesPerSecond: Number((delta / seconds).toFixed(2)) };
  }

  return { available: true, windowMs: elapsedMs, rates };
}

/**
 * Is the machine ACTIVELY paging or compressing?
 *
 * Deliberately conservative in both directions. Compression and page-in traffic
 * are normal on any busy machine -- page-ins include ordinary file and binary
 * reads, not just swap -- so a trickle proves nothing. What would prove active
 * pressure is sustained swap traffic or heavy compression, and the thresholds
 * below say so out loud rather than hiding in a comparison.
 */
export const ACTIVITY_THRESHOLDS = Object.freeze({
  // Pages per second. 16 KB pages, so 64 pages/s is ~1 MB/s.
  swapActivityPagesPerSecond: 16,
  heavyCompressionPagesPerSecond: 256,
});

export function classifyActivity(sample) {
  if (!sample?.available) return { determined: false, reason: sample?.reason ?? "no sample was taken" };

  const rate = (counter) => sample.rates?.[counter]?.pagesPerSecond ?? null;
  const swapIn = rate("Swapins");
  const swapOut = rate("Swapouts");
  const compressions = rate("Compressions");
  const pageOuts = rate("Pageouts");

  if (swapIn === null && swapOut === null && compressions === null) {
    return { determined: false, reason: "no usable activity counters were returned" };
  }

  const swapTraffic = (swapIn ?? 0) + (swapOut ?? 0);
  const activeSwapping = swapTraffic >= ACTIVITY_THRESHOLDS.swapActivityPagesPerSecond;
  const heavyCompression = (compressions ?? 0) >= ACTIVITY_THRESHOLDS.heavyCompressionPagesPerSecond;

  return {
    determined: true,
    activeSwapping,
    heavyCompression,
    quiet: !activeSwapping && !heavyCompression,
    rates: { swapIn, swapOut, compressions, pageOuts },
    windowMs: sample.windowMs,
  };
}
