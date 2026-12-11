// Presenting bounded application memory.
//
// Every number here has to survive one question: "complete according to what?"
// A complete total says so and says what made it complete. A partial total is
// labelled a lower bound, in the same column, with the reason attached.

import { COMPLETENESS } from "../collect/app-memory.js";

const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(2)} GB`;

export function renderApplicationMemory(result) {
  const lines = [];
  const push = (text = "") => lines.push(text);

  push("ATLAS CARE — APPLICATION MEMORY");
  push("=".repeat(72));
  push();
  push(`  Measured ${result.callsAttempted} process(es) in ${result.elapsedMs}ms.`);
  push(`  ${result.bundledApplicationsObserved} bundled applications were seen; ` +
       `the ${result.candidatesConsidered} largest were measured.`);
  if (result.applicationsNotAttempted > 0) {
    push(`  ${result.applicationsNotAttempted} smaller application(s) were not measured at all.`);
  }
  if (result.budgetExhausted) {
    push(`  BUDGET REACHED (${result.budgetExhausted}) — the sweep stopped early and says so below.`);
  }
  push(`  Process count: ${result.initialProcessCount ?? "unknown"} before, ${result.finalProcessCount ?? "unknown"} after.`);
  push();

  if (result.applications.length === 0) {
    push("  No application could be measured.");
    push(`  ${result.machineTotalOmittedBecause}`);
    return lines.join("\n");
  }

  for (const app of result.applications) {
    const complete = app.completeness === COMPLETENESS.COMPLETE;
    push(`  ${app.label}`);
    const footprint = app.measuredProcessCount > 0
      ? gb(app.footprintBytes) + (complete ? "" : "   (LOWER BOUND)")
      : "Unavailable";
    push(`    footprint      ${footprint}`);
    push(`    processes      ${app.measuredProcessCount} measured of ${app.initialProcessCount} seen at the start, ` +
         `${app.finalProcessCount ?? "unknown"} at the end`);
    push(`    completeness   ${app.completeness}`);
    push(`    why            ${app.reasoning}`);

    const shortfall = [
      ["denied", app.deniedCount],
      ["exited during measurement", app.vanishedCount],
      ["identity changed", app.changedIdentityCount],
      ["unmeasured (process budget)", app.unmeasuredBudgetCount],
      ["unmeasured (time budget)", app.timedOutCount],
      ["unclassified", app.unclassifiedCount],
      ["identity unconfirmed", app.unconfirmedIdentityCount],
      ["appeared mid-measurement", app.appearedCount],
    ].filter(([, n]) => n > 0);
    if (shortfall.length > 0) {
      push(`    not counted    ${shortfall.map(([label, n]) => `${n} ${label}`).join(", ")}`);
    }
    push(`    summed RSS     ${gb(app.summedRssBytes)}  — a DIFFERENT measurement, not a check on the above`);
    push();
  }

  push("-".repeat(72));
  push("  No machine-wide total is given.");
  push(`  ${result.machineTotalOmittedBecause}.`);
  push();
  push("  On footprint vs RSS:");
  push(`  ${result.metricNote}`);
  push();
  push("  Atlas Care read this machine's own counters. It changed nothing.");
  return lines.join("\n");
}
