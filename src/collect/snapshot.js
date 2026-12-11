// Deterministic capture of one machine's health at one instant.
//
// The rule this file exists to enforce: EVERY VALUE IS MEASURED OR NULL.
//
// There is no default, no estimate, and no "reasonable assumption" anywhere
// below. If a probe fails or its output does not parse, the corresponding field
// is null and the reason is recorded in `unavailable`. Downstream code must
// then either say it does not know, or stay quiet -- and because null is
// contagious rather than convenient, a missing measurement cannot quietly
// become a confident number in the final report.
//
// No language model touches anything here. An LLM may later phrase these
// numbers; it may never produce one.

import { runProbe } from "./safe-exec.js";

/** Parse `sysctl -n hw.pagesize`-style single integers. */
function asInt(raw) {
  if (typeof raw !== "string") return null;
  const value = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(value) ? value : null;
}

/**
 * vm_stat prints "Pages free: 24942." -- pages, with a trailing period.
 * Returns a map of label -> page count. Anything unrecognised is skipped
 * rather than coerced.
 */
export function parseVmStat(stdout) {
  const pages = {};
  for (const line of String(stdout).split("\n")) {
    const match = line.match(/^"?([A-Za-z][^:"]*)"?:\s+(\d+)\.?\s*$/);
    if (match) pages[match[1].trim()] = Number.parseInt(match[2], 10);
  }
  return pages;
}

/** `total = 3072.00M  used = 2042.38M  free = 1029.62M  (encrypted)` */
export function parseSwap(stdout) {
  const read = (key) => {
    const match = String(stdout).match(new RegExp(`${key}\\s*=\\s*([\\d.]+)([KMG])`, "i"));
    if (!match) return null;
    const scale = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[match[2].toUpperCase()];
    return Math.round(Number.parseFloat(match[1]) * scale);
  };
  return { totalBytes: read("total"), usedBytes: read("used"), freeBytes: read("free") };
}

/** `{ 1.46 1.61 1.69 }` */
export function parseLoadAvg(stdout) {
  const match = String(stdout).match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
  if (!match) return { one: null, five: null, fifteen: null };
  return {
    one: Number.parseFloat(match[1]),
    five: Number.parseFloat(match[2]),
    fifteen: Number.parseFloat(match[3]),
  };
}

/** `{ sec = 1786551921, usec = 488300 } Wed Aug 12 10:25:21 2026` */
export function parseBootTime(stdout, nowMs) {
  const match = String(stdout).match(/sec\s*=\s*(\d+)/);
  if (!match) return null;
  const bootMs = Number.parseInt(match[1], 10) * 1000;
  const seconds = Math.floor((nowMs - bootMs) / 1000);
  return seconds >= 0 ? seconds : null;
}

/** `df -k` -- 1024-byte blocks. */
export function parseDisk(stdout) {
  const lines = String(stdout).trim().split("\n");
  if (lines.length < 2) return { totalBytes: null, usedBytes: null, availableBytes: null };
  const cols = lines[lines.length - 1].trim().split(/\s+/);
  const kib = (index) => {
    const value = Number.parseInt(cols[index], 10);
    return Number.isFinite(value) ? value * 1024 : null;
  };
  return { totalBytes: kib(1), usedBytes: kib(2), availableBytes: kib(3) };
}

/**
 * `ps -Axo pid=,ppid=,rss=,pcpu=,etime=,comm= -ww`
 *
 * comm may contain spaces (application bundle paths), so it is taken as
 * everything after the five fixed numeric columns rather than split on
 * whitespace.
 */
export function parseProcessTable(stdout) {
  const processes = [];
  for (const line of String(stdout).split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+?)\s*$/);
    if (!match) continue;
    processes.push({
      pid: Number.parseInt(match[1], 10),
      ppid: Number.parseInt(match[2], 10),
      rssBytes: Number.parseInt(match[3], 10) * 1024,
      cpuPercent: Number.parseFloat(match[4]),
      elapsedSeconds: parseEtime(match[5]),
      command: match[6],
    });
  }
  return processes;
}

/** ps etime: `[[dd-]hh:]mm:ss` */
export function parseEtime(raw) {
  const match = String(raw).match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return (
    (days ? Number.parseInt(days, 10) : 0) * 86400 +
    (hours ? Number.parseInt(hours, 10) : 0) * 3600 +
    Number.parseInt(minutes, 10) * 60 +
    Number.parseInt(seconds, 10)
  );
}

/** `sw_vers` key/value block. */
export function parseSwVers(stdout) {
  const read = (key) => {
    const match = String(stdout).match(new RegExp(`${key}:\\s*(.+)`));
    return match ? match[1].trim() : null;
  };
  return { name: read("ProductName"), version: read("ProductVersion"), build: read("BuildVersion") };
}

/**
 * Capture a complete health snapshot.
 *
 * `unavailable` accumulates a reason for every probe that could not be read, so
 * the caller can state plainly what it does not know instead of presenting a
 * partial picture as a whole one.
 */
export const CAPTURE_BUDGET_MS = 15_000;

export async function captureSnapshot({ run = runProbe, now = () => Date.now(), budgetMs = CAPTURE_BUDGET_MS, signal } = {}) {
  const capturedAtMs = now();
  const unavailable = [];
  // The budget is end-to-end, not per-probe. A per-call timeout that ignores
  // time already spent is how a capture advertising 15s takes 60 -- borrowed
  // from the Bridge status capabilities, which learned it the hard way.
  const remaining = () => budgetMs - (now() - capturedAtMs);

  const read = async (id) => {
    signal?.throwIfAborted();
    if (remaining() <= 0) {
      unavailable.push({ probe: id, reason: `the ${budgetMs}ms capture budget was exhausted before this probe ran` });
      return null;
    }
    const result = await run(id, { signal, bounds: { timeoutMs: Math.max(1, remaining()), maxBufferBytes: 8 * 1024 * 1024 } });
    if (!result.ok) {
      unavailable.push({ probe: id, reason: result.reason });
      return null;
    }
    return result.stdout;
  };

  const [osRaw, archRaw, cpuRaw, coresRaw, memRaw, pageRaw, bootRaw, vmRaw, swapRaw, loadRaw, psRaw, dfRaw, pressureRaw] =
    await Promise.all([
      read("os_version"),
      read("arch"),
      read("cpu_brand"),
      read("cpu_count"),
      read("mem_total"),
      read("page_size"),
      read("boot_time"),
      read("vm_stat"),
      read("swap"),
      read("load_avg"),
      read("process_table"),
      read("disk"),
      read("pressure_level"),
    ]);

  const os = osRaw ? parseSwVers(osRaw) : { name: null, version: null, build: null };
  const pageSize = asInt(pageRaw);
  const memTotalBytes = asInt(memRaw);
  const cpuCount = asInt(coresRaw);

  // Pages -> bytes only when the page size is actually known. Assuming 4096 or
  // 16384 here would be exactly the kind of invented number this file forbids;
  // Apple silicon uses 16384 and Intel 4096, so a default would be wrong on
  // half the fleet and silently so.
  const vmPages = vmRaw ? parseVmStat(vmRaw) : {};
  const toBytes = (label) =>
    pageSize !== null && typeof vmPages[label] === "number" ? vmPages[label] * pageSize : null;

  const memory = {
    totalBytes: memTotalBytes,
    freeBytes: toBytes("Pages free"),
    activeBytes: toBytes("Pages active"),
    inactiveBytes: toBytes("Pages inactive"),
    wiredBytes: toBytes("Pages wired down"),
    // Physical pages the compressor occupies.
    compressorOccupiedBytes: toBytes("Pages occupied by compressor"),
    // Logical data currently held inside those pages. When this greatly
    // exceeds the occupied size, the machine is leaning on compression --
    // the signal that most often explains "slow but the CPU looks idle".
    compressedDataBytes: toBytes("Pages stored in compressor"),
    swap: swapRaw ? parseSwap(swapRaw) : { totalBytes: null, usedBytes: null, freeBytes: null },
  };
  // The honest "how much headroom is there" figure. macOS deliberately keeps
  // pages inactive and file-backed rather than free, so `freeBytes` alone is
  // NOT headroom -- on a healthy machine it is routinely near zero. Inactive,
  // speculative and purgeable pages can all be handed to a new allocation
  // without swapping, so reclaimable is what a person actually has left.
  memory.reclaimableBytes =
    [memory.freeBytes, toBytes("Pages inactive"), toBytes("Pages speculative"), toBytes("Pages purgeable")]
      .every((value) => value === null)
      ? null
      : [memory.freeBytes, toBytes("Pages inactive"), toBytes("Pages speculative"), toBytes("Pages purgeable")]
          .reduce((sum, value) => sum + (value ?? 0), 0);

  // macOS's own verdict. 1 normal / 2 warning / 4 critical. This outranks every
  // heuristic below it, in both directions.
  const pressureCode = asInt(pressureRaw);
  memory.pressureLevel =
    pressureCode === null
      ? { code: null, label: null, determined: false }
      : {
          code: pressureCode,
          label: { 1: "normal", 2: "warning", 4: "critical" }[pressureCode] ?? "unrecognized",
          determined: pressureCode === 1 || pressureCode === 2 || pressureCode === 4,
        };

  memory.compressionRatio =
    memory.compressedDataBytes && memory.compressorOccupiedBytes
      ? Number((memory.compressedDataBytes / memory.compressorOccupiedBytes).toFixed(2))
      : null;

  const elapsedMs = now() - capturedAtMs;

  return {
    capturedAt: new Date(capturedAtMs).toISOString(),
    captureElapsedMs: elapsedMs,
    captureWithinBudget: elapsedMs <= budgetMs,
    device: {
      os,
      arch: archRaw ? archRaw.trim() : null,
      cpuModel: cpuRaw ? cpuRaw.trim() : null,
      cpuCount,
      memTotalBytes,
      uptimeSeconds: bootRaw ? parseBootTime(bootRaw, capturedAtMs) : null,
    },
    cpu: { loadAverage: loadRaw ? parseLoadAvg(loadRaw) : { one: null, five: null, fifteen: null }, cpuCount },
    memory,
    storage: dfRaw ? parseDisk(dfRaw) : { totalBytes: null, usedBytes: null, availableBytes: null },
    processes: psRaw ? parseProcessTable(psRaw) : [],
    unavailable,
  };
}
