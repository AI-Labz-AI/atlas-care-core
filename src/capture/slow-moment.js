// Slow Moment Capture — observe an intermittent slowdown WHILE it happens.
//
// Sprint 1 established that a single instant cannot distinguish a machine that
// is under pressure from one that merely has been at some point over 17 days of
// uptime. This is the other half of that lesson: some problems are only visible
// as CHANGE, so the unit of evidence here is a sequence of bounded samples and
// the differences between them.
//
// Everything is read-only, user-invoked, explicitly bounded and cancellable.
// There is no daemon, no persistence, and no indefinite capture: a tool that
// quietly watches a person's machine is a different product with different
// consent, and this is not it.
//
// Two rules shape the whole file:
//
//   1. A counter is not a rate. vm_stat's Compressions/Pageins/Swapouts and
//      ps's CPU time are all cumulative since boot or process start. Only the
//      delta across a known interval says anything about now.
//   2. A missed sample is reported, never interpolated. "We did not look" and
//      "we looked and saw nothing" are different facts, and a capture that
//      blurs them cannot be trusted to say a machine was fine.

import { setTimeout as delay } from "node:timers/promises";
import { runProbe } from "../collect/safe-exec.js";
import { parseVmStat, parseProcessTable, parseLoadAvg, parseSwap, parseDisk } from "../collect/snapshot.js";
import { classifyProcess } from "../assess/classify.js";
import { redactProcess } from "../collect/privacy.js";
import { RATE_COUNTERS } from "../collect/pressure-sample.js";

export const CAPTURE_BOUNDS = Object.freeze({
  // A capture shorter than this cannot produce a usable interval delta.
  minDurationSeconds: 5,
  // Long enough to catch a slow moment a person is actively experiencing.
  defaultDurationSeconds: 30,
  // Hard ceiling. Beyond this it stops being a capture and starts being
  // monitoring, which this capability deliberately is not.
  maxDurationSeconds: 300,
  // Sampling cadence. Fine enough to separate a brief spike from a sustained
  // state; coarse enough that the measurement is not the load.
  intervalSeconds: 3,
  // Bounds on what is retained, independent of duration or process count.
  maxReportedMovers: 8,
  maxSamples: 120,
});

/** How a signal behaved across the window. */
export const BEHAVIOUR = Object.freeze({
  CONSISTENTLY_HIGH: "consistently-high",
  NEWLY_ELEVATED: "newly-elevated",
  BRIEF_SPIKE: "brief-spike",
  QUIET: "quiet",
  NOT_MEASURED: "not-measured",
});

/** Parse `ps -o time=` cumulative CPU time: `[[dd-]hh:]mm:ss[.ff]`. */
export function parseCpuTime(raw) {
  const match = String(raw).match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return (
    (days ? Number.parseInt(days, 10) : 0) * 86400 +
    (hours ? Number.parseInt(hours, 10) : 0) * 3600 +
    Number.parseInt(minutes, 10) * 60 +
    Number.parseFloat(seconds)
  );
}

/** `ps -Axo pid=,time=` -> Map(pid -> cumulative cpu seconds). */
export function parseCpuTable(stdout) {
  const table = new Map();
  for (const line of String(stdout).split("\n")) {
    const match = line.match(/^\s*(\d+)\s+((?:\d+-)?(?:\d+:)?\d+:\d+(?:\.\d+)?)\s*$/);
    if (!match) continue;
    const seconds = parseCpuTime(match[2]);
    if (seconds !== null) table.set(Number.parseInt(match[1], 10), seconds);
  }
  return table;
}

/** One bounded reading. Returns null fields rather than guesses. */
async function takeSample(run, now, signal) {
  const at = now();
  const [vm, ps, cpu, load, swap, disk, pressure] = await Promise.all([
    "vm_stat", "process_table", "process_cpu_time", "load_avg", "swap", "disk", "pressure_level",
  ].map(id => run(id, { signal })));

  const failed = [];
  const ok = (result, name) => {
    if (result.ok) return result.stdout;
    failed.push(`${name} (${result.reason})`);
    return null;
  };

  const vmRaw = ok(vm, "vm_stat");
  const psRaw = ok(ps, "process_table");
  const cpuRaw = ok(cpu, "process_cpu_time");
  const loadRaw = ok(load, "load_avg");
  const swapRaw = ok(swap, "swap");
  const diskRaw = ok(disk, "disk");
  const pressureRaw = ok(pressure, "pressure_level");

  return {
    at,
    complete: failed.length === 0,
    failed,
    counters: vmRaw ? parseVmStat(vmRaw) : null,
    processes: psRaw ? parseProcessTable(psRaw) : null,
    cpuTimes: cpuRaw ? parseCpuTable(cpuRaw) : null,
    load: loadRaw ? parseLoadAvg(loadRaw) : null,
    swap: swapRaw ? parseSwap(swapRaw) : null,
    disk: diskRaw ? parseDisk(diskRaw) : null,
    pressureCode: pressureRaw === null ? null : Number.parseInt(String(pressureRaw).trim(), 10),
  };
}

/**
 * Run a bounded capture.
 *
 * Resolves to a raw series. Assessment lives in `summarizeCapture` so that the
 * measuring and the judging stay separable and separately testable.
 */
/**
 * The ONE clamping rule for a requested capture duration.
 *
 * Exported so callers report the duration that will actually be used rather
 * than echoing raw input. `diagnoseSlow` previously returned the caller's
 * `durationSeconds` verbatim, so `--diagnose-slow 9999` reported "you asked for
 * 9999s" beside a 300s window, and `--diagnose-slow 1` reported "1s" beside a
 * 5s one. Two clamping rules would drift; there is now one.
 */
/**
 * The code that marks a genuine cancellation.
 *
 * A dedicated code exists so a caller can tell "the person pressed Ctrl-C" from
 * "something broke". Recognising cancellation by the fact that *an* Error was
 * thrown treats every parser defect, dependency failure and programmer mistake
 * as a user action.
 */
export const CANCELLED_CODE = "ATLAS_CARE_CANCELLED";

export function cancellationError(message = "cancelled") {
  const error = new Error(message);
  error.code = CANCELLED_CODE;
  return error;
}

/**
 * Is this a capture object we can actually summarise?
 *
 * Exported because callers salvaging a partial capture from a thrown error must
 * not trust whatever `error.capture` happens to hold. A malformed one does not
 * merely produce a wrong answer -- `{ samples: "not-an-array" }` crashed
 * `summarizeCapture` with an unhandled TypeError.
 */
export function isUsableCapture(capture) {
  if (!capture || typeof capture !== "object") return false;
  if (!Array.isArray(capture.samples)) return false;
  return capture.samples.every(
    (sample) => sample && typeof sample === "object" && Number.isFinite(sample.at),
  );
}

export function clampDuration(durationSeconds) {
  return Math.min(
    CAPTURE_BOUNDS.maxDurationSeconds,
    Math.max(CAPTURE_BOUNDS.minDurationSeconds, Math.round(durationSeconds) || CAPTURE_BOUNDS.defaultDurationSeconds),
  );
}

export async function captureSlowMoment({
  run = runProbe,
  onSample,
  now = () => Date.now(),
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
  durationSeconds = CAPTURE_BOUNDS.defaultDurationSeconds,
  intervalSeconds = CAPTURE_BOUNDS.intervalSeconds,
  signal,
} = {}) {
  const duration = clampDuration(durationSeconds);
  const interval = Math.max(1, Math.round(intervalSeconds) || CAPTURE_BOUNDS.intervalSeconds);

  // Sample OFFSETS, not a sample count.
  //
  // The previous planning was `floor(duration / interval) + 1`, which for a 5s
  // request at a 3s cadence took two samples three seconds apart and then
  // reported a five-second capture. A three-second observation relabelled as
  // five is a fabricated measurement, however small.
  //
  // Instead the schedule covers the requested window exactly: regular offsets
  // at the cadence, plus a final sample at the requested boundary when the
  // duration is not a multiple of the interval. That last gap is shorter than
  // the cadence, which is fine -- it is a real interval of a known length.
  const offsets = [];
  for (let offset = 0; offset < duration; offset += interval) offsets.push(offset);
  const remainder = duration - offsets[offsets.length - 1];
  // Only add the boundary sample if it is far enough from the previous one to
  // yield a meaningful delta.
  if (remainder >= 1) offsets.push(duration);
  const plannedSamples = Math.min(CAPTURE_BOUNDS.maxSamples, offsets.length);
  const schedule = offsets.slice(0, plannedSamples);

  const samples = [];
  const missed = [];
  let cancelled = false;

  for (let index = 0; index < schedule.length; index += 1) {
    if (index > 0) {
      const gapMs = (schedule[index] - schedule[index - 1]) * 1000;
      try {
        await sleep(gapMs, signal);
      } catch (error) {
        if (!signal?.aborted && error?.code !== CANCELLED_CODE) throw error;
        cancelled = true;
        break;
      }
    }
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    let sample;
    try {
      sample = await takeSample(run, now, signal);
    } catch (error) {
      if (!signal?.aborted || error !== signal.reason) throw error;
      cancelled = true;
      break;
    }
    if (!sample.complete) missed.push({ index, reason: sample.failed.join("; ") });
    samples.push(sample);
    if (onSample) onSample();
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
  }

  // The window Atlas Care actually observed, taken from the sample timestamps
  // themselves. This is what every report must quote. `requestedSeconds` is
  // kept separately so the two can never be conflated -- they differ whenever
  // a capture is cancelled, or a probe runs slowly, or the schedule is clamped.
  const observedSeconds =
    samples.length >= 2 ? Number(((samples[samples.length - 1].at - samples[0].at) / 1000).toFixed(2)) : 0;

  return {
    plannedSamples,
    samples,
    missed,
    cancelled,
    requestedSeconds: duration,
    observedSeconds,
    intervalSeconds: interval,
    // Authority is complete only when every planned sample was taken and every
    // probe within each one succeeded. Anything less is partial, and the
    // summary must say which intervals were not measured.
    complete: !cancelled && samples.length === plannedSamples && missed.length === 0,
  };
}

/**
 * Sum two rates, propagating "unknown".
 *
 * If either component could not be measured the SUM cannot be known either --
 * treating the missing one as zero would report a partial measurement as a
 * complete quiet reading, which is the precise failure this project keeps
 * having to design against.
 */
function sumRates(a, b) {
  if (a === null || b === null) return null;
  return a + b;
}

/** Rate of change of a cumulative counter between two samples, per second. */
function counterRate(before, after, counter) {
  if (!before?.counters || !after?.counters) return null;
  const a = before.counters[counter];
  const b = after.counters[counter];
  if (typeof a !== "number" || typeof b !== "number") return null;
  const seconds = (after.at - before.at) / 1000;
  if (seconds <= 0) return null;
  const delta = b - a;
  // A counter going backwards means something reset; that is not a measurement.
  return delta < 0 ? null : Number((delta / seconds).toFixed(2));
}

/** Classify a series of per-interval values into one behaviour. */
export function classifyBehaviour(values, threshold) {
  const measured = values.filter((value) => value !== null && value !== undefined);
  if (measured.length === 0) return BEHAVIOUR.NOT_MEASURED;
  const above = measured.filter((value) => value >= threshold);
  if (above.length === 0) return BEHAVIOUR.QUIET;
  if (above.length === measured.length) return BEHAVIOUR.CONSISTENTLY_HIGH;
  // NEWLY_ELEVATED means "started during the window AND WAS STILL HAPPENING
  // WHEN THE WINDOW ENDED". The end condition is deliberate: the reason a
  // person cares about this category is that it is ongoing, so it is the state
  // they can still act on. A burst in the second half that had already
  // subsided is a BRIEF_SPIKE -- it is over, and calling it "began during the
  // capture" would imply it is still going.
  const firstHalf = measured.slice(0, Math.ceil(measured.length / 2));
  const startedQuiet = firstHalf.every((value) => value < threshold);
  const stillElevated = measured[measured.length - 1] >= threshold;
  if (startedQuiet && stillElevated) return BEHAVIOUR.NEWLY_ELEVATED;
  return BEHAVIOUR.BRIEF_SPIKE;
}

/**
 * Turn a raw series into a bounded, redacted, evidence-backed summary.
 *
 * Output size is independent of both process count and capture duration: only
 * per-interval scalars and a capped list of movers survive.
 */
export function summarizeCapture(capture, { thresholds = ACTIVITY_THRESHOLDS } = {}) {
  const { samples } = capture;
  if (samples.length < 2) {
    return {
      determined: false,
      reason:
        samples.length === 0
          ? "no samples were taken"
          : "only one sample was taken, and change cannot be measured from a single point",
      complete: false,
      intervals: 0,
    };
  }

  const intervals = [];
  for (let index = 1; index < samples.length; index += 1) {
    const before = samples[index - 1];
    const after = samples[index];
    const seconds = (after.at - before.at) / 1000;
    const rates = {};
    for (const counter of RATE_COUNTERS) rates[counter] = counterRate(before, after, counter);
    intervals.push({
      seconds: Number(seconds.toFixed(2)),
      rates,
      load: after.load?.five ?? null,
      pressureCode: after.pressureCode ?? null,
      swapUsedBytes: after.swap?.usedBytes ?? null,
      diskAvailableBytes: after.disk?.availableBytes ?? null,
    });
  }

  const series = (pick) => intervals.map(pick);

  const behaviour = {
    swapping: classifyBehaviour(
      series((interval) => sumRates(interval.rates.Swapins, interval.rates.Swapouts)),
      thresholds.swapActivityPagesPerSecond,
    ),
    compressing: classifyBehaviour(series((interval) => interval.rates.Compressions), thresholds.heavyCompressionPagesPerSecond),
    pagingOut: classifyBehaviour(series((interval) => interval.rates.Pageouts), thresholds.pageOutPagesPerSecond),
  };

  // Pressure level: did macOS's own verdict change during the window?
  const pressureCodes = samples.map((sample) => sample.pressureCode).filter((code) => Number.isInteger(code));
  const pressure = {
    determined: pressureCodes.length > 0,
    start: pressureCodes[0] ?? null,
    end: pressureCodes[pressureCodes.length - 1] ?? null,
    worst: pressureCodes.length ? Math.max(...pressureCodes) : null,
    changed: pressureCodes.length > 1 && new Set(pressureCodes).size > 1,
  };

  // Load: did it rise?
  const loads = intervals.map((interval) => interval.load).filter((value) => typeof value === "number");
  const load = {
    determined: loads.length > 0,
    start: loads[0] ?? null,
    end: loads[loads.length - 1] ?? null,
    peak: loads.length ? Math.max(...loads) : null,
  };

  const movers = computeMovers(samples);

  return {
    determined: true,
    complete: capture.complete,
    intervals: intervals.length,
    requestedSeconds: capture.requestedSeconds ?? null,
    // Derived from the sample timestamps rather than read from the capture
    // object. The timestamps ARE the observation, so they are the authority --
    // and this makes it impossible for a summary to quote a window that no
    // sequence of samples supports.
    observedSeconds: Number(((samples[samples.length - 1].at - samples[0].at) / 1000).toFixed(2)),
    intervalSeconds: capture.intervalSeconds,
    missed: capture.missed,
    cancelled: capture.cancelled,
    behaviour,
    pressure,
    load,
    movers,
    // Retained deliberately small and scalar-only.
    series: intervals.map((interval) => ({
      seconds: interval.seconds,
      swapPagesPerSecond: sumRates(interval.rates.Swapins, interval.rates.Swapouts),
      compressionPagesPerSecond: interval.rates.Compressions,
      pageOutPagesPerSecond: interval.rates.Pageouts,
      load: interval.load,
      pressureCode: interval.pressureCode,
    })),
  };
}

/**
 * Which processes actually consumed CPU during the window, and which grew in
 * memory. Uses CPU-TIME DELTAS, never ps's lifetime-average %CPU.
 *
 * Every returned record is redacted: identity, origin, category, pid and
 * measured change. No command line survives this function.
 */
export function computeMovers(samples) {
  const first = samples.find((sample) => sample.cpuTimes && sample.processes);
  const last = [...samples].reverse().find((sample) => sample.cpuTimes && sample.processes);
  if (!first || !last || first === last) {
    return { determined: false, reason: "process CPU could not be measured across the window", cpu: [], memory: [] };
  }

  const seconds = (last.at - first.at) / 1000;
  if (seconds <= 0) return { determined: false, reason: "the window had no measurable duration", cpu: [], memory: [] };

  const commandOf = new Map();
  for (const process of last.processes) commandOf.set(process.pid, process);
  for (const process of first.processes) if (!commandOf.has(process.pid)) commandOf.set(process.pid, process);

  const cpu = [];
  for (const [pid, endTime] of last.cpuTimes) {
    const startTime = first.cpuTimes.get(pid);
    if (typeof startTime !== "number") continue; // started mid-window: no baseline
    const consumed = endTime - startTime;
    if (consumed <= 0) continue;
    const process = commandOf.get(pid);
    if (!process) continue;
    cpu.push({
      ...redactProcess(process, classifyProcess(process.command)),
      cpuSecondsConsumed: Number(consumed.toFixed(2)),
      percentOfOneCore: Number(((consumed / seconds) * 100).toFixed(1)),
    });
  }
  cpu.sort((a, b) => b.cpuSecondsConsumed - a.cpuSecondsConsumed);

  const startRss = new Map(first.processes.map((process) => [process.pid, process.rssBytes]));
  const memory = [];
  for (const process of last.processes) {
    const before = startRss.get(process.pid);
    if (typeof before !== "number" || typeof process.rssBytes !== "number") continue;
    const growth = process.rssBytes - before;
    if (growth <= 0) continue;
    memory.push({
      ...redactProcess(process, classifyProcess(process.command)),
      grewByBytes: growth,
    });
  }
  memory.sort((a, b) => b.grewByBytes - a.grewByBytes);

  return {
    determined: true,
    windowSeconds: Number(seconds.toFixed(1)),
    cpu: cpu.slice(0, CAPTURE_BOUNDS.maxReportedMovers),
    memory: memory.slice(0, CAPTURE_BOUNDS.maxReportedMovers),
  };
}

/** Activity thresholds, in pages per second (16 KB pages on Apple silicon). */
export const ACTIVITY_THRESHOLDS = Object.freeze({
  swapActivityPagesPerSecond: 16,
  heavyCompressionPagesPerSecond: 256,
  pageOutPagesPerSecond: 64,
  busyCpuPercentOfOneCore: 50,
});
