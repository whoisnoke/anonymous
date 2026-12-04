# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**n.auth** (internal/legacy name in code & storage keys: `redact-o-mat` / `redactomat`) — a client-side
PII/GDPR redaction tool. A user pastes or uploads a document, the app finds personal data (names,
addresses, emails, phone numbers, IBANs, dates, …) and lets the user black it out or replace it with
a placeholder like `[PERSON 1]`, then export a redacted PDF/TXT plus an optional JSON mapping log.

The core promise is **100% client-side processing** — the whole redaction pipeline (tokenizing,
pattern detection, placeholder assignment, undo, PDF generation) runs in the browser with zero
network calls, by design. Two optional local Python servers can be toggled on to *add* smarter
detection (spaCy NER, Microsoft Presidio) but are never required and the app works fully offline
without them.

There is no build system, no package.json, no bundler — this is intentionally a single static
`index.html` (HTML + inline `<style>` + inline `<script>`, ~4200 lines) plus a `vendor/` folder of
locally-hosted third-party libraries. Everything else (two Flask microservices, nginx, Docker) exists
only to optionally serve that one file and proxy two optional detection endpoints.

## Commands

There is no build/lint/test tooling in this repo. Common workflows:

```bash
# Open the app directly — no server required, works from the filesystem.
open index.html

# Or run the full stack (nginx + both optional Python detectors) via Docker:
docker compose up --build
# -> http://localhost:8080
# Rebuild (--build) is required after ANY change to index.html, vendor/, dictionary.json,
# nginx.conf or the two *_server.py files — Dockerfile COPYs them into the image at build
# time, there is no volume mount, so a running container will NOT see edits until rebuilt.

# Run the optional detection servers directly (without Docker), for local dev:
pip install flask flask-cors spacy phonenumbers presidio-analyzer
python -m spacy download de_core_news_sm
python ner_server.py        # -> http://127.0.0.1:5001  (POST /detect-names, GET /health)
python presidio_server.py   # -> http://127.0.0.1:5002  (POST /analyze, GET /presidio-health)
```

When developing on `index.html` directly (not through Docker/nginx), `fetch()` calls to the two
servers fall back from relative paths (`/health`, `/detect-names`, …) to the fixed
`http://127.0.0.1:5001` / `:5002` addresses — see `fetchFromFirstReachable()` in `index.html`. Opening
`index.html` via `file://` also disables `fetch()` of `dictionary.json` in some browsers (CORS); the
app degrades gracefully (shows a toast, dictionary stays empty) rather than failing.

No automated tests exist. Verify changes by opening `index.html` in a browser (or via Docker) and
exercising the flow manually: paste/upload text → "Analyse starten" → toggle candidates → export.

## Architecture

### Single-file frontend, no framework

All UI, state and logic live in `index.html`:
- One `<style>` block using CSS custom properties for theming (see Theming below).
- One `<script>` block, organized into clearly commented `// ===...===` sections (search for those
  banners to navigate — state, analysis, candidate detection, custom terms, undo, text/PDF export,
  UI mode switches, etc). There are ~140 top-level functions; there is no module system, everything
  is global script scope.
- `vendor/` holds locally-hosted dependencies, loaded as plain `<script>`/`<link>` tags, no package
  manager: `lucide.min.js` (icons, rendered via `data-lucide="..."` attributes + `lucide.createIcons()`
  after any DOM change that adds icons), `pdf-lib.min.js` (client-side PDF generation), `mammoth.
  browser.min.js` (`.docx` → text for file upload), `fonts/*.woff2` + `fonts.css` (self-hosted fonts
  so no request ever goes to Google Fonts etc — this is deliberate, matches the privacy stance), and
  `icons/icon-light.png` / `icon-dark.png` (brand mark + favicon, swapped per theme, see below).
- A strict `Content-Security-Policy` meta tag enforces the "nothing leaves the browser" promise:
  `connect-src` is limited to `'self'` and the two fixed local detector ports. When adding any new
  outbound request, the CSP must be extended there or it will be silently blocked.

### The redaction pipeline (core data model)

1. **`tokenize(text)`** splits the input into `tokens` — a flat array of `{ id, text, type: 'word'|
   'whitespace'|'newline', redacted, suggested, start, end }`. `start`/`end` are character offsets
   into the original text, needed to align hits reported by Presidio (which returns character spans,
   not token indices). `tokenById`/`spanById` Maps give O(1) lookup from id to token object / rendered
   DOM span (see `rebuildTokenIndex()`), so redacting one word doesn't require re-rendering the whole
   document.
2. **Detection** runs in layers, each adding to the same `candidates` array (one entry per unique
   matched text+type, with a `tokenIds` list of every occurrence):
   - `suggestPatterns()` / `detectCandidates()` — fast synchronous JS regex/heuristic detectors
     (dates, emails, phone, IBAN, names via `dictionary.json` + capitalization heuristics, addresses).
     These always run, instantly, with no server.
   - `runNerDetection()` / `runPresidioDetection()` — fire-and-forget, run *after* the heuristic pass
     so the UI is responsive immediately; only call out to `127.0.0.1:5001`/`:5002` if the user has
     toggled "Erweiterte Erkennung" on, and merge results into the same `candidates` list
     (`mergeNerNamesIntoCandidates()`, `mergePresidioEntitiesIntoCandidates()`).
   - Each candidate gets a coarse **category** (`CANDIDATE_CATEGORY_MAP`: `name`→`PERSON`, `iban`→
     `IBAN`, …), editable per-candidate via a `<select>`. A separate `CATEGORY_TO_GROUP` map buckets
     those fine-grained categories into 5 display groups (PERSON/BEHÖRDE/ORT/KONTAKT/ID-IBAN) purely
     for the candidate-list UI — it does not affect the category stored on the candidate or the
     exported placeholder.
   - Technically-unambiguous types (email, phone, IBAN, date) are auto-redacted after analysis
     (`autoRedactSafeCandidates()`); names/locations/organizations/addresses are only marked
     `suggested` (amber) and require a user click to actually redact.
3. **Placeholder numbering** (`getAutoLabel`/`peekAutoLabel` + `categoryAssignments` Map) assigns
   `[PERSON 1]`, `[PERSON 2]`, `[ADRESSE 1]`, … *consistently per document*: same category+text always
   gets the same label, counters reset on every new analysis (`resetCategoryNumbering()`).
   `peekAutoLabel` is the read-only variant (no side effects, doesn't consume a number) used for
   preview text and for the mapping-JSON export — never call `getAutoLabel` from read-only/export code
   paths or it will desync the numbering.
4. **Export** always goes through `runExportWithAudit()` first, which re-scans the would-be output
   text for anything that still looks like PII (`auditProcessedTextForMissedPII()`) and blocks the
   export behind a confirmation modal if so. All three export paths (copy, `.txt`, PDF) and the JSON
   mapping export share this gate. The JSON mapping export (`buildMappingRecords()`) reconstructs
   "placeholder ↔ original text" purely from `candidates` + `customTerms` (never from live token
   state), using `peekAutoLabel` so it never mutates numbering.
5. **Undo** (`saveHistory()`/`undo()`) snapshots the full `tokens` array + `tokenPlaceholder` Map
   before every mutating action; it is a simple stack, capped at 50 entries.

Custom terms (`customTerms`, user-added words to always redact) and the auto-detected `candidates`
are two separate lists with the same shape-ish (`text`, `category`, `replacement`) but are *not*
unified into one data structure — code that needs "everything currently redacted" (e.g.
`buildMappingRecords()`) iterates both separately.

### Theming

Two themes (light/dark), chosen explicitly via the toggle or falling back to OS preference. The
pattern, repeated for every themed concern (colors, the header brand icon, the favicon), is:
- A default rule for light.
- An override block keyed on `:root[data-theme="dark"]` for an explicit user choice.
- An `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ... } }` block for "no
  explicit choice, follow the OS".
- `getEffectiveTheme()` in JS is the single source of truth for "what theme is active right now" —
  use it rather than re-deriving the logic; `updateThemeIcon()`/`toggleTheme()`/`updateFavicon()` all
  key off it.
- `--navy`/`--navy-light` are deliberately **fixed** brand colors that do NOT change between themes
  (header background, primary button, toast, active view-toggle) — only semantic tokens (`--text`,
  `--surface`, `--border`, status colors) are redefined per theme. When adding new themed UI, decide
  explicitly whether it's "brand chrome" (stays navy) or "content surface" (follows the theme).
- The early inline `<script>` in `<head>` applies the saved theme to `<html>` *before* first paint
  (reads `localStorage['redactomat_theme']`) to avoid a flash of the wrong theme.

### Docker / serving

`Dockerfile` builds one image containing nginx (serving the static files) and both Python detector
services, started together via the `CMD` line (`ner_server.py & presidio_server.py & nginx`).
`nginx.conf` serves `index.html` at `/` and proxies `/detect-names`, `/health` → port 5001 and
`/analyze`, `/presidio-health` → port 5002, so the whole app is reachable through the single exposed
port 8080 (5001/5002 are exposed too but only needed if calling the detectors directly from outside
the container). There is no bind-mount volume in `docker-compose.yml` — static assets are baked in at
build time, so **any edit requires `docker compose up --build`** to take effect in a running stack.

### Naming note

The product is being rebranded from "Redact-o-Mat" to "n.auth" (visible strings, PDF metadata,
download filenames already updated). `localStorage` keys, internal function/variable names and the
Docker service/container name intentionally still use the old `redactomat`/`redact-o-mat` naming —
this was a deliberate choice to avoid silently discarding existing users' saved settings/custom
terms. Don't "clean up" these identifiers as part of unrelated changes.
