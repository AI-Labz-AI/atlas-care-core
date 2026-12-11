// The one report: what was watched, what happened, what to do.
//
// Section order follows the order a person actually asks the questions, and the
// hardest constraint is in section 3: application memory was measured AFTER the
// window, so it is presented as CONTEXT and is never allowed to borrow
// during-the-window language.

import { STANCE } from "../advise/recommend.js";
import { RELATION } from "../diagnose/observation.js";
import { CAPTURE_BOUNDS } from "../capture/slow-moment.js";

const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(2)} GB`;
const capitalise = (t) => String(t).charAt(0).toUpperCase() + String(t).slice(1);

const wrap = (text, width = 66, indent = "      ") => {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = "";
  for (const word of words) {
    if (line.length + word.length + 1 > width) { lines.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.map((l) => indent + l).join("\n");
};

export function renderDiagnosis(d) {
  const lines = [];
  const push = (t = "") => lines.push(t);
  const rule = () => push("-".repeat(70));
  const advice = d.advice;

  push("ATLAS CARE — SLOW MOMENT DIAGNOSIS");
  push("=".repeat(70));
  push();
  push("  Atlas Care only watched and measured. It cannot quit an application,");
  push("  stop a process, or change a setting, and it did none of those things.");
  push();
  // A failed diagnosis says so at the top, before any section invites a reader
  // to draw conclusions from evidence that was never gathered.
  if (d.status === "failed") {
    push("  THIS DIAGNOSIS FAILED. Something went wrong while measuring, so what");
    push("  follows is incomplete and may be missing the very thing you were");
    push("  looking for.");
    if (d.failureReason) push(`    reason — ${d.failureReason}`);
    push();
  } else if (d.status === "partial") {
    push("  PARTIAL. Some evidence is missing or was interrupted; each section");
    push("  below says what it could and could not establish.");
    push();
  }

  // ---- 1. WHAT WAS WATCHED ----------------------------------------------
  push("1. WHAT WAS WATCHED");
  rule();
  push();
  if (d.cancelled) {
    push(`  You cancelled after ${d.observedSeconds}s of a requested ${d.requestedSeconds}s.`);
    push("  Everything below is what had been measured by that point.");
  } else if (d.window) {
    push(`  A ${d.observedSeconds}s window (you asked for ${d.requestedSeconds}s).`);
    if (d.durationWasClamped) {
      // Say so rather than silently substituting a different number.
      push(`  You requested ${d.requestedSecondsRaw}s; that is outside the ` +
           `${CAPTURE_BOUNDS.minDurationSeconds}–${CAPTURE_BOUNDS.maxDurationSeconds}s range,`);
      push(`  so ${d.requestedSeconds}s was used.`);
    }
  } else {
    push("  The window could not be established — too few samples were taken.");
  }
  push();
  for (const o of d.observations) {
    const mark = o.relation === RELATION.CORRELATED ? "IN WINDOW " : "context   ";
    push(`    ${mark} ${o.id.padEnd(20)} ${o.completeness.padEnd(11)} ${o.durationMs}ms`);
    push(wrap(o.describes, 62, "               "));
  }
  push();
  push("  Only the lines marked IN WINDOW can say anything about what happened");
  push("  during the slowdown. The rest describe the machine around it.");
  push();
  const t = d.timing;
  push(`  Work around the window took ${t.totalOverheadMs}ms of a ${t.budgetMs}ms budget` +
       `${d.withinBudget ? "" : "  — OVER BUDGET"}.`);
  push("  The window itself is not counted against that budget.");
  if (t.applicationBudgetMs !== null && t.applicationBudgetMs < d.applicationDefaultBudgetMs) {
    push(`  Application memory was given a reduced ${t.applicationBudgetMs}ms because`);
    push(`  ${t.overheadBeforeApplicationsMs}ms had already been spent.`);
  }
  push();

  // ---- 2. WHAT OCCURRED DURING THE SLOW WINDOW ---------------------------
  push("2. WHAT OCCURRED DURING THE SLOW WINDOW");
  rule();
  push();
  if (!d.correlation.determined) {
    push(`  Nothing could be established: ${d.correlation.reason}.`);
  } else if (d.correlation.statements.length === 0) {
    // The note already opens with this sentence; printing both repeated it.
    push(wrap(d.nothingObservedNote ?? "Nothing measurable appeared during this window.", 66, "  "));
  } else {
    for (const s of d.correlation.statements) push(wrap(`· ${s.text}`, 66, "  "));
    push();
    push(wrap(d.correlation.interpretation, 66, "  "));
  }
  if (d.correlation.incompleteCapture) {
    push();
    push("  That capture was incomplete, so it may have missed something.");
  }
  push();

  // ---- 3. APPLICATION MEMORY CONTEXT -------------------------------------
  push("3. APPLICATION MEMORY CONTEXT");
  rule();
  push();
  const appObs = d.observations.find((o) => o.id === "application.memory");
  if (!appObs) {
    push("  Application memory was not measured.");
  } else if (appObs.completeness === "unavailable") {
    push("  Application memory was unavailable. Care could not confirm a footprint.");
  } else {
    // THE CONSTRAINT. Measured after the window closed, so it is context.
    push("  Measured AFTER the window closed, not during it. These figures");
    push("  describe the machine as it was just afterwards; they are not");
    push("  evidence of what any application was doing while it felt slow.");
    push();
    // Ordered by measured size, because this section answers "what is using
    // memory". Recommendation rank orders by what to DO, which is a different
    // question and produced a visibly jumbled list here.
    const apps = advice.recommendations
      .filter((r) => r.targetKey)
      .sort((a, b) => (b.recoverableBytes ?? b.observedBytes ?? 0) - (a.recoverableBytes ?? a.observedBytes ?? 0));
    if (apps.length === 0) push("    (no application met the bar for reporting)");
    for (const r of apps.slice(0, 6)) {
      const amount = r.recoverableBytes ?? r.observedBytes;
      push(`    ${(Number.isFinite(amount) ? gb(amount) : "Unavailable").padStart(9)}  ${r.evidenceState.padEnd(9)} ${r.title}`);
    }
  }
  push();

  // ---- 4. WHAT IS WORTH DOING --------------------------------------------
  push("4. WHAT IS WORTH DOING");
  rule();
  push();
  const actions = advice.recommendations.filter((r) => r.stance === STANCE.ACT);
  if (advice.noActionRecommended) {
    push("  NO ACTION RECOMMENDED.");
    push();
    push(wrap(advice.noActionReason, 66, "  "));
  } else {
    for (const [i, r] of actions.entries()) renderOne(push, r, i + 1);
  }
  push();
  const investigations = advice.recommendations.filter((r) => r.stance === STANCE.INVESTIGATE);
  if (investigations.length > 0) {
    push("  WORTH A LOOK — but not supported well enough to act on:");
    push();
    for (const r of investigations) {
      push(`    · ${r.title}`);
      push(wrap(r.whyItMatters, 62, "        "));
    }
    push();
  }

  // ---- 5. WHAT SHOULD NOT BE TOUCHED -------------------------------------
  const leave = advice.recommendations.filter((r) => r.stance === STANCE.DO_NOT_TOUCH);
  push("5. WHAT SHOULD NOT BE TOUCHED");
  rule();
  push();
  if (leave.length === 0) {
    push("  Nothing was identified as needing to be deliberately left alone.");
  } else {
    push("  Atlas Care is telling you to leave these items alone. Each entry");
    push("  below explains why acting on it would not be justified.");
    push();
    for (const r of leave) {
      push(`  ${r.title}`);
      push(wrap(r.whyItMatters, 62, "      "));
      push(`      evidence — ${r.evidenceIds.join(", ")}  ·  ${r.evidenceState}`);
      push();
    }
  }
  push();

  // ---- 6. WHAT WAS NOT MEASURED ------------------------------------------
  push("6. WHAT WAS NOT MEASURED");
  rule();
  push();
  const gaps = [
    ...d.unavailable,
    ...advice.unknowns,
    ...(advice.allDomainsMeasured ? [] : [advice.pressure.unmeasuredExplanation]),
    ...(d.captureComplete ? [] : ["the capture did not complete, so the window may have gaps"]),
  ].filter(Boolean);
  if (gaps.length === 0) {
    push("  Nothing material was left unmeasured in what is reported above.");
  } else {
    for (const gap of [...new Set(gaps)]) push(wrap(`· ${capitalise(gap)}`, 66, "  "));
  }
  push();
  push("  Application memory was measured after the window, never during it.");
  push();

  // ---- 7. IF THE PROBLEM DID NOT APPEAR ----------------------------------
  push("7. IF THE PROBLEM DID NOT APPEAR");
  rule();
  push();
  push("  Run this again while it is happening. These counters describe the");
  push("  moment they are watching, so a slowdown that has already passed");
  push(`  leaves nothing for them to see. A longer window (up to`);
  push("  300s) makes an intermittent problem more likely to be caught.");
  push();
  if (d.observedSeconds > 0 && d.observedSeconds < 10) {
    push(`  This window was only ${d.observedSeconds}s — short enough that an`);
    push("  intermittent stall could easily have fallen outside it.");
    push();
  }

  push("-".repeat(70));
  push("Atlas Care read this machine's own counters and changed nothing. It has");
  push("no ability to quit an application, stop a process, or alter a setting.");
  return lines.join("\n");
}

function renderOne(push, r, index) {
  push(`  ${index}. ${r.title}`);
  push(wrap(`observed — ${r.observed}`, 62));
  push(wrap(`why — ${r.whyItMatters}`, 62));
  push(wrap(`do — ${r.expectedHumanAction}`, 62));
  push(`      evidence — ${r.evidenceIds.join(", ")}  ·  ${r.evidenceState}`);
  push(`      reversible — ${r.reversibility}  ·  risk ${r.risk}  ·  ` +
       `Atlas Care can do this itself — ${r.atlasCanExecute ? "yes" : "NO"}`);
  push();
}
