#!/usr/bin/env node
// Golden-case test runner for n.auth's detection pipeline — zero dependencies (see
// tests/lib/cdp.mjs), no npm install, no Playwright. Needs Node 22+ and an installed
// Chrome/Edge/Chromium (set CHROME_PATH if none of the default locations match).
//
// Usage:
//   node tests/run.mjs
//
// For every tests/cases/<name>.txt with a matching tests/cases/<name>.json, this:
//   1. Loads index.html headless and runs the plain JS heuristic detection on the text.
//   2. If the optional NER server (127.0.0.1:5001) and/or Presidio server (127.0.0.1:5002)
//      are reachable, re-runs the same text with that server toggled on too, so the test
//      shows what the server adds on top of the JS heuristic. A server that isn't running
//      is reported as "skipped", not as a failure — both servers are optional by design.
//
// A case file is a plain list of expected hits: [{ "text": "...", "category": "..." }, ...].
// Matching is intentionally loose (substring, case-insensitive) because multi-word spans
// (e.g. a full address) are often split across several candidates in the real app — this
// is a recall sanity-check for humans reading the output, not a strict oracle.

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Browser } from './lib/cdp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..');
const CASES_DIR = join(HERE, 'cases');
const INDEX_HTML = pathToFileURL(join(REPO_ROOT, 'index.html')).href;

// The app's own category spelling sometimes differs from the more generic label a
// fixture might use — map those here instead of forcing fixtures into app-internal spelling.
const CATEGORY_ALIASES = { EMAIL: 'E-MAIL' };

// Categories the app does not assign at all yet (no detector produces them). Listed
// explicitly so a miss on one of these is reported as a known gap, not a false failure.
// Keep in sync with tests/cases/README.md § "Kategorien anpassen" — categories a
// fixture expects that no detector in index.html assigns yet.
const UNSUPPORTED_CATEGORIES = new Set([
  'KENNZEICHEN', 'FIN', 'BIC', 'STEUER_ID', 'EVB', 'FUEHRERSCHEIN', 'AKTENZEICHEN',
]);

function discoverCases() {
  const files = readdirSync(CASES_DIR).filter((f) => f.endsWith('.txt'));
  return files.map((f) => {
    const name = basename(f, '.txt');
    const jsonPath = join(CASES_DIR, `${name}.json`);
    return {
      name,
      text: readFileSync(join(CASES_DIR, f), 'utf8'),
      expected: JSON.parse(readFileSync(jsonPath, 'utf8')),
    };
  });
}

async function serverReachable(url, timeoutMs = 1500) {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(t);
    return res.ok;
  } catch {
    return false;
  }
}

// Runs the app's real detection pipeline in a headless page and returns the resulting
// candidates — same functions and data the UI itself uses, nothing reimplemented here.
async function detect(browser, text, { useNer = false, usePresidio = false } = {}) {
  const page = await browser.newPage();
  try {
    await page.goto(INDEX_HTML);
    const result = await page.eval(async (text, useNer, usePresidio) => {
      document.getElementById('inputTextarea').value = text;
      if (useNer) { useNerServer = true; await checkNerServerHealth(); }
      if (usePresidio) { usePresidioServer = true; await checkPresidioServerHealth(); }
      await startAnalysis();
      if (useNer) await runNerDetection(text);
      if (usePresidio) await runPresidioDetection(text);
      return {
        candidates: candidates.map((c) => ({ text: c.text, category: c.category })),
        nerServerStatus, presidioServerStatus,
      };
    }, text, useNer, usePresidio);
    return result;
  } finally {
    await page.close();
  }
}

function normalizeCategory(cat) {
  return CATEGORY_ALIASES[cat] || cat;
}

// Loose, human-facing match: does any candidate's text overlap this expected span?
// Bidirectional substring (not exact-equals) because the app often detects a *part* of
// a multi-word expected span (e.g. the street but not "<street>, <plz> <city>" as one hit).
function findMatch(candidates, expectedText) {
  const needle = expectedText.trim().toLowerCase();
  return candidates.find((c) => {
    const hay = c.text.trim().toLowerCase();
    return hay === needle || hay.includes(needle) || needle.includes(hay);
  });
}

function evaluateCase(expected, candidates) {
  return expected.map((exp) => {
    const match = findMatch(candidates, exp.text);
    const expectedCat = normalizeCategory(exp.category);
    const unsupported = UNSUPPORTED_CATEGORIES.has(exp.category);
    if (!match) {
      return { ...exp, status: unsupported ? 'unsupported' : 'miss' };
    }
    const exact = match.text.trim().toLowerCase() === exp.text.trim().toLowerCase();
    const categoryOk = match.category === expectedCat;
    if (exact && categoryOk) return { ...exp, status: 'ok', match };
    if (!categoryOk) return { ...exp, status: 'category-mismatch', match };
    return { ...exp, status: 'partial', match };
  });
}

const STATUS_LABEL = {
  ok: 'OK   ',
  partial: 'TEIL ',
  'category-mismatch': 'KAT? ',
  miss: 'FEHLT',
  unsupported: 'N/A  ',
};

function printResults(label, results) {
  console.log(`  [${label}]`);
  for (const r of results) {
    const tag = STATUS_LABEL[r.status];
    let line = `    ${tag} ${r.category.padEnd(12)} "${r.text}"`;
    if (r.status === 'partial') line += `  -> nur teilweise erkannt: "${r.match.text}" (${r.match.category})`;
    if (r.status === 'category-mismatch') line += `  -> erkannt als ${r.match.category} statt ${normalizeCategory(r.category)} ("${r.match.text}")`;
    if (r.status === 'unsupported') line += `  -> Kategorie wird vom Tool aktuell nicht erkannt (bekannte Lücke)`;
    console.log(line);
  }
}

function countFailures(results) {
  // Only categories the app actually claims to support count toward pass/fail;
  // "unsupported" is a known, pre-existing gap, not something this run regressed.
  return results.filter((r) => r.status === 'miss').length;
}

async function main() {
  const cases = discoverCases();
  if (cases.length === 0) {
    console.log('Keine Testfälle in tests/cases/ gefunden.');
    return;
  }

  const nerUp = await serverReachable('http://127.0.0.1:5001/health');
  const presidioUp = await serverReachable('http://127.0.0.1:5002/presidio-health');
  console.log(`NER-Server (127.0.0.1:5001):       ${nerUp ? 'erreichbar' : 'nicht erreichbar — Server-Durchlauf wird übersprungen'}`);
  console.log(`Presidio-Server (127.0.0.1:5002):   ${presidioUp ? 'erreichbar' : 'nicht erreichbar — Server-Durchlauf wird übersprungen'}`);
  console.log('');

  const browser = await Browser.launch();
  let totalFailures = 0;
  try {
    for (const c of cases) {
      console.log(`=== ${c.name} ===`);

      const jsOnly = await detect(browser, c.text, {});
      const jsResults = evaluateCase(c.expected, jsOnly.candidates);
      printResults('Nur JS-Heuristik', jsResults);
      totalFailures += countFailures(jsResults);

      if (nerUp || presidioUp) {
        const withServers = await detect(browser, c.text, { useNer: nerUp, usePresidio: presidioUp });
        const serverResults = evaluateCase(c.expected, withServers.candidates);
        printResults('Mit Server (NER' + (nerUp ? '' : ' aus') + ' + Presidio' + (presidioUp ? '' : ' aus') + ')', serverResults);
      } else {
        console.log('  [Mit NER-/Presidio-Server]');
        console.log('    übersprungen — beide Server nicht erreichbar');
      }
      console.log('');
    }
  } finally {
    await browser.close();
  }

  if (totalFailures > 0) {
    console.log(`RESULT: ${totalFailures} erwartete Treffer (in unterstützten Kategorien) wurden NICHT erkannt.`);
    process.exit(1);
  }
  console.log('RESULT: alle erwarteten Treffer in unterstützten Kategorien wurden erkannt.');
}

main().catch((err) => {
  console.error('Testlauf fehlgeschlagen:', err);
  process.exit(1);
});
