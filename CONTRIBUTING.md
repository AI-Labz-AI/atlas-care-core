# Contributing to Atlas Care

Before proposing a change, check open issues and describe the user problem, macOS version and Mac chip. Diagnostic changes should use synthetic fixtures and include the command or test that demonstrates the behavior. Run the subprocess safety check with `node --test test/probe-path.test.js` on a Mac. Include a runnable test or a synthetic input alongside your change.

Treat unavailable measurements explicitly and distinguish observations from diagnoses. Keep diagnostic probes read-only. All filesystem mutations in the desktop application require separate safeguards and review.

Keep pull requests focused. Include the expected behavior, test results and any user-visible changes. Use synthetic paths, names and identifiers in fixtures. Review screenshots and reports for personal data before attaching them.
