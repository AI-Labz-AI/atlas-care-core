// Presenting recommendations.
//
// The structure answers five questions in order, because that is the order a
// person actually asks them:
//
//   WHAT ATLAS CARE SEES      -- the observations, before any advice
//   WHAT IS WORTH DOING       -- possibly nothing, said plainly
//   WHAT SHOULD NOT BE TOUCHED -- the section that prevents harm
//   WHAT IS UNKNOWN           -- named, never omitted
//
// with WHY and the supporting EVIDENCE attached to every line rather than
// gathered in a footnote nobody reads.

import { STANCE } from "../advise/recommend.js";

const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(2)} GB`;
const wrap = (text, width = 68, indent = "      ") => {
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

const capitalise = (text) => String(text).charAt(0).toUpperCase() + String(text).slice(1);

export function renderAdvice(advice, { correlation = null } = {}) {
  const lines = [];
  const push = (t = "") => lines.push(t);
  const rule = (char = "-") => push(char.repeat(70));

  push("ATLAS CARE — WHAT IS WORTH DOING");
  push("=".repeat(70));
  push();
  push("  Atlas Care cannot do any of this. It has no executor and no ability");
  push("  to quit an application, stop a process, or change a setting. Every");
  push("  line below is something a person would do, or deliberately not do.");
  push();

  // ---- WHAT ATLAS CARE SEES ----------------------------------------------
  push("WHAT ATLAS CARE SEES");
  rule();
  // WHAT WAS MEASURED, before what it showed.
  //
  // CORRECTED after review. The else-branch here said "No pressure of any kind
  // was measured on this Mac" whenever no finding existed -- including when the
  // probes had failed and measured nothing at all.
  if (advice.pressureMeasured) {
    push(`  Measured pressure on this Mac: ${advice.pressureFindingIds.join(", ")}`);
  } else if (advice.allDomainsMeasured) {
    push("  Every pressure signal was measured, and all of them were quiet.");
    push("  Applications may still be large. Large is not the same as a problem.");
  } else {
    push(`  ${capitalise(advice.pressure.unmeasuredExplanation)}.`);
    push("  Atlas Care will not tell you this Mac is fine on evidence it does not");
    push("  have. Nothing below rests on an assumption that it is.");
  }
  for (const [name, domain] of Object.entries(advice.pressure?.domains ?? {})) {
    push(`    ${name.padEnd(8)} ${domain.state}` +
         (domain.sourcesReporting.length > 0 ? `  from ${domain.sourcesReporting.join(", ")}` : "  (no source reported)"));
  }
  if (correlation?.determined) {
    push();
    if (correlation.statements.length === 0) {
      push(`  During the ${correlation.windowSeconds}s window you reported as slow, nothing`);
      push("  measurable was observed.");
    } else {
      push(`  During the ${correlation.windowSeconds}s window you reported as slow:`);
      for (const statement of correlation.statements) push(`    · ${statement.text}`);
      push();
      push(wrap(correlation.interpretation, 66, "    "));
    }
    if (correlation.incompleteCapture) {
      push("    (that capture was incomplete, so it may have missed something)");
    }
  } else if (correlation) {
    push();
    push(`  No slow-moment capture was available: ${correlation.reason}.`);
    push("  That is not evidence the machine was fine — nothing was watched.");
  }
  push();

  // ---- WHAT IS WORTH DOING -----------------------------------------------
  push("WHAT IS WORTH DOING");
  rule();
  const actions = advice.recommendations.filter((r) => r.stance === STANCE.ACT);
  const investigations = advice.recommendations.filter((r) => r.stance === STANCE.INVESTIGATE);

  if (advice.noActionRecommended) {
    push();
    push("  NO ACTION RECOMMENDED.");
    push();
    push(wrap(advice.noActionReason, 66, "  "));
    push();
  } else {
    push();
    for (const [index, r] of actions.entries()) renderOne(push, r, index + 1);
  }

  if (investigations.length > 0) {
    push("WORTH A LOOK — but Atlas Care cannot justify an action");
    rule();
    push();
    for (const [index, r] of investigations.entries()) renderOne(push, r, index + 1);
  }

  // ---- WHAT SHOULD NOT BE TOUCHED ----------------------------------------
  const leave = advice.recommendations.filter((r) => r.stance === STANCE.DO_NOT_TOUCH);
  if (leave.length > 0) {
    push("WHAT SHOULD NOT BE TOUCHED");
    rule();
    push();
    // CORRECTED after review. This said "Closing them would cost you your open
    // work and free memory this Mac is not short of" -- UNCONDITIONALLY. Under
    // measured memory pressure with a sub-material application, the same report
    // stated both that pressure was measured AND that the Mac was not short of
    // memory. The reason to leave a small application alone is that it is too
    // small to plausibly help, not that memory is plentiful.
    //
    // A shared heading must never make a claim stronger than the weakest entry
    // beneath it. This one now claims nothing about memory at all; each entry
    // carries its own reason, derived from its own evidence.
    push("  Atlas Care is telling you to leave these items alone. Each entry");
    push("  below explains why acting on it would not be justified.");
    push();
    for (const r of leave) {
      push(`  ${r.title}`);
      push(wrap(r.observed, 66));
      push(wrap(r.whyItMatters, 66));
      push(`      evidence — ${r.evidenceIds.join(", ")}  ·  ${r.evidenceState}`);
      for (const unknown of r.unknowns) push(`      unknown  — ${unknown}`);
      push();
    }
  }

  // ---- WHAT IS UNKNOWN ---------------------------------------------------
  push("WHAT IS UNKNOWN");
  rule();
  push();
  // Same rule applied here: "nothing was left unmeasured" is a claim about
  // coverage, and it cannot be made while a pressure domain went unread.
  if (advice.unknowns.length === 0 && advice.allDomainsMeasured) {
    push("  Nothing material was left unmeasured in what is reported above.");
  } else if (advice.unknowns.length === 0) {
    push(`  ${capitalise(advice.pressure.unmeasuredExplanation)}.`);
  } else {
    for (const unknown of advice.unknowns) push(wrap(`· ${unknown}`, 66, "  "));
  }
  push();
  push(`  ${advice.machineTotalOmittedBecause}, so no machine-wide total is given.`);
  push();

  rule("-");
  push("HOW THIS WAS ORDERED");
  for (const step of advice.rankingRule) push(`  ${step}`);
  push();
  push("Atlas Care read this machine's own counters. It changed nothing, and it");
  push("has no capability to change anything.");
  return lines.join("\n");
}

function renderOne(push, r, index) {
  push(`  ${index}. ${r.title}`);
  push(wrap(`observed — ${r.observed}`, 66));
  push(wrap(`why — ${r.whyItMatters}`, 66));
  push(wrap(`do — ${r.expectedHumanAction}`, 66));
  push(`      evidence — ${r.evidenceIds.join(", ")}`);
  push(`      confidence — ${r.evidenceState}` +
       (r.recoverableBytes ? `  ·  would return ${gb(r.recoverableBytes)}` : ""));
  push(`      reversible — ${r.reversibility}  ·  risk ${r.risk}  ·  effort ${r.effort}`);
  push(`      needs admin — ${r.requiresAdmin ? "yes" : "no"}  ·  ` +
       `Atlas Care can do this itself — ${r.atlasCanExecute ? "yes" : "NO"}`);
  for (const unknown of r.unknowns) push(wrap(`unknown — ${unknown}`, 66));
  push();
}
