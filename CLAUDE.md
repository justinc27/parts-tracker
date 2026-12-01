# Parts Tracker

Installable web app (PWA) for tracking money spent on vehicle/equipment parts. The owner uses it on an iPhone
(installed from Safari via "Add to Home Screen") and is not a programmer, so explain changes in plain language.

Live site: https://justinc27.github.io/parts-tracker/ (GitHub Pages, built from the `main` branch, root folder).

## How it works

- Plain HTML/CSS/JS, no build step, no framework, no dependencies to install. Files:
  - `index.html`: all screens (Summary, Receipts, Add/Edit receipt, Settings) and the bottom tab bar.
  - `app.js`: all logic (an ES module).
  - `styles.css`: light/dark theme via CSS variables.
  - `sw.js`: service worker for offline use. `manifest.webmanifest` + `icons/`: install metadata.
- **Data lives only on the device** in IndexedDB (`parts-tracker` DB, `receipts` store). There is no server or account.
  Never change the stored shape in a way that breaks existing receipts: add fields with defaults and read old
  records defensively (see `returnsOf`, `refunded`, `net` in app.js).
- Receipt fields: `id, created, store, total, date (YYYY-MM-DD, local), parts, partNumber, coreCharge, vehicle,
  notes, image (JPEG data URL), returns[]` where each return is `{id, date, amount, type: "part"|"core", note}`.
  Spend shown everywhere is the **net** amount (`total − refunds`), counted in the purchase month.
- Scanning: free on-device OCR (Tesseract.js loaded from jsDelivr on first use) with text heuristics in
  `parseReceiptText`; or, if the user saved a Claude API key in Settings, `readWithClaude` sends the photo to the
  Claude API from the browser with a JSON schema (`RECEIPT_SCHEMA`). Results always land in an editable form.
- Store names: `COMMON_SUPPLIERS` drives the autofill dropdown and `canonicalStore()` corrects names to their
  proper spelling/capitalization (e.g. "autozone #12" → "AutoZone"). Add suppliers to that list when asked.
- Dates: always use the local date (`todayISO()`), never `toISOString()` directly; that caused a UTC off-by-one bug.

## Shipping a change

1. **Bump `CACHE` in `sw.js`** (e.g. `parts-tracker-v3` → `-v4`) whenever any app file changes, so installed
   phones pick up the new version.
2. Test: serve the folder with any static server (e.g. `npx http-server . -p 8642 -c-1`) and check at a phone-size
   viewport (375×812). Check the browser console for errors.
3. Anything merged or pushed to `main` goes live within about a minute. For larger changes, open a pull request
   so the owner can review it before merging.

Keep the UI simple and thumb-friendly (big tap targets, works one-handed on an iPhone). Don't add accounts,
cloud sync or a backend unless the owner asks; they chose to postpone that.
