# Atlas Care Core

Atlas Care Core helps you understand what your Mac was doing while it felt slow. It collects local observations of CPU activity, memory pressure, swap activity, and available storage, then explains what it could and could not measure.

## Install the CLI on a Mac

### With Homebrew

If you already have Homebrew, run:

```sh
brew install ai-labz-ai/tap/atlas-care
```

Homebrew installs the required Node.js runtime automatically. To uninstall Atlas Care Core, run `brew uninstall ai-labz-ai/tap/atlas-care`.

### Without Homebrew

You need Node.js 20 or later and npm. Download the [v0.1.1 CLI tarball](https://github.com/AI-Labz-AI/atlas-care-core/releases/download/v0.1.1/atlas-care-core-0.1.1.tgz) and [SHA256SUMS](https://github.com/AI-Labz-AI/atlas-care-core/releases/download/v0.1.1/SHA256SUMS) into the same folder. Open Terminal in that folder, then verify and install the CLI:

```sh
test -f ./atlas-care-core-0.1.1.tgz &&
  shasum -a 256 -c --ignore-missing SHA256SUMS &&
  npm install --global --ignore-scripts ./atlas-care-core-0.1.1.tgz &&
  atlas-care --version
```

The checksum step should print `atlas-care-core-0.1.1.tgz: OK`. The source archive is optional. To remove the npm installation, run `npm uninstall --global atlas-care-core`.

### First scan

Once installed, run a 30-second observation:

```sh
atlas-care --diagnose-slow 30
```

From a source archive or checkout, you can also run `node bin/atlas-care.js --help`.

This release is a CLI that runs in Terminal. The signed desktop installer is in qualification and is currently unavailable for download.

## Interpret a result

A quiet observation window can miss an intermittent slowdown. Unavailable readings are marked as such. Recommendations explain the evidence and leave decisions to you. Diagnostic commands use local macOS interfaces. They do not execute proposed repairs.

Review any report before sharing it. A report can contain device and application details.

## Contribute

See [Contributing](CONTRIBUTING.md) and the [Security policy](SECURITY.md). See [LICENSE](LICENSE) and [Third-party notices](THIRD_PARTY_NOTICES.md) for distribution terms.

[★ Star us on GitHub](https://github.com/AI-Labz-AI/atlas-care-core)

If Atlas Care helps you, give us a star on GitHub. Your support helps us grow and improve the project.
