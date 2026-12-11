# Atlas Care Core

Atlas Care Core helps you understand what your Mac was doing while it felt slow. It collects local observations of CPU activity, memory pressure, swap activity, and available storage, then explains what it could and could not measure.

[★ Star us on GitHub](https://github.com/AI-Labz-AI/atlas-care-core)

If Atlas Care helps you, give us a star on GitHub. Your support helps us grow and improve the project.

## Install the CLI on a Mac

You need Node.js 20 or later and npm. Download the CLI tarball and checksum from this repository's Releases page. From the download folder, verify the tarball and install it:

```sh
shasum -a 256 -c --ignore-missing SHA256SUMS
npm install --global --ignore-scripts ./atlas-care-core-0.1.0.tgz
atlas-care --help
atlas-care --diagnose-slow 30
```

From a source archive or checkout, you can also run `node bin/atlas-care.js --help`. To remove a global install, run `npm uninstall --global atlas-care-core`.

This release contains the command-line diagnostic core. The downloadable Mac app will have a separate Finder installation path once its signed installer is qualified.

## Interpret a result

A quiet observation window can miss an intermittent slowdown. Unavailable readings are marked as such. Recommendations explain the evidence and leave decisions to you. Diagnostic commands use local macOS interfaces. They do not execute proposed repairs.

Review any report before sharing it. A report can contain device and application details.

## Contribute

See [Contributing](CONTRIBUTING.md) and the [Security policy](SECURITY.md). See [LICENSE](LICENSE) and [Third-party notices](THIRD_PARTY_NOTICES.md) for distribution terms.
