# Contributing to Atlas Care

Before proposing a change, check open issues and describe the user problem, macOS version and Mac chip. Diagnostic changes should use synthetic fixtures and include the command or test that demonstrates the behavior. Run the subprocess safety check with `node --test test/probe-path.test.js` on a Mac. Include a runnable test or a synthetic input alongside your change.

Treat unavailable measurements explicitly and distinguish observations from diagnoses. Keep diagnostic probes read-only. All filesystem mutations in the desktop application require separate safeguards and review.

Keep pull requests focused. Include the expected behavior, test results and any user-visible changes. Use synthetic paths, names and identifiers in fixtures. Review screenshots and reports for personal data before attaching them.

## Contribution licensing

By submitting code or documentation for inclusion, you offer the contribution under this project's MIT license and confirm that you have the right to do so. Identify any third-party material and its license in your pull request. Exclude material you do not have permission to share.

## Issues and security

Use the bug or diagnostic feedback template for ordinary issues. Share the Care version, macOS version, and Mac chip, with synthetic or redacted examples. Send suspected vulnerabilities through the [private security reporting process](SECURITY.md).

## What CI covers

The CLI checks run on Linux with Node 20 and 22 and on macOS with Node 22. Linux checks the registered executable allowlist. The macOS job also runs the real PATH-shadow regression. Native desktop packaging and distribution have separate acceptance gates.
