// The local-execution security boundary for Atlas Care.
//
// Atlas Care runs commands on someone's actual computer. That makes this file
// the most safety-critical one in the project, so the boundary is drawn as far
// toward "impossible to misuse" as it can go:
//
//   A CALLER CANNOT CONSTRUCT A COMMAND. IT CAN ONLY NAME ONE.
//
// The registry below holds complete, frozen argv arrays. Collectors reference a
// probe by id; they never pass a binary name, a flag, a path, or a PID. There
// is therefore no string for a caller to influence, no interpolation site, and
// no argument-validation logic that could be wrong -- the class of bug is
// removed rather than guarded.
//
// Consequences that follow from that one decision:
//   - absolute macOS system paths, with no lookup through the caller’s PATH
//   - no shell, ever (execFile, never exec) -- so shell metacharacters are inert
//   - no user input reaches a command line
//   - every probe is read-only by construction and reviewed as such below
//   - a new probe requires a code change and a review, not a config value
//
// Anything that MUTATES the machine is deliberately absent. Mutation will live
// behind its own approval-gated registry when Atlas Care earns it (see
// decisions/0002); it must never be added here, because everything in this file
// is treated as safe to run without asking.

import { execFile } from "node:child_process";
import * as events from "node:events";

/** Bounds every probe. A system-inspection command that hangs is a bug. */
export const EXEC_BOUNDS = Object.freeze({
  timeoutMs: 5_000,
  maxBufferBytes: 8 * 1024 * 1024,
});

/**
 * The complete set of commands Atlas Care may run.
 *
 * Every entry is:
 *   - read-only: it reports state and cannot alter it
 *   - argument-complete: the full argv is fixed here
 *   - justified: the comment says what it answers and why it is safe
 */
export const PROBES = Object.freeze({
  // --- machine identity / capacity -------------------------------------
  os_version: { file: "/usr/bin/sw_vers", args: [], why: "OS name/version for diagnosis context" },
  arch: { file: "/usr/bin/uname", args: ["-m"], why: "CPU architecture, which determines page size and core layout" },
  cpu_brand: { file: "/usr/sbin/sysctl", args: ["-n", "machdep.cpu.brand_string"], why: "CPU model, shown so a person can recognise their own machine" },
  cpu_count: { file: "/usr/sbin/sysctl", args: ["-n", "hw.ncpu"], why: "logical core count, denominator for load" },
  mem_total: { file: "/usr/sbin/sysctl", args: ["-n", "hw.memsize"], why: "installed RAM in bytes, the denominator for every memory finding" },
  page_size: { file: "/usr/sbin/sysctl", args: ["-n", "hw.pagesize"], why: "page size, needed to convert vm_stat pages to bytes" },
  boot_time: { file: "/usr/sbin/sysctl", args: ["-n", "kern.boottime"], why: "boot timestamp, used to derive how long the Mac has been running" },

  // --- pressure signals -------------------------------------------------
  // vm_stat is the authoritative page accounting. It is the only way to see
  // the compressor, which is what actually explains "slow but low CPU".
  vm_stat: { file: "/usr/bin/vm_stat", args: [], why: "page-level memory accounting including the compressor" },
  // macOS's OWN pressure verdict: 1 = normal, 2 = warning, 4 = critical. This
  // is the authoritative signal and it outranks every heuristic derived from
  // vm_stat state. Added after the first version reported DEGRADED while the
  // kernel was reporting normal -- see decisions/2026-08-29-memory-pressure-semantics.md
  pressure_level: {
    file: "/usr/sbin/sysctl",
    args: ["-n", "kern.memorystatus_vm_pressure_level"],
    why: "macOS's own memory-pressure verdict (1 normal / 2 warning / 4 critical)",
  },
  swap: { file: "/usr/sbin/sysctl", args: ["-n", "vm.swapusage"], why: "swap total/used/free -- disk standing in for RAM" },
  load_avg: { file: "/usr/sbin/sysctl", args: ["-n", "vm.loadavg"], why: "1/5/15-minute load average, compared against core count" },

  // --- processes --------------------------------------------------------
  // -A all processes, -o fixed columns, -ww so long command paths are not
  // truncated. Reports only; ps cannot signal or modify a process.
  process_table: {
    file: "/bin/ps",
    args: ["-Axo", "pid=,ppid=,rss=,pcpu=,etime=,comm=", "-ww"],
    why: "per-process memory/CPU/age used for ranking and classification",
  },

  // Cumulative CPU TIME per process. This is the basis for measuring CURRENT
  // cpu use: the delta in cpu-seconds across a known wall interval, divided by
  // that interval, is the real share of a core a process used during it.
  //
  // `pcpu` in process_table cannot answer that question -- it is an average
  // over the process's whole lifetime. Measured side by side on a real machine:
  // a Chrome helper showed 41.5% over a 4s interval against a 0.9% lifetime
  // average, and `claude` showed 11.9% now against 44.7% lifetime. They are
  // answers to different questions and must never be substituted for each other.
  process_cpu_time: {
    file: "/bin/ps",
    args: ["-Axo", "pid=,time=", "-ww"],
    why: "cumulative CPU time per process; deltas across an interval give true current CPU use",
  },

  // --- storage ----------------------------------------------------------
  disk: { file: "/bin/df", args: ["-k", "/System/Volumes/Data"], why: "data-volume capacity and availability" },
});

/**
 * PARAMETERIZED PROBES — the one narrow exception to "argv is fixed", and the
 * reason it stays safe.
 *
 * `footprint` needs a PID, so its argv cannot be a frozen literal. The boundary
 * is preserved by moving it one step inward: a caller still cannot supply a
 * STRING. It supplies an INTEGER, which is validated as a plausible PID and
 * then stringified here, inside this module, into an otherwise-literal argv.
 *
 * `String(<validated integer>)` cannot contain a space, a quote, a semicolon or
 * a path. There is no concatenation of caller text anywhere, so the injection
 * surface is not merely guarded -- it still does not exist.
 *
 * PIDs are additionally not user input at all: they come from the process table
 * Atlas Care itself just read.
 */
export const PID_PROBES = Object.freeze({
  process_footprint: {
    // ABSOLUTE PATH, deliberately. Discovery established the behaviour of
    // /usr/bin/footprint specifically; a bare name would let PATH resolution
    // pick a different binary than the one researched and registered.
    file: "/usr/bin/footprint",
    // --pid is the STRICT form. Plain `-p` is overloaded to mean --proc <name>
    // as well, and `-p 1` was observed matching a process by NAME and reporting
    // an entirely different process. --pid refuses cleanly instead.
    buildArgs: (pid) => ["--pid", String(pid), "--noCategories", "-f", "bytes"],
    why: "phys_footprint for one process -- the app-level memory metric, excludes shared clean pages, includes compressed",
  },
});

/** A PID must be a plausible integer. macOS PIDs are bounded well under this. */
export function isValidPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 4_194_304;
}

// Node 20 can retain execFile's abort listener when a binary is missing. Give
// each OS child its own signal and keep one removable subscription per scan.
const childrenBySignal = new WeakMap();

function subscribeToCancellation(signal, abort) {
  if (typeof events.addAbortListener === "function") {
    const subscription = events.addAbortListener(signal, abort);
    return () => subscription[Symbol.dispose]();
  }

  // Node 20.0–20.4 have no propagation-resistant subscription. Check the
  // signal while a child is live in case an earlier listener suppresses it.
  signal.addEventListener("abort", abort, { once: true });
  const check = setInterval(() => { if (signal.aborted) abort(); }, 50).unref();
  return () => {
    clearInterval(check);
    signal.removeEventListener("abort", abort);
  };
}

function execProbe(file, args, options, completed) {
  const parent = options.signal;
  if (!parent) return execFile(file, args, options, completed);

  let group = childrenBySignal.get(parent);
  if (!group) {
    const children = new Set();
    const abort = () => {
      for (const child of children) child.abort(parent.reason);
    };
    group = { children, unsubscribe: subscribeToCancellation(parent, abort) };
    childrenBySignal.set(parent, group);
  }
  const child = new AbortController();
  group.children.add(child);
  function release() {
    group.children.delete(child);
    if (group.children.size === 0) {
      group.unsubscribe();
      childrenBySignal.delete(parent);
    }
  }
  try {
    return execFile(file, args, { ...options, signal: child.signal }, (...result) => {
      release();
      completed(...result);
    });
  } catch (error) {
    release();
    throw error;
  }
}

// Some hosts reject spawn synchronously. Deliver expected OS launch failures to
// the same result handler used for callback errors. Programming errors still reject.
async function launchProbe(execFileImpl, file, args, bounds, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const completed = (error, stdout) => {
      if (signal?.aborted && error?.code === "ABORT_ERR") reject(signal.reason);
      else resolve({ error, stdout });
    };
    try {
      execFileImpl(file, args, {
        encoding: "utf8", maxBuffer: bounds.maxBufferBytes, timeout: bounds.timeoutMs,
        shell: false, windowsHide: true, signal,
      }, completed);
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOENT", "EAGAIN", "ENOMEM", "EMFILE", "ENFILE"].includes(error?.code)) throw error;
      completed(error, "");
    }
  });
}

export async function runPidProbe(id, pid, { execFileImpl = execProbe, bounds = EXEC_BOUNDS, signal } = {}) {
  if (!Object.hasOwn(PID_PROBES, id)) throw new ProbeError(id, "is not a registered Atlas Care pid-probe");
  if (!isValidPid(pid)) {
    throw new ProbeError(id, `was given ${JSON.stringify(pid)}, which is not a valid pid`);
  }

  const probe = PID_PROBES[id];
  const { error, stdout } = await launchProbe(execFileImpl, probe.file, probe.buildArgs(pid), bounds, signal);
  if (!error) return { ok: true, stdout: String(stdout) };

  const denied = ["EPERM", "EACCES"].includes(error.code)
    || /try as root|Unable to analyze/i.test(`${error.message ?? ""}${stdout ?? ""}`);
  return {
    ok: false, denied,
    reason: error.killed
      ? `exceeded the ${bounds.timeoutMs}ms probe budget`
      : error.code === "ENOENT"
        ? `command "${probe.file}" is not available on this system`
        : denied ? "access to this process was denied" : "could not be read",
  };
}

export class ProbeError extends Error {
  constructor(id, reason, detail) {
    super(`probe "${id}" ${reason}`);
    this.name = "ProbeError";
    this.probeId = id;
    this.reason = reason;
    this.detail = detail ?? null;
  }
}

/**
 * Run one registered probe.
 *
 * Resolves to { ok:true, stdout } or { ok:false, reason, detail }. It never
 * throws for an unavailable command: on a machine where a probe does not exist,
 * that is a fact to report, not a crash. A collector that cannot read something
 * must degrade to "unknown", never to a guess.
 */
export async function runProbe(id, { execFileImpl = execProbe, bounds = EXEC_BOUNDS, signal } = {}) {
  if (!Object.hasOwn(PROBES, id)) {
    throw new ProbeError(id, "is not a registered Atlas Care probe");
  }

  const probe = PROBES[id];
  const { error, stdout } = await launchProbe(execFileImpl, probe.file, probe.args, bounds, signal);
  if (!error) return { ok: true, stdout: String(stdout) };
  return {
    ok: false,
    reason: error.killed || error.signal === "SIGTERM"
      ? `exceeded the ${bounds.timeoutMs}ms probe budget`
      : error.code === "ENOENT"
        ? `command "${probe.file}" is not available on this system`
        : "could not be read",
    detail: (error.message ?? "").slice(0, 200),
  };
}

/** Every probe id, for tests and for the transparency listing in the CLI. */
export function listProbes() {
  const fixed = Object.entries(PROBES).map(([id, probe]) => ({
    id,
    command: [probe.file, ...probe.args].join(" "),
    why: probe.why,
    parameterised: false,
  }));
  // THE PID PROBE WAS MISSING. `--probes` promises "every command Atlas Care
  // may run", and a person auditing this Mac would not have seen
  // /usr/bin/footprint at all. It is the one command that takes a value, so it
  // is exactly the one worth showing -- with the placeholder made obvious.
  const parameterised = Object.entries(PID_PROBES).map(([id, probe]) => ({
    id,
    command: [probe.file, ...probe.buildArgs("<pid>")].join(" "),
    why: probe.why,
    parameterised: true,
  }));
  return [...fixed, ...parameterised];
}
