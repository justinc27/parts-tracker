# Parts Tracker

Installable web app (PWA) for tracking money spent on vehicle/equipment parts. The owner uses it on an iPhone
(installed from Safari via "Add to Home Screen") and is not a programmer, so explain changes in plain language.

The same code runs in two places:

- **claude.ai artifact (main way the owner uses it, inside the Claude app):**
  https://claude.ai/artifact/67nMo5j9CpUy1ht2j9buP1, built by `node build-artifact.mjs` into
  `dist/parts-tracker.html` (one self-contained page; `dist/` is not committed).
- **Installable web app:** https://justinc27.github.io/parts-tracker/ (GitHub Pages from `main`, root folder).

`app.js` checks `IN_ARTIFACT` (`window.claude.use` exists) and picks the right storage, scanning and export path.

## How it works

- Plain HTML/CSS/JS, no build step, no framework, no dependencies to install. Files:
  - `index.html`: all screens (Summary, Receipts, Add/Edit receipt, Settings) and the bottom tab bar.
  - `app.js`: all logic (an ES module).
  - `styles.css`: light/dark theme via CSS variables.
  - `sw.js`: service worker for offline use. `manifest.webmanifest` + `icons/`: install metadata.
- **Where receipts are stored:**
  - Artifact: the artifact's `db`, private per person, at `data/users/<user id>/r_<receipt id>` (synced across
    the owner's devices, live via `onSnapshot`). Photos are artifact assets (`imageId`, shown at `/_blob/<id>`);
    if upload isn't possible a small JPEG data URL goes in `image` (documents must stay under 256 KiB).
  - Web app: IndexedDB in the browser (`parts-tracker` DB, `receipts` store), photo as a data URL in `image`.
  - Both go through `getAll` / `putReceipt` / `deleteReceipt` in app.js. Never change the stored shape in a way
    that breaks existing receipts: add fields with defaults and read old records defensively
    (see `returnsOf`, `refunded`, `net`, `imgSrc`).
- Receipt fields: `id, created, store, total, date (YYYY-MM-DD, local), parts, partNumber, coreCharge, vehicle,
  notes, image, imageId, returns[]` where each return is `{id, date, amount, type: "part"|"core", note}`.
- Artifacts can't show `alert`/`confirm`/`prompt`: use the page's own `confirmBox()` and `toast()`.
  Spend shown everywhere is the **net** amount (`total − refunds`), counted in the purchase month.
- Scanning: in the artifact, `readWithClaudeHere` uses the artifact `sample` capability (Claude on the viewer's
  own account, no key). In the web app: free on-device OCR (Tesseract.js from jsDelivr) with heuristics in
  `parseReceiptText`, or `readWithClaude` with a Claude API key saved in Settings. Both use `RECEIPT_SCHEMA`.
  Results always land in an editable form.
- Store names: `COMMON_SUPPLIERS` drives the autofill dropdown and `canonicalStore()` corrects names to their
  proper spelling/capitalization (e.g. "autozone #12" → "AutoZone"). Add suppliers to that list when asked.
- Dates: always use the local date (`todayISO()`), never `toISOString()` directly; that caused a UTC off-by-one bug.

## Shipping a change

1. **Bump `CACHE` in `sw.js`** (e.g. `parts-tracker-v4` → `-v5`) whenever any app file changes, so installed
   phones pick up the new version.
2. Test: serve the folder with any static server (e.g. `npx http-server . -p 8642 -c-1`) and check at a phone-size
   viewport (375×812). Check the browser console for errors. (Locally the app runs in web-app mode.)
3. **Update the artifact:** run `node build-artifact.mjs`, then republish `dist/parts-tracker.html` to
   https://claude.ai/artifact/67nMo5j9CpUy1ht2j9buP1 with the Artifact tool (pass that `url`; read it first).
   Keep its capabilities: `{"db": {}, "user": {}, "sample": {"images": true}, "assets": {}, "downloads": true}`
   (omitting `capabilities` on a republish keeps them). Artifacts only allow scripts from a few CDNs and no
   other network requests, so keep the artifact path free of new external loads.
4. Anything merged or pushed to `main` goes live on GitHub Pages within about a minute. For larger changes,
   open a pull request so the owner can review it before merging.

Keep the UI simple and thumb-friendly (big tap targets, works one-handed on an iPhone). Don't add accounts,
cloud sync or a backend unless the owner asks; they chose to postpone that.
