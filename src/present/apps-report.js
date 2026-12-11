// Rendering for `atlas-care --apps`.
//
// Extracted from the CLI so the four explanation-block combinations can be
// tested. They were previously nested -- the "[pid N]" note only printed when
// some OTHER application happened to be partial -- so a machine with
// PID-scoped records and no partial bundle showed the notation with nothing
// explaining it.

const GB = 1024 ** 3;
const gb = (b) => `${(b / GB).toFixed(2)} GB`;

export function renderApplications(result) {
  const lines = [];
  const push = (text = "") => lines.push(text);


const GB = 1024 ** 3;
const gb = (b) => `${(b / GB).toFixed(2)} GB`;
push("ATLAS CARE — PER-APPLICATION MEMORY");
push("=".repeat(66));
push();
push(`Measured the ${result.candidatesConsidered} largest of ${result.totalProcessCount} processes, in ${result.elapsedMs}ms.`);
push(`Metric: ${result.metric} — ${result.metricMeaning}`);
push();
push(`  ${"APPLICATION".padEnd(26)} ${"FOOTPRINT".padStart(10)} ${"SUMMED RSS".padStart(11)}   PROCESSES`);
push("  " + "-".repeat(62));
for (const app of result.applications) {
  push(
    `  ${(app.grouped ? app.application : `${app.application} [pid ${app.key.replace("pid:", "")}]`).slice(0, 26).padEnd(26)} ` +
      `${gb(app.footprintBytes).padStart(10)} ${gb(app.summedRssBytes).padStart(11)}   ` +
      (app.grouped ? `${app.measuredProcessCount} of ${app.totalProcessCount}` : "1 process") +
      (app.allProcessesMeasured ? "" : "  ← PARTIAL"),
  );
}
push();
push("  FOOTPRINT  = memory this application is charged for: its own dirty and");
push("               compressed pages. Excludes clean pages shared with others.");
push("  SUMMED RSS = resident pages added up across processes. Counts shared pages");
push("               once per process, and cannot see compressed pages at all.");
push("               The two answer different questions; neither is 'the' number.");
// Two INDEPENDENT conditions. They were nested, so a machine with
// PID-scoped records but no partial bundled application printed "[pid 123]"
// with nothing explaining the notation.
const hasUngrouped = result.applications.some((app) => !app.grouped);
const hasPartial = result.applications.some((app) => !app.allProcessesMeasured);

if (hasUngrouped) {
  push();
  push("  [pid N]    = not inside an application bundle, so it is reported on its own.");
  push("               Atlas Care has no evidence that same-named binaries from");
  push("               different paths are one application, so it does not merge them.");
}
if (hasPartial) {
  push();
  push("  PARTIAL    = this application has more processes than were measured, so its");
  push("               figure is a LOWER BOUND, not the application's total. Only the");
  push(`               ${result.candidatesConsidered} largest processes machine-wide are measured, to keep this`);
  push("               bounded.");
}
if (result.denied.length > 0) {
  push();
  push(`  NOT MEASURED — ${result.denied.length} process(es) denied access (owned by another user).`);
  push("  They contribute nothing to the totals above rather than counting as zero.");
}
if (result.unavailable.length > 0) {
  push(`  NOT MEASURED — ${result.unavailable.length} process(es) unavailable.`);
}
push();
push("-".repeat(66));
push("Atlas Care read this machine's own counters. It changed nothing.");

  return lines.join("\n");
}
