// Pins the two contracts behind ROT-472. The universal revert tier needs a
// command that goes red when the audit hunk is reverted; the behavioural proof
// is the served-page mutation run in the PR, not this file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./ui-audit.mjs", import.meta.url), "utf8");
const start = source.indexOf("async function auditPage(args)");
const end = source.indexOf("async function auditWalletSeed(cdp)", start);
assert.ok(start > 0 && end > start, "auditPage is present");
const auditPage = source.slice(start, end);

test("the resting audit waits for fonts and one frame before measuring", () => {
  assert.match(auditPage, /document\.fonts\.ready/);
  assert.match(auditPage, /requestAnimationFrame\(\(\) => resolve\(\)\)/);
});

test("a table cell is clipped by text rects, not by hit-area scroll overflow", () => {
  assert.match(auditPage, /textOutside\(cell, cell\.getBoundingClientRect\(\)\)/);
  assert.doesNotMatch(auditPage, /cell\.scrollHeight > cell\.clientHeight \+ 1/);
});

/* The three key-page gates behind the Astro migration. The universal revert
 * tier needs these to go red when the audit hunks are reverted. */
test("the key-page fold budget fails above 700 at 1280 and 800 at 375", () => {
  assert.match(auditPage, /key-page-fold/);
  assert.match(auditPage, /viewportWidth >= 1024 \? 700 : viewportWidth <= 479 \? 800 : null/);
  assert.match(auditPage, /metrics\.keyPage\.tableStartY > foldLimit/);
});

test("a server-rendered key page is probed for zero first-paint provider requests", () => {
  assert.match(source, /PROVIDER_HOSTS/);
  assert.match(source, /firstPaintProviderRequests/);
  assert.match(source, /key-page-first-paint-requests/);
  assert.match(source, /document\.getElementById\('key-balance-check'\)/);
});

test("the format-scope probe is coordinator-only and keeps the coordinator report", () => {
  assert.match(source, /const astroShell = await evaluate/);
  assert.match(source, /if \(!astroShell\) \{/);
  assert.match(source, /if \(originalFirst\) \{\r?\n\s*setter\.call\(input, original\)/);
});


test("key summary rows stack at <=560px and stay two columns above it", () => {
  assert.match(auditPage, /"key-summary-stack"/);
  assert.match(
    auditPage,
    /\(route === "\/key" \|\| route\.startsWith\("\/key\/"\)\) && !document\.querySelector\("main\.key-page-v2"\)/,
  );
  assert.match(auditPage, /Math\.abs\(ddBox\.left - dtBox\.left\) <= 2 && ddBox\.top >= dtBox\.bottom - 2/);
  assert.match(auditPage, /ddBox\.left > dtBox\.left \+ 40 && ddBox\.top < dtBox\.bottom - 2 && dtBox\.top < ddBox\.bottom - 2/);
  assert.match(auditPage, /viewportWidth <= 560 \? !stacked : !beside/);
  assert.match(auditPage, /if \(!rows\.length && priv && priv\.value\.trim\(\)\) \{/);
});


const contrastStart = source.indexOf("async function auditContrast(cdp)");
const contrastEnd = source.indexOf("async function auditQuietIconHover(cdp)", contrastStart);
assert.ok(contrastStart > 0 && contrastEnd > contrastStart, "auditContrast is present");
const auditContrast = source.slice(contrastStart, contrastEnd);

test("legacy address links keep 4.5:1 and in-text links are underlined (ROT-478)", () => {
  assert.match(auditContrast, /'legacy-link-contrast'/);
  assert.match(auditContrast, /document\.querySelectorAll\('\.address-link'\)/);
  assert.match(auditContrast, /if \(ratio < 4\.5\)/);
  assert.match(auditContrast, /'link-in-text-block'/);
  assert.match(auditContrast, /parentText\.length <= node\.textContent\.trim\(\)\.length/);
  assert.match(auditContrast, /textDecorationLine\.includes\('underline'\)/);
  assert.match(auditContrast, /addressLinks: 0, inTextLinks: 0/);
});

/* ROT-501: a webfont that swapped in after first paint shifted the landing
 * page (CLS 0.177). The universal revert tier needs this to go red when the
 * detector hunk is reverted. */
test("the font-display detector requires a preload in every document", () => {
  const start = source.indexOf("function fontDisplayViolations()");
  assert.ok(start > 0, "fontDisplayViolations is present");
  const fn = source.slice(start, source.indexOf("function sleep(", start));
  assert.match(fn, /@font-face/);
  assert.match(fn, /\/fonts\/manrope-latin\.woff2/);
  assert.match(fn, /rel="preload"/);
  assert.match(fn, /SiteLayout\.astro/);
  assert.match(fn, /html_document/);
  assert.match(fn, /id: "font-swap-layout-shift"/);
  assert.match(source, /globalViolations\.push\(\.\.\.fontDisplayViolations\(\)\)/);
});

/* A card must not reserve space for content that is absent in every real
 * state. The landing puzzle summary renders one line when empty; a min-height
 * here is dead space (ROT-533). */
test("the puzzle summary is not given a reserved height", () => {
  const css = readFileSync(new URL("../apps/site/site.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.puzzle-summary\s*\{[^}]*min-height/);
});

/* The wallet picker carries `evm:<chainId>` and `tron:<slug>` discriminators.
 * The audit must resolve both encodings instead of parsing the value as a
 * number; the revert tier needs this file to go red when that hunk is undone. */
test("the wallet audit resolves the option discriminator, not a numeric value", () => {
  assert.match(source, /const optionFor = \(chainId\) => \{/);
  assert.match(source, /const prefixed = 'evm:' \+ chainId;/);
  assert.match(source, /network\.value = sepolia;/);
  assert.match(source, /const networkValue = \(chainId\) => \{/);
});

/* The pooled job board moved from the SEO puzzle hub to /run; the audit must
 * check the seeded job table there. The revert tier reverts ui-audit.mjs. */
test("the pooled job board is checked on the run page", () => {
  assert.match(source, /else if \(route === "\/run"\) \{/);
  assert.match(source, /--serve seeded a public job, but \/run rendered no \.puzzle-table/);
});

/* A balancing page re-renders rows after the hover-audit node query, which
 * invalidates the CDP node ids. The audit must re-query instead of failing the
 * run; the revert tier reverts ui-audit.mjs. */
test("a stale CDP node id is re-queried instead of failing the run", () => {
  assert.match(source, /Could not find node with given id/);
  assert.match(source, /const \{ nodeIds: freshIds \} = await cdp\.send\("DOM\.querySelectorAll"/);
});

/* ROT-593: /cabinet/wallet onboarding is two tabs, key first, with the forms
 * inside the panels and no dead-end hint. The universal revert tier reverts
 * scripts/ui-audit.mjs and data/detectors.json together, so these source pins
 * live in the test path and go red when that hunk is undone. */
test("the wallet audit drives the onboarding key and seed tabpanels", () => {
  assert.match(source, /wallet-onboard-key-panel/);
  assert.match(source, /document\.getElementById\('wallet-onboard-seed-panel'\)/);
  assert.match(source, /document\.getElementById\('wallet-onboard-key-panel'\)/);
});

test("the wallet audit pins the key-first tab order", () => {
  assert.match(source, /const tabs = Array\.from\(tablist\.querySelectorAll\('\[role="tab"\]'\)\)/);
  assert.match(source, /evidence\.tabIds\.join\(','\) !== 'wallet-onboard-key,wallet-onboard-seed'/);
});

test("the onboarding detector id exists in the audit and the registry", () => {
  const detectors = readFileSync(new URL("../data/detectors.json", import.meta.url), "utf8");
  assert.match(detectors, /"id": "wallet-onboarding-key-entry"/);
  assert.match(source, /id: "wallet-onboarding-key-entry"/);
});

test("the wallet audit no longer looks for the removed onboarding hint", () => {
  assert.doesNotMatch(source, /wallet-onboard-hint/);
});
