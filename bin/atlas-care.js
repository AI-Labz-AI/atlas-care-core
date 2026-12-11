#!/usr/bin/env node
// Atlas Care CLI — read-only system health.
//
// This binary can only observe. There is no code path from here to a mutation:
// the probe registry contains inspection commands exclusively, and no executor
// exists yet. `--probes` prints the complete list so a user can audit exactly
// what Atlas Care runs on their machine before they run it.

import { captureSnapshot } from "../src/collect/snapshot.js";
import { buildCareReport, renderText } from "../src/present/report.js";
import { listProbes } from "../src/collect/safe-exec.js";
import { samplePressure, classifyActivity } from "../src/collect/pressure-sample.js";
import { captureSlowMoment, summarizeCapture, CAPTURE_BOUNDS } from "../src/capture/slow-moment.js";
import { buildCaptureReport, renderCapture } from "../src/present/capture-report.js";
import { buildPlan, renderPlan } from "../src/action/plan.js";
import { measureApplications, toPlanInput, COMPLETION_BOUNDS } from "../src/collect/app-memory.js";
import { renderApplicationMemory } from "../src/present/app-memory-report.js";
import { buildRecommendations, eligibilityFor, STANCE } from "../src/advise/recommend.js";
import { correlateCapture } from "../src/advise/correlate.js";
import { renderAdvice } from "../src/present/advice-report.js";
import { deriveFindings } from "../src/assess/health.js";
import { diagnoseSlow } from "../src/diagnose/diagnose-slow.js";
import { renderDiagnosis } from "../src/present/diagnose-report.js";
import { exitCodeFor, STATUS, sanitizeFailure } from "../src/diagnose/outcome.js";
import { atlasCareVersion } from "../src/version.js";

const argv = process.argv.slice(2);
const args = new Set(argv);

/** `--flag [seconds]` -- the seconds argument is optional, for either flag. */
function secondsFor(flag) {
  const index = argv.indexOf(flag);
  if (index === -1) return null;
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) return CAPTURE_BOUNDS.defaultDurationSeconds;
  const parsed = Number.parseInt(next, 10);
  return Number.isFinite(parsed) ? parsed : CAPTURE_BOUNDS.defaultDurationSeconds;
}
const captureSeconds = () => secondsFor("--capture-slow");

if (args.has("--version") || args.has("-v")) {
  // Bare value, so it can be piped and compared without parsing prose.
  console.log(atlasCareVersion());
  process.exit(0);
}

if (args.has("--help") || args.has("-h")) {
  console.log(`Atlas Care ${atlasCareVersion()} — find out why your Mac feels slow.

Atlas Care reads this Mac's own counters and explains what it finds. It cannot
quit an application, stop a process, delete anything, or change a setting — and
it does not try. There is no account, no network connection and no telemetry.

START HERE

  atlas-care --diagnose-slow 30
                          Run this WHILE the Mac feels slow. Atlas Care watches
                          for ${CAPTURE_BOUNDS.defaultDurationSeconds} seconds, then explains what happened during
                          that window, what is worth doing, and what to leave
                          alone. Press Ctrl-C at any time — it stops watching
                          and still reports what it measured.

                          You can ask for a different length, from ${CAPTURE_BOUNDS.minDurationSeconds}s to
                          ${CAPTURE_BOUNDS.maxDurationSeconds}s: atlas-care --diagnose-slow 60

  If the slowdown has already passed, run it again next time it happens. These
  counters describe the moment they are watching, so there is nothing to see
  once it is over.

EVERYTHING ELSE

  atlas-care              A general health report for this Mac
  atlas-care --apps       How much memory each application is using, measured
                          completely where it can be. Any total that is not
                          complete says so, and says why.
  atlas-care --capture-slow [s]
                          Just watch, without the advice
                          (default ${CAPTURE_BOUNDS.defaultDurationSeconds}s, ${CAPTURE_BOUNDS.minDurationSeconds}–${CAPTURE_BOUNDS.maxDurationSeconds}s)
  atlas-care --plan       PREVIEW ONLY. Shows what a person could choose to do.
                          Atlas Care cannot carry any of it out — there is no
                          code in it that can.
  atlas-care --probes     Every command Atlas Care may run on this Mac, and why.
                          Read this if you want to check what it does.
  atlas-care --no-sample  Skip the 3s activity sample (health may be UNKNOWN)
  atlas-care --version    Print the version and exit
  atlas-care --help       This message

JSON OUTPUT

  Add --json to any command above to get the full result as JSON instead of
  text: atlas-care --diagnose-slow 30 --json

WHAT THE EXIT CODES MEAN

  0   the diagnosis completed
  1   partial — you cancelled, or some evidence was missing or unavailable
  2   the diagnosis failed unexpectedly

UNINSTALL

  npm uninstall -g atlas-care-core

Atlas Care only reads. It does not stop processes, delete files, or change
settings. Actions that would change anything would require your explicit
approval, and no such action is implemented in this version.`);
  process.exit(0);
}

if (args.has("--probes")) {
  console.log("Atlas Care runs only these commands. Every one is read-only.\n");
  for (const probe of listProbes()) {
    const marker = probe.parameterised ? "  (takes a process id)" : "";
    console.log(`  ${probe.id.padEnd(18)} ${probe.command}${marker}`);
    console.log(`  ${" ".repeat(18)} ${probe.why}\n`);
  }
  console.log("Nothing here can stop a process, delete a file, or change a setting.");
  console.log("The only value Atlas Care ever supplies is a process id, and it must");
  console.log("be a plain integer.\n");
  process.exit(0);
}

if (args.has("--plan")) {
  const snapshot = await captureSnapshot();
  const applicationMemory = await measureApplications();
  // Real findings from the real assessment. Nothing is invented here, and the
  // recommendation layer cites only ids that are actually present.
  snapshot.activity = classifyActivity(await samplePressure());
  const findings = deriveFindings(snapshot);

  const advice = buildRecommendations({ applicationMemory, findings, snapshot });
  // No capture is supplied by `--plan`; correlateCapture(null) reports that
  // nothing was watched rather than that the window was quiet.
  const correlation = correlateCapture(null);

  if (args.has("--json")) {
    console.log(JSON.stringify({ ...advice, correlation }, null, 2));
  } else {
    console.log(renderAdvice(advice, { correlation }));

    // ONE authoritative eligibility decision.
    //
    // CORRECTED after review. This previously found the ACT recommendations,
    // discarded their identities, and let buildPlan rediscover eligibility from
    // every measured application using its own 512 MB threshold -- so an
    // application the advice called DO_NOT_TOUCH or INVESTIGATE could receive a
    // quit proposal in the same command output.
    const eligibility = eligibilityFor(advice);
    if (eligibility.length > 0) {
      const plan = buildPlan(toPlanInput(applicationMemory), { findings, eligibility });
      console.log();
      console.log(renderPlan(plan));
    }
  }
  // Exit 0: producing advice is a successful read, whatever it contains.
  process.exit(0);
}

if (args.has("--apps")) {
  const result = await measureApplications();
  if (args.has("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderApplicationMemory(result));
  }
  // Exit 1 when ANY application total is a lower bound. A partial answer is a
  // usable answer, but it is not the answer that was asked for.
  const everyoneComplete = result.applications.length > 0
    && result.applications.every((a) => a.completeness === "complete");
  process.exit(everyoneComplete ? 0 : 1);
}

async function runDiagnosis(requestedDiagnosis) {
  const controller = new AbortController();
  // Ctrl-C stops watching and still reports what was measured. A cancelled
  // diagnosis is explicitly partial, never quietly complete.
  const onInterrupt = () => {
    process.stderr.write("\n  cancelling — reporting what was measured so far...\n");
    controller.abort();
  };
  process.once("SIGINT", onInterrupt);
  try {
    const diagnosis = await diagnoseSlow({
      durationSeconds: requestedDiagnosis,
      signal: controller.signal,
    });
    // USEFUL EVIDENCE FIRST, exit code second. A partial diagnosis still prints
    // everything it managed to observe before exiting non-zero.
    console.log(args.has("--json") ? JSON.stringify(diagnosis, null, 2) : renderDiagnosis(diagnosis));
    if (diagnosis.status === STATUS.FAILED && diagnosis.failureReason) {
      process.stderr.write(`\n  diagnosis failed: ${diagnosis.failureReason}\n`);
    }
    // success 0 · partial 1 · failed 2. A quiet window is an ANSWER, so a
    // complete capture that observed nothing still exits 0.
    return exitCodeFor(diagnosis.status);
  } catch (error) {
    // Anything that escaped the diagnosis contract. Sanitized, no stack, no
    // paths, no arguments.
    process.stderr.write(`\n  diagnosis failed: ${sanitizeFailure(error)}\n`);
    return exitCodeFor(STATUS.FAILED);
  } finally {
    process.removeListener("SIGINT", onInterrupt);
  }
}

const requestedDiagnosis = secondsFor("--diagnose-slow");
const requestedCapture = captureSeconds();
if (requestedDiagnosis !== null) {
  process.exitCode = await runDiagnosis(requestedDiagnosis);
} else if (requestedCapture !== null) {
  const controller = new AbortController();
  // Ctrl-C cancels the capture and still reports what was measured, rather than
  // discarding it. A cancelled capture is partial, never silently complete.
  const onInterrupt = () => {
    process.stderr.write("\n  cancelling — reporting what was measured so far...\n");
    controller.abort();
  };
  process.once("SIGINT", onInterrupt);

  const seconds = Math.min(
    CAPTURE_BOUNDS.maxDurationSeconds,
    Math.max(CAPTURE_BOUNDS.minDurationSeconds, requestedCapture),
  );
  if (!args.has("--json")) {
    process.stderr.write(
      `  Watching for ${seconds}s, sampling every ${CAPTURE_BOUNDS.intervalSeconds}s. Ctrl-C to stop early.\n\n`,
    );
  }

  const capture = await captureSlowMoment({ durationSeconds: seconds, signal: controller.signal });
  process.removeListener("SIGINT", onInterrupt);
  const report = buildCaptureReport(capture, summarizeCapture(capture));

  console.log(args.has("--json") ? JSON.stringify(report, null, 2) : renderCapture(report));
  process.exitCode = exitCodeFor(report.status);
} else {
  const snapshot = await captureSnapshot();

  // Measure memory ACTIVITY over a short window. State and history cannot tell
  // us whether this machine is under pressure now; only a rate of change can.
  // Skippable, because three seconds is a real cost for a --json consumer.
  if (!args.has("--no-sample")) {
    snapshot.activity = classifyActivity(await samplePressure());
  } else {
    snapshot.activity = { determined: false, reason: "sampling was skipped with --no-sample" };
  }

  const report = buildCareReport(snapshot);

  if (args.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderText(report));
  }

  // A partial or failed capture is not a crash, but it is not a clean run either.
  process.exitCode = exitCodeFor(report.status);
}
