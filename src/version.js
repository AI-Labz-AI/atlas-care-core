// The one canonical version source.
//
// Read from package.json at runtime rather than duplicated into a constant, so
// `atlas-care --version` and the packed package version cannot disagree. A
// hand-maintained copy is a second source of truth that drifts silently the
// first time someone bumps one and not the other.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** The installed package's version. Throws if package.json is unreadable. */
export function atlasCareVersion() {
  return require("../package.json").version;
}
