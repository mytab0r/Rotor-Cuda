import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "security-audit.mjs");

function run(
  reports,
  { ignore = { version: 1, advisories: [] }, scriptArgs = ["--dry-run"] } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "security-audit-"));
  try {
    for (const [name, value] of Object.entries(reports)) {
      writeFileSync(join(dir, name), JSON.stringify(value));
    }
    const env = { ...process.env };
    const ignoresPath = join(dir, "rustsec-ignore.json");
    writeFileSync(ignoresPath, JSON.stringify(ignore));
    env.RUSTSEC_IGNORE_FILE = ignoresPath;
    return spawnSync(process.execPath, [script, dir, ...scriptArgs], {
      encoding: "utf8",
      env,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function advisory(id, name) {
  return {
    advisory: {
      id,
      package: name,
      title: "Example advisory",
      url: "https://example.invalid/adv",
      severity: "high",
    },
    versions: { patched: ["1.0.1"] },
    package: { name, version: "1.0.0" },
  };
}

test("renders one report from cargo and npm reports", () => {
  const result = run({
    "cargo-audit.json": {
      vulnerabilities: {
        found: true,
        count: 1,
        list: [
          {
            advisory: {
              id: "RUSTSEC-2026-0001",
              package: "foo",
              title: "Example advisory",
              url: "https://example.invalid/adv",
              severity: "high",
            },
            versions: { patched: ["1.0.1"] },
            package: { name: "foo", version: "1.0.0" },
          },
        ],
      },
      warnings: { unmaintained: [], unsound: [], yanked: [] },
    },
    "npm-web.json": {
      vulnerabilities: {
        lodash: {
          name: "lodash",
          severity: "high",
          via: [{ title: "Prototype pollution", url: "https://example.invalid" }],
          fixAvailable: { name: "lodash", version: "4.17.21", isSemVerMajor: false },
        },
      },
      metadata: { vulnerabilities: { high: 1, critical: 0, moderate: 0, low: 0 } },
    },
    "npm-cloudflare.json": { note: "No package-lock.json: nothing to audit." },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /RUSTSEC-2026-0001/);
  assert.match(result.stdout, /lodash 4\.17\.21/);
  assert.match(result.stdout, /No package-lock\.json: nothing to audit\./);
  assert.match(result.stdout, /dry run: the tracking issue was not changed/);
});

test("reports a missing report instead of crashing", () => {
  const result = run({});

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No cargo-audit report was uploaded/);
  assert.match(result.stdout, /No npm audit report for web was uploaded/);
});

test("a reviewed ignore hides the advisory and is listed in the report", () => {
  const result = run(
    {
      "cargo-audit.json": {
        vulnerabilities: {
          found: true,
          count: 1,
          list: [advisory("RUSTSEC-2026-0620", "curve25519-dalek")],
        },
        warnings: { unmaintained: [], unsound: [], yanked: [] },
      },
    },
    {
      ignore: {
        version: 1,
        advisories: [
          {
            id: "RUSTSEC-2026-0620",
            package: "curve25519-dalek",
            reason: "AVX-512 only.",
            expires: "2999-12-31",
          },
        ],
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No known RustSec advisories\./);
  assert.match(result.stdout, /\*\*Reviewed ignores\.\*\*/);
  assert.match(result.stdout, /AVX-512 only\./);
});

test("an expired ignore fails the run", () => {
  const result = run(
    {},
    {
      ignore: {
        version: 1,
        advisories: [
          {
            id: "RUSTSEC-2026-0620",
            package: "curve25519-dalek",
            reason: "old.",
            expires: "2000-01-01",
          },
        ],
      },
    },
  );

  assert.equal(result.status, 1);
  assert.match(result.stdout, /EXPIRED 2000-01-01/);
  assert.match(result.stderr, /RUSTSEC-2026-0620/);
});

test("--ignores prints the reviewed advisory ids", () => {
  const result = run(
    {},
    {
      scriptArgs: ["--ignores"],
      ignore: {
        version: 1,
        advisories: [
          {
            id: "RUSTSEC-2026-0620",
            package: "curve25519-dalek",
            reason: "old.",
            expires: "2999-12-31",
          },
        ],
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "RUSTSEC-2026-0620");
});

test("an advisory in vulnerabilities.ignored still appears as a reviewed ignore", () => {
  const result = run(
    {
      "cargo-audit.json": {
        vulnerabilities: {
          found: false,
          count: 0,
          list: [],
          ignored: [advisory("RUSTSEC-2026-0620", "curve25519-dalek")],
        },
        warnings: { unmaintained: [], unsound: [], yanked: [] },
      },
    },
    {
      ignore: {
        version: 1,
        advisories: [
          {
            id: "RUSTSEC-2026-0620",
            package: "curve25519-dalek",
            reason: "AVX-512 only.",
            expires: "2999-12-31",
          },
        ],
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No known RustSec advisories\./);
  assert.match(result.stdout, /\| RUSTSEC-2026-0620 \| curve25519-dalek \|[^\n]*\| reviewed \|/);
});

test("an entry absent from a usable report is marked for removal", () => {
  const result = run(
    {
      "cargo-audit.json": {
        vulnerabilities: { found: false, count: 0, list: [], ignored: [] },
        warnings: { unmaintained: [], unsound: [], yanked: [] },
      },
    },
    {
      ignore: {
        version: 1,
        advisories: [
          {
            id: "RUSTSEC-2099-0001",
            package: "gone",
            reason: "upstream fixed it.",
            expires: "2999-12-31",
          },
        ],
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /not reported now — remove the entry/);
});

test("an entry without an expires date fails the run", () => {
  const result = run(
    {},
    {
      ignore: {
        version: 1,
        advisories: [
          { id: "RUSTSEC-2026-0620", package: "curve25519-dalek", reason: "no date." },
        ],
      },
    },
  );

  assert.equal(result.status, 1);
  assert.match(result.stdout, /no expires date — add one/);
  assert.match(result.stderr, /RUSTSEC-2026-0620/);
});

test("a malformed expires date fails the run", () => {
  const result = run(
    {},
    {
      ignore: {
        version: 1,
        advisories: [
          {
            id: "RUSTSEC-2026-0620",
            package: "curve25519-dalek",
            reason: "bad date.",
            expires: "31/12/2027",
          },
        ],
      },
    },
  );

  assert.equal(result.status, 1);
  assert.match(result.stdout, /no expires date — add one/);
  assert.match(result.stderr, /RUSTSEC-2026-0620/);
});

test("an entry without an id fails the run", () => {
  const result = run(
    {},
    {
      ignore: {
        version: 1,
        advisories: [{ package: "curve25519-dalek", reason: "no id." }],
      },
    },
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /non-empty id/);
});
