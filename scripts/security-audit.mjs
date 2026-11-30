#!/usr/bin/env node
// Build the weekly dependency-audit report and upsert it as ONE tracking
// issue. The workflow runs on a schedule, never on pull requests, so a finding
// is recorded here instead of failing a PR.
//
// Usage:
//   node scripts/security-audit.mjs [reports-dir] [--dry-run]
//   node scripts/security-audit.mjs --ignores
//
// Reports expected in reports-dir (all optional; a missing one is reported):
//   cargo-audit.json                     `cargo audit --json`
//   npm-web.json                         `npm audit --omit=dev --json` in web/
//   npm-cloudflare.json                  same in deploy/cloudflare/ (or a note)
//
// Environment:
//   GH_TOKEN / GITHUB_TOKEN   token with issues:write
//   GITHUB_REPOSITORY         owner/repo
//   GITHUB_RUN_URL            link to the workflow run
//   GITHUB_SHA                audited commit
//   DRY_RUN                   "true" prints the body and makes no API call
//   RUSTSEC_IGNORE_FILE       reviewer registry path (default: .github/rustsec-ignore.json)

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ISSUE_TITLE = "Security audit: weekly dependency report";
const ISSUE_MARKER = "<!-- security-audit-tracking -->";

function usage() {
  process.stdout.write(
    "usage: node scripts/security-audit.mjs [reports-dir] [--dry-run]\n" +
      "       node scripts/security-audit.mjs --ignores\n",
  );
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    usage();
    process.exit(0);
  }
  const ignores = argv.includes("--ignores");
  const dryRun = argv.includes("--dry-run") || process.env.DRY_RUN === "true";
  const dir = argv.find((arg) => !arg.startsWith("-")) || "reports";
  return { dir, dryRun, ignores };
}

const IGNORE_FILE =
  process.env.RUSTSEC_IGNORE_FILE ||
  fileURLToPath(new URL("../.github/rustsec-ignore.json", import.meta.url));

function fail(message) {
  process.stderr.write(`security-audit: ${IGNORE_FILE}: ${message}\n`);
  process.exit(1);
}

function loadIgnores() {
  if (!existsSync(IGNORE_FILE)) return [];
  let data;
  try {
    data = JSON.parse(readFileSync(IGNORE_FILE, "utf8"));
  } catch (error) {
    fail(error.message);
  }
  if (!Array.isArray(data?.advisories)) fail("advisories must be an array");
  for (const entry of data.advisories) {
    if (!entry || typeof entry.id !== "string" || entry.id.trim() === "") {
      fail("every advisory needs a non-empty id");
    }
  }
  const seen = new Set();
  return data.advisories.filter((entry) => {
    const id = entry?.id;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function hasExpires(entry) {
  if (typeof entry.expires !== "string") return false;
  const value = entry.expires.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
}

function isExpired(entry) {
  return hasExpires(entry) && entry.expires.trim() < today();
}

function isUsableReport(report) {
  return !report.missing && !report.invalid && !report.data?.error;
}

function readReport(dir, name) {
  const path = join(dir, name);
  if (!existsSync(path)) return { missing: true, path };
  try {
    return { data: JSON.parse(readFileSync(path, "utf8")), path };
  } catch (error) {
    return { invalid: error.message, path };
  }
}

function cell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function reportedAdvisories(report) {
  if (report.missing || report.invalid || report.data?.error) return [];
  const vulnerabilities = report.data?.vulnerabilities ?? {};
  const lists = [
    Array.isArray(vulnerabilities.list) ? vulnerabilities.list : [],
    Array.isArray(vulnerabilities.ignored) ? vulnerabilities.ignored : [],
  ];
  const seen = new Set();
  const advisories = [];
  for (const item of lists.flat()) {
    const id = item.advisory?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    advisories.push(item);
  }
  return advisories;
}

function cargoSection(report, ignores) {
  if (report.missing) {
    return ["_No cargo-audit report was uploaded (the job failed or was skipped)._"];
  }
  if (report.invalid) {
    return [`_cargo-audit report is not valid JSON: ${cell(report.invalid)}_`];
  }
  if (report.data?.error) {
    return [`_cargo-audit failed: ${cell(report.data.error)}_`];
  }

  const ignoredIds = new Set(ignores.map((entry) => entry.id));
  const active = reportedAdvisories(report).filter(
    (item) => !ignoredIds.has(item.advisory?.id),
  );
  const warnings = report.data?.warnings ?? {};
  const unmaintained = Array.isArray(warnings.unmaintained) ? warnings.unmaintained.length : 0;
  const unsound = Array.isArray(warnings.unsound) ? warnings.unsound.length : 0;
  const yanked = Array.isArray(warnings.yanked) ? warnings.yanked.length : 0;

  const lines = [];
  if (active.length === 0) {
    lines.push("No known RustSec advisories.");
  } else {
    lines.push(`**${active.length} advisory(ies).**`, "");
    lines.push(
      "| Advisory | Package | Severity | Title | Patched | Link |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const item of active) {
      const advisory = item.advisory ?? {};
      const pkg = item.package ?? {};
      const patched = Array.isArray(item.versions?.patched) && item.versions.patched.length > 0
        ? item.versions.patched.join(", ")
        : "none";
      lines.push(
        `| ${cell(advisory.id ?? "?")} | ${cell(pkg.name ?? "?")} ${cell(pkg.version ?? "")} | ` +
          `${cell(advisory.severity ?? "unknown")} | ${cell(advisory.title ?? "")} | ` +
          `${cell(patched)} | ${cell(advisory.url ?? "")} |`,
      );
    }
  }
  const warningBits = [];
  if (unmaintained) warningBits.push(`${unmaintained} unmaintained`);
  if (unsound) warningBits.push(`${unsound} unsound`);
  if (yanked) warningBits.push(`${yanked} yanked`);
  if (warningBits.length > 0) {
    lines.push("", `Warnings (not failure): ${warningBits.join(", ")}.`);
  }
  return lines;
}

function ignoreStatus(entry, reportedIds, reportUsable) {
  if (isExpired(entry)) return `EXPIRED ${entry.expires} — fix or extend`;
  if (!hasExpires(entry)) return "no expires date — add one";
  if (reportUsable && !reportedIds.has(entry.id)) {
    return "not reported now — remove the entry";
  }
  return "reviewed";
}

function ignoresSection(ignores, reportedIds, reportUsable) {
  if (ignores.length === 0) return [];
  const lines = [
    "",
    "**Reviewed ignores.**",
    "",
    "| Advisory | Package | Reason | Expires | Status |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const entry of ignores) {
    lines.push(
      `| ${cell(entry.id)} | ${cell(entry.package)} | ${cell(entry.reason)} | ` +
        `${cell(entry.expires)} | ${cell(ignoreStatus(entry, reportedIds, reportUsable))} |`,
    );
  }
  return lines;
}

function npmSection(report, label) {
  if (report.missing) {
    return [`_No npm audit report for ${label} was uploaded (the job failed or was skipped)._`];
  }
  if (report.invalid) {
    return [`_npm audit report for ${label} is not valid JSON: ${cell(report.invalid)}_`];
  }
  if (report.data?.note) {
    return [cell(report.data.note)];
  }
  if (report.data?.error) {
    return [`_npm audit failed for ${label}: ${cell(report.data.error)}_`];
  }

  const vulnerabilities = report.data?.vulnerabilities ?? {};
  const high = Object.entries(vulnerabilities)
    .filter(([, entry]) => entry.severity === "high" || entry.severity === "critical")
    .sort((a, b) => a[0].localeCompare(b[0]));
  const counts = report.data?.metadata?.vulnerabilities ?? {};

  const lines = [];
  const summary = ["critical", "high", "moderate", "low"]
    .map((level) => `${counts[level] ?? 0} ${level}`)
    .join(", ");
  lines.push(`Counts: ${summary}.`);
  if (high.length === 0) {
    lines.push("No high or critical npm advisories in production dependencies.");
    return lines;
  }
  lines.push("", "| Package | Severity | Via | Fix |", "| --- | --- | --- | --- |");
  for (const [name, entry] of high) {
    const via = (entry.via ?? [])
      .map((item) => (typeof item === "string" ? item : item.title || item.url || ""))
      .filter(Boolean)
      .join("; ");
    const fix = typeof entry.fixAvailable === "object" && entry.fixAvailable
      ? `${entry.fixAvailable.name ?? ""} ${entry.fixAvailable.version ?? ""}`.trim()
      : entry.fixAvailable
        ? "available"
        : "none";
    lines.push(
      `| ${cell(name)} | ${cell(entry.severity)} | ${cell(via)} | ${cell(fix || "none")} |`,
    );
  }
  return lines;
}

function buildBody(reports, ignores) {
  const run = process.env.GITHUB_RUN_URL || "(local run)";
  const repo = process.env.GITHUB_REPOSITORY || "(unknown repository)";
  const sha = process.env.GITHUB_SHA || "(unknown commit)";
  const generated = new Date().toISOString();
  const cargoUsable = isUsableReport(reports.cargo);
  const reportedIds = new Set(
    (cargoUsable ? reportedAdvisories(reports.cargo) : []).map(
      (item) => item.advisory.id,
    ),
  );

  return [
    ISSUE_MARKER,
    "# Weekly dependency audit",
    "",
    "This issue is created and updated in place by `.github/workflows/audit.yml`.",
    "The workflow runs on a weekly schedule and never on a pull request, so a",
    "finding is recorded here instead of failing a PR.",
    "",
    `- Repository: \`${repo}\``,
    `- Commit: \`${sha}\``,
    `- Generated: ${generated}`,
    `- Run: ${run}`,
    "",
    "## Rust — `cargo audit`",
    "",
    ...cargoSection(reports.cargo, ignores),
    ...ignoresSection(ignores, reportedIds, cargoUsable),
    "",
    "## npm — `web/` (`npm audit --omit=dev --audit-level=high`)",
    "",
    ...npmSection(reports.web, "web"),
    "",
    "## npm — `deploy/cloudflare/`",
    "",
    ...npmSection(reports.cloudflare, "deploy/cloudflare"),
    "",
    "## Triage",
    "",
    "- A RustSec advisory: update the crate, or record a reviewed `ignore` in",
    "  `.github/rustsec-ignore.json` with a reason and an expiry.",
    "- An npm advisory: bump the dependency; `web/` has a lockfile and the",
    "  Astro build is the gate.",
    "- Keep this issue open. The next scheduled run rewrites the body; closing",
    "  it only creates a duplicate on the next run.",
    "",
  ].join("\n");
}

async function github(path, init = {}) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GH_TOKEN or GITHUB_TOKEN is required");
  const base = process.env.GITHUB_API_URL || "https://api.github.com";
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "rotor-security-audit",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

async function upsertIssue(body, dryRun) {
  if (dryRun) {
    process.stdout.write(body);
    process.stdout.write("\n(dry run: the tracking issue was not changed)\n");
    return;
  }

  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");

  // Search by title instead of listing open issues: the tracking issue is
  // long-lived, and a list page can stop containing it once the repository
  // has more than 100 open issues.
  const query = encodeURIComponent(
    `repo:${repo} is:issue is:open in:title "${ISSUE_TITLE}"`,
  );
  const found = await github(`/search/issues?q=${query}&per_page=10`);
  const existing = (found?.items ?? []).find(
    (issue) => issue.title === ISSUE_TITLE && !issue.pull_request,
  );
  if (existing) {
    await github(`/repos/${repo}/issues/${existing.number}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body }),
    });
    process.stdout.write(`updated issue #${existing.number}\n`);
    return;
  }

  const created = await github(`/repos/${repo}/issues`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: ISSUE_TITLE, body }),
  });
  process.stdout.write(`created issue #${created.number}\n`);
}

const { dir, dryRun, ignores: ignoresMode } = parseArgs(process.argv.slice(2));
const ignores = loadIgnores();

if (ignoresMode) {
  process.stdout.write(`${ignores.map((entry) => entry.id).join(" ")}\n`);
  process.exit(0);
}

const needsAction = ignores.filter((entry) => isExpired(entry) || !hasExpires(entry));
const reports = {
  cargo: readReport(dir, "cargo-audit.json"),
  web: readReport(dir, "npm-web.json"),
  cloudflare: readReport(dir, "npm-cloudflare.json"),
};
const body = buildBody(reports, ignores);

upsertIssue(body, dryRun)
  .then(() => {
    if (needsAction.length > 0) {
      process.stderr.write(
        `security-audit: ignore(s) need action (expired or no expires date): ` +
          `${needsAction.map((entry) => entry.id).join(", ")}\n`,
      );
      process.exit(1);
    }
  })
  .catch((error) => {
    process.stderr.write(`security-audit: ${error.message}\n`);
    process.exit(1);
  });
