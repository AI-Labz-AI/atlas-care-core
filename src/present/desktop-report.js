// Read-only presentation of the existing diagnostic engine's evidence.
import { cpus } from "node:os";

export function cpuCounterReading(read = cpus) {
  try {
    const cores = read();
    if (!cores.length) return null;
    return cores.map(({ times }) => {
      const ticks = [times.user,times.nice,times.sys,times.irq,times.idle];
      if (!ticks.every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("counter unavailable");
      return ticks;
    });
  } catch { return null; }
}

export function cpuInterval(first, last) {
  if (!first?.length || first.length !== last?.length) return null;
  let total = 0, idle = 0;
  for (let i = 0; i < first.length; i++) {
    for (let t = 0; t < 5; t++) {
      const delta = last[i][t] - first[i][t];
      if (!Number.isFinite(delta) || delta < 0) return null;
      total += delta;
      if (t === 4) idle += delta;
    }
  }
  return total > 0 ? { busy:total - idle, total } : null;
}

function suggestion(item, snapshot) {
  const card = {title:item.title, stance:item.stance, observed:item.observed,
    why:item.whyItMatters, action:item.expectedHumanAction,
    benefit:item.stance === "DO_NOT_TOUCH" ? "Keep using your Mac without interrupting work."
      : item.stance === "INVESTIGATE" ? "Checking first can help you decide whether a change is worthwhile."
      : "This may relieve the measured constraint. The effect depends on your workload."};
  if (item.id === "storage.free-space") {
    card.observed = Number.isFinite(snapshot?.available) && Number.isFinite(snapshot?.capacity)
      ? `The data volume had ${(snapshot.available / 2**30).toFixed(1)} GiB available out of ${(snapshot.capacity / 2**30).toFixed(1)} GiB.`
      : item.observed;
    card.action = "Choose Review recovery options to see which caches have measurable space available. You can inspect one option before deciding whether to proceed.";
    card.why = "Apps and macOS need room for temporary files, updates and saving work.";
    card.benefit = "Care can compare storage before and after cleanup. Archiving media to an SSD preserves a recovery copy and frees zero internal bytes.";
  }
  return card;
}

export function projectReport(diagnosis, cpuSamples, snapshot) {
  const cpu = [];
  let busy = 0, total = 0;
  for (let i = 1; i < cpuSamples.length; i++) {
    const before = cpuSamples[i-1], after = cpuSamples[i];
    const counts = after.at > before.at ? cpuInterval(before.ticks,after.ticks) : null;
    if (counts) { busy += counts.busy; total += counts.total; }
    cpu.push({at:after.at, percent:counts ? 100 * counts.busy / counts.total : null});
  }
  const capture = diagnosis.capture ?? {};
  const steps = diagnosis.advice?.recommendations ?? [];
  const limits = new Set(diagnosis.unavailable);
  const advice = steps.filter(item => {
    const coverageOnly = item.id === "app.not-attempted" ||
      ["app.unavailable:", "app.pressure-unknown:", "app.unknown-materiality:"].some(prefix => item.id?.startsWith(prefix));
    if (coverageOnly) limits.add(item.observed || item.title);
    return !coverageOnly;
  });
  const storage = advice.find(item => item.id === "storage.free-space" && item.stance === "ACT");
  const ordered = storage ? [storage, ...advice.filter(item => item !== storage)] : advice;
  const cards = ordered.map(item => suggestion(item, snapshot));
  const actions = cards.filter(c=>c.stance==="ACT").length;
  const investigations = cards.filter(c=>c.stance==="INVESTIGATE").length;
  if (!total || cpu.some(p=>p.percent===null)) limits.add("CPU activity was unavailable for one or more intervals.");
  if (!snapshot?.pressure) limits.add("macOS memory pressure was unavailable.");
  if (!Number.isFinite(snapshot?.available) || !Number.isFinite(snapshot?.capacity)) limits.add("Free space or volume capacity was unavailable.");
  const memory = [];
  let elapsed = 0;
  for (const point of capture.series ?? []) {
    elapsed += point.seconds;
    memory.push({seconds:elapsed, swapping:point.swapPagesPerSecond, compressing:point.compressionPagesPerSecond});
  }
  if (!memory.length || memory.some(p=>!Number.isFinite(p.swapping))) limits.add("Memory swap activity was unavailable for part or all of the scan.");
  const quiet = diagnosis.correlation?.observedQuiet === true;
  const findings = (diagnosis.correlation?.statements ?? []).map(s=>s.text);
  let headline;
  if (diagnosis.status==="failed") headline="This scan could not finish";
  else if (diagnosis.cancelled) headline="Your scan stopped early";
  else if (actions) headline=storage
    ? "Your Mac is running low on disk space" : "One or more readings deserve attention";
  else if (diagnosis.status!=="success" || limits.size) headline="Some checks were incomplete";
  else if (findings.length) headline="Changes showed up during your scan";
  else if (quiet && diagnosis.advice?.noActionRecommended) headline="No immediate action recommended";
  else headline="Your scan results are ready";
  return {headline, actions, investigations, findings, cards, limitations:[...limits],
    lowStorage:Boolean(storage),
    quiet, cpu, cpuAverage:total ? 100*busy/total : null, memory,
    cpuStart:cpuSamples[0]?.at ?? null, startedAt:diagnosis.startedAt,
    endedAt:diagnosis.endedAt, window:diagnosis.window ?? null};
}
