// Static contract for the onboarding entry points: /cabinet/wallet must expose
// two real tabs (private key / WIF first, seed phrase second) whose panels hold
// the forms on the spot, plus the compact inline vault block used while the
// vault is missing or locked. The runtime tab click-through and both key
// submissions are exercised by scripts/ui-audit.mjs in a real browser.
//
// Usage: node apps/site/wallet-onboarding-test.mjs

import fs from "node:fs";

const html = fs.readFileSync(new URL("./wallet.html", import.meta.url), "utf8");
const script = fs.readFileSync(new URL("./wallet.js", import.meta.url), "utf8");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function between(start, end) {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  return from >= 0 && to > from ? html.slice(from, to) : "";
}

const onboarding = between('id="wallet-onboarding"', 'id="wallet-panel"');
assert(onboarding, "the onboarding section exists before the vault panel");
assert(!/id="wallet-onboard-hint"/.test(onboarding), "the old onboarding hint is gone");
assert(!/Create or unlock the vault first/i.test(onboarding), "the dead-end vault hint is gone");
assert(/role="tablist"/.test(onboarding), "the onboarding entries are a tablist");

const keyTab = /<button[^>]*class="chip"[^>]*role="tab"[^>]*id="wallet-onboard-key"[^>]*>([^<]*)<\/button>/.exec(onboarding);
const seedTab = /<button[^>]*class="chip"[^>]*role="tab"[^>]*id="wallet-onboard-seed"[^>]*>([^<]*)<\/button>/.exec(onboarding);
assert(keyTab, "the key tab is a shared .chip with role=tab");
assert(seedTab, "the seed tab is a shared .chip with role=tab");
assert(/private key\s*\/\s*WIF/i.test(keyTab[1]), `key tab copy: ${keyTab[1]}`);
assert(/seed phrase/i.test(seedTab[1]), `seed tab copy: ${seedTab[1]}`);
assert(
  onboarding.indexOf('id="wallet-onboard-key"') < onboarding.indexOf('id="wallet-onboard-seed"'),
  "the key tab comes first and the seed tab second",
);
assert(/id="wallet-onboard-key"[^>]*aria-selected="true"/.test(onboarding), "the key tab is selected by default");
assert(/id="wallet-onboard-seed"[^>]*aria-selected="false"/.test(onboarding), "the seed tab starts unselected");
assert(/aria-controls="wallet-onboard-key-panel"/.test(onboarding), "the key tab controls the key panel");
assert(/aria-controls="wallet-onboard-seed-panel"/.test(onboarding), "the seed tab controls the seed panel");
assert(
  /never sent to the server, logged or put in the URL/i.test(onboarding),
  "the safety copy is shared",
);

const keyPanel = between('id="wallet-onboard-key-panel"', 'id="wallet-onboard-seed-panel"');
const seedPanel = between('id="wallet-onboard-seed-panel"', 'Why a seed phrase and a key are both accepted');
assert(keyPanel && seedPanel, "both tabpanels exist");
assert((onboarding.match(/role="tabpanel"/g) || []).length >= 2, "both panels carry role=tabpanel");

assert(/id="wallet-import-form"/.test(keyPanel), "the key panel holds the import form");
assert(/id="wallet-secret"/.test(keyPanel), "the key panel holds the WIF/hex field");
assert(/id="wallet-chain"/.test(keyPanel), "the key panel holds the chain select");
assert(/id="wallet-label"/.test(keyPanel), "the key panel holds the label field");
assert(/id="wallet-add"/.test(keyPanel), "the key panel holds the Add button");
assert(/WIF or 64-character hex/.test(keyPanel), "the import form names both WIF and 64-character hex");
assert(/derived locally before storage/i.test(between('id="wallet-import-help"', "</p>")), "the import help says the address is derived locally");

assert(/id="wallet-seed-phrase"/.test(seedPanel), "the seed panel holds the phrase field");
assert(/id="wallet-seed-add"/.test(seedPanel), "the seed panel holds the Add derived key button");
assert(/data-seed-words="12"/.test(seedPanel) && /data-seed-words="24"/.test(seedPanel), "the seed panel holds the word-count choice");
assert(/id="wallet-seed-strength"/.test(seedPanel), "the seed panel holds the strength status");
assert(/id="wallet-seed-chain"/.test(seedPanel), "the seed panel holds its own chain select");
assert(/id="wallet-seed-label"/.test(seedPanel), "the seed panel holds its own label field");

for (const [panel, name] of [[keyPanel, "key"], [seedPanel, "seed"]]) {
  assert(new RegExp(`id="wallet-${name}-create-form"`).test(panel), `${name} panel has the inline create block`);
  assert(new RegExp(`id="wallet-${name}-create-pass"`).test(panel), `${name} inline create asks for a passphrase`);
  assert(new RegExp(`id="wallet-${name}-create-pass2"`).test(panel), `${name} inline create repeats the passphrase`);
  assert(new RegExp(`id="wallet-${name}-unlock-form"`).test(panel), `${name} panel has the inline unlock block`);
  assert(new RegExp(`id="wallet-${name}-unlock-pass"`).test(panel), `${name} inline unlock asks for a passphrase`);
  assert(new RegExp(`id="wallet-${name}-create-submit"`).test(panel), `${name} inline create button exists`);
}
assert(/Create vault and store this key/.test(onboarding), "the inline create copy is present");
assert(/Unlock and store this key/.test(onboarding), "the inline unlock copy is present");

assert(!/id="wallet-secret"[^>]*\bvalue=/.test(html), "the key field has no default value");
assert(!/\b[0-9a-f]{64}\b/i.test(onboarding), "no 64-character key is in the markup");
assert(!/\b(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KL][1-9A-HJ-NP-Za-km-z]{51})\b/.test(onboarding), "no WIF is in the markup");

assert(/onboardChoice: 'key'/.test(script), "state starts on the key tab");
assert(/function applyOnboardChoice\(/.test(script), "wallet.js applies the onboarding choice");
assert(/setAttribute\('aria-selected'/.test(script), "tabs expose aria-selected");
assert(/function moveOnboardTab\(/.test(script), "tabs support keyboard navigation");
assert(/onboardKeyPanel\.hidden = active !== 'key'/.test(script), "the key panel is toggled by the choice");
assert(/onboardSeedPanel\.hidden = active !== 'seed'/.test(script), "the seed panel is toggled by the choice");
assert(/function renderOnboardVault\(/.test(script), "the inline vault block is synced with the vault state");
assert(/async function createVault\(/.test(script), "vault creation is one shared function");
assert(/async function unlockVault\(/.test(script), "vault unlock is one shared function");
assert(/async function importKey\(/.test(script), "key import is one shared function");
assert(/async function addSeedKey\(/.test(script), "seed derivation is one shared function");
assert(/createVault\(pass, again, 'wallet-create-error'\)/.test(script), "the full create form calls createVault");
assert(/unlockVault\(pass, 'wallet-unlock-error'\)/.test(script), "the full unlock form calls unlockVault");
assert(/await importFromKeyPanel\(\)/.test(script), "the full import form calls the shared import path");
assert(/runOnboardVaultAction\(spec\[0\], spec\[1\]\)/.test(script), "inline blocks create or unlock then act");
assert(/if \(submit && submit\.disabled\) return;/.test(script), "the inline submit is guarded against a double tap");
assert(/submit\.disabled = true/.test(script), "the inline submit is disabled during the operation");
assert(/\} finally \{\r?\n\s+if \(submit\) submit\.disabled = false;/.test(script), "the inline submit is restored after the operation");
assert(/await importFromKeyPanel\(\);/.test(script), "inline key create/unlock stores the key without a second click");
assert(/await addSeedKey\(seedChain/.test(script), "inline seed create/unlock derives the seed key without a second click");
assert(/applyOnboardChoice\(state\.onboardChoice\)/.test(script), "the choice is re-applied after unlock");

console.log("wallet-onboarding-test: ok");
