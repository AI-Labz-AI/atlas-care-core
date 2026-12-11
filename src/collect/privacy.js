// What Atlas Care is allowed to remember about a process.
//
// A macOS command line routinely contains a home directory, a client or project
// name, a branch, a ticket id, a file path, a port, sometimes a token in an
// argument. A health tool has no need for any of that, and a report that gets
// pasted into a chat or attached to a ticket carries whatever it retained.
//
// So the rule is narrow by default: Atlas Care keeps the IDENTITY of the
// executable and drops everything after it. Identity is what makes a finding
// actionable ("Google Chrome", "ollama", "node"); arguments are what make it
// leaky.

/**
 * Arguments are never retained. Only the executable path is considered.
 *
 * Splitting on whitespace is WRONG on macOS: application bundles routinely
 * contain spaces ("/Applications/Google Chrome.app/..."), and a naive split
 * turns that into "/Applications/Google". So a bundle path is recognised first
 * and taken whole, up to and including the executable inside it; only a
 * space-free path falls back to the split.
 */
export function executablePath(command) {
  if (typeof command !== "string") return "";
  const trimmed = command.trim();

  // Everything up to the end of the .app bundle's MacOS/<binary> segment.
  const bundle = trimmed.match(/^(.*?\.app\/Contents\/MacOS\/[^\s]*(?:\s[^\s/-][^\s/]*)*)/);
  if (bundle) return bundle[1];

  return trimmed.split(/\s+/)[0] ?? "";
}

/**
 * A short, human-recognisable identity: the .app bundle name where there is
 * one, otherwise the binary's basename. Never a directory, never an argument.
 */
export function processIdentity(command) {
  const executable = executablePath(command);
  if (!executable) return "unknown";

  const app = executable.match(/\/([^/]+)\.app\//);
  if (app) {
    // Chrome and Electron helpers are distinguished by a parenthesised role in
    // the command -- "(Renderer)", "(GPU)". That role is useful and carries no
    // user data, so it is the one thing kept from beyond the executable.
    const role = executable.match(/\((Renderer|GPU|Plugin|Utility)\)/);
    return role ? `${app[1]} (${role[1]})` : app[1];
  }

  const segments = executable.split("/").filter(Boolean);
  const base = segments[segments.length - 1] ?? "";
  if (!base || (segments[0] === "Users" && segments.length <= 2)) return "unknown";

  // Some tools install their binary under a bare version number
  // (".../claude/versions/2.1.228"). "2.1.228" is a true basename and a useless
  // identity, so walk up to the nearest segment that actually names something --
  // skipping structural directories on the way.
  if (/^v?\d+(?:\.\d+)*$/.test(base)) {
    const STRUCTURAL = /^(?:versions?|bin|sbin|libexec|MacOS|Contents|Helpers|Frameworks|Resources|resources|native-binary|current|latest|dist|build|out)$/i;
    for (let index = segments.length - 2; index >= 0; index -= 1) {
      const segment = segments[index];
      if (STRUCTURAL.test(segment) || /^v?\d+(?:\.\d+)*$/.test(segment)) continue;
      // Never climb into a home directory -- the segment under "Users" is the
      // account name, not
      // a program, and it is exactly the kind of thing this module exists to
      // keep out of reports.
      if (index >= 1 && segments[index - 1] === "Users") break;
      if (segment.startsWith(".")) continue;
      return segment;
    }
    return "unnamed binary";
  }

  return base;
}

/**
 * Where a binary lives, coarsely -- enough to tell a system daemon from a
 * Homebrew tool from something in a user directory, without revealing which
 * user directory.
 */
export function originOf(command) {
  const executable = executablePath(command);
  if (/^\/System\//.test(executable)) return "macOS system";
  if (/^\/usr\/(?:lib|s?bin|libexec)/.test(executable)) return "macOS system";
  if (/^\/Applications\//.test(executable)) return "application";
  if (/^\/opt\/homebrew\/|^\/usr\/local\//.test(executable)) return "developer tool";
  if (/^\/Users\//.test(executable)) return "user directory";
  if (/^\/private\/|^\/var\//.test(executable)) return "temporary location";
  return "other";
}

/**
 * The only process shape that may leave the collector.
 *
 * Note what is absent: `command`. Callers that need to classify must do so
 * before redaction, because after this point the argument string is gone.
 */
export function redactProcess(process, category) {
  return {
    pid: process.pid,
    name: processIdentity(process.command),
    origin: originOf(process.command),
    category,
    rssBytes: process.rssBytes ?? null,
    elapsedSeconds: process.elapsedSeconds ?? null,
  };
}

/** Patterns that must never appear in anything Atlas Care emits. */
export const SENSITIVE_PATTERNS = Object.freeze([
  /--?(?:token|password|passwd|secret|api[-_]?key|auth)[=\s]/i,
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{16,})\b/,
  /\/Users\/[^/\s]+\/(?:Documents|Desktop|Downloads|Library)\//,
]);

/** Belt-and-braces check used by tests and before rendering. */
export function containsSensitive(text) {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(String(text)));
}
