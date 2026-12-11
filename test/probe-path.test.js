import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { listProbes } from "../src/collect/safe-exec.js";

const macOSExecutables = [
  "/bin/df", "/bin/ps", "/usr/bin/footprint", "/usr/bin/sw_vers",
  "/usr/bin/uname", "/usr/bin/vm_stat", "/usr/sbin/sysctl",
];

test("every diagnostic probe pins an approved macOS executable", () => {
  const files = new Set(listProbes().map(({ command }) => command.split(" ")[0]));
  assert.deepEqual([...files].sort(), macOSExecutables);
});

test("a benign PATH substitute cannot run when a real diagnostic probe is invoked",
  { skip: process.platform !== "darwin" }, () => {
    const fakePath = mkdtempSync(path.join(tmpdir(), "care-probe-path-"));
    try {
      const marker = path.join(fakePath, "probe-substitute-ran");
      for (const binary of macOSExecutables) {
        writeFileSync(path.join(fakePath, path.basename(binary)),
          "#!/bin/sh\nprintf '%s\\n' substitute > \"$CARE_TEST_MARKER\"\n",
          { mode: 0o700 });
      }
      const module = new URL("../src/collect/safe-exec.js", import.meta.url);
      const program = `import { runProbe } from ${JSON.stringify(module.href)};
        const result = await runProbe("arch");
        if (!result.ok) process.exitCode = 2;
        else process.stdout.write(result.stdout.trim());`;
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
        env: { PATH: fakePath, CARE_TEST_MARKER: marker },
        encoding: "utf8", timeout: 10_000,
      });
      assert.equal(run.status, 0, run.stderr || String(run.error ?? ""));
      assert.match(run.stdout, /^(arm64|x86_64)$/);
      assert.equal(existsSync(marker), false);
    } finally {
      rmSync(fakePath, { recursive: true, force: true });
    }
  });
