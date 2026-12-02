# Receipt Tracker (repo: parts-tracker)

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
  - Artifact: one **shared** list in the artifact's `db` at `receipts/r_<receipt id>`, seen and edited by everyone
    the artifact is shared with as Editor (live via `onSnapshot`). Each receipt has `addedBy` (the adder's
    `user.id()`); names are looked up with `user.profiles()` when shown (`resolveNames`), never stored, and
    "Added by …" appears only once more than one person has added receipts. Before sharing (until December
    2026) receipts were private at `data/users/<user id>/r_<id>`: `moveOldReceipts` copies them into the shared
    list once per person (marked by `data/users/<id>/meta.movedToShared`) and keeps the private copies as a
    backup. Default db rules (Editors and Contributors write; the second person is shared as Editor). Photos are artifact assets (`imageId`, shown at `/_blob/<id>`);
    if upload isn't possible a small JPEG data URL goes in `image` (documents must stay under 256 KiB).
  - Web app: IndexedDB in the browser (`parts-tracker` DB, `receipts` store), photo as a data URL in `image`.
  - Both go through `getAll` / `putReceipt` / `deleteReceipt` in app.js. Never change the stored shape in a way
    that breaks existing receipts: add fields with defaults and read old records defensively
    (see `returnsOf`, `refunded`, `net`, `imgSrc`).
- Receipt fields: `id, created, store, total, date (YYYY-MM-DD, local), parts, partNumber, coreCharge, vehicle,
  notes, image, imageId, addedBy, returns[]` where each return is `{id, date, amount, type: "part"|"core", note}`.
- Artifacts can't show `alert`/`confirm`/`prompt`: use the page's own `confirmBox()` and `toast()`.
  Spend shown everywhere is the **net** amount (`total − refunds`), counted in the purchase month.
- Scanning: in the artifact, `readWithClaudeHere` uses the artifact `sample` capability (Claude on the viewer's
  own account, no key). In the web app: free on-device OCR (Tesseract.js from jsDelivr) with heuristics in
  `parseReceiptText`, or `readWithClaude` with a Claude API key saved in Settings. Both use `RECEIPT_SCHEMA`.
  Results always land in an editable form.
- Receipt cut-out: a new photo is drawn to a canvas (`pendingPhoto.source`, max 2000 px); `findReceipt` looks for
  the bright paper against a darker background and returns its 4 corners (or null when unsure, e.g. a white
  receipt on a white counter), `warpQuad` straightens it, and `buildPhoto` makes the saved copies from the
  cut-out. Scanning reads the cut-out. Paper may run off the photo: each side inside the photo must be a sharp
  edge. The "Adjust crop" button (`openCropper`) lets the owner drag the corners or keep the whole photo; it
  shows only for a photo just taken. Test detection changes against real receipt photos, not only synthetic ones.
- Saving: the `saving` flag keeps the Save button locked ("Saving…") until the receipt is stored. Before it,
  a second tap during the photo upload saved a duplicate.
- Photo pipeline: `preparePhoto(file)` (cut-out + saved copies), `showPhoto`, `readReceipt(paper, say)`. `say`
  shows reading progress; batch import passes a no-op so background reads don't overwrite the screen.
- Batch import: picking several photos in "Choose images" starts a batch (`batch`, `runBatch`): photos are cut
  out and read up to `LOOKAHEAD` ahead in the background, then shown one at a time with Save & next / Skip / Stop
  (`syncSaveBtn` keeps Save disabled until the current photo is read). After reading, each photo's full-size
  canvas is dropped to save memory; `ensureSource` redraws it from the file if the crop is adjusted. Leaving
  the editor mid-batch asks first (`leaveBatch`).
- Download everything (Receipts tab): `zipBtn` builds an uncompressed zip in the browser (`makeZip`, `crc32`)
  with `receipts.csv` (UTF-8 with BOM for Excel; `photo` column = file name) and `photos/<date> <store>.jpg`.
  Photos come from `photoBytes` (data URL, or fetching the artifact's `/_blob/<id>`, falling back to redrawing
  the image). Files are saved through `saveFile` (artifact `downloads` capability, else a browser download).
  CSV import strips the BOM, so the zip's spreadsheet can be imported back.
- Receipts tab: opens on a list of suppliers A–Z (`supplierGroups`: count, net total, latest date, "Core due"
  tag); tapping one (`openStore`, `listStore`) shows its receipts newest first with "‹ All suppliers" to go back.
  Tapping the Receipts tab always returns to the supplier list; closing a receipt returns to its supplier.
  Typing in search shows matching receipts from every supplier. Download buttons show only on the supplier list.
  Suppliers group by exact store name, so `canonicalStore()` matters: misspellings make separate suppliers.
- Store names: `COMMON_SUPPLIERS` drives the autofill dropdown and `canonicalStore()` corrects names to their
  proper spelling/capitalization (e.g. "autozone #12" → "AutoZone"). Add suppliers to that list when asked.
- Name: the app is called **Receipt Tracker** (renamed from Parts Tracker in December 2026). The name lives in
  `index.html` (`<title>`, `<h1>`; `build-artifact.mjs` reads the title from there) and `manifest.webmanifest`;
  the iPhone home-screen label is "Receipts" (`apple-mobile-web-app-title`). Internal names (repo, IndexedDB
  `parts-tracker`, cache `parts-tracker-vN`, `dist/parts-tracker.html`) stay as they are: renaming the
  IndexedDB database would lose receipts saved in the web app.
- Desktop app: the artifact declares `desktop` so it can be installed from the Claude desktop app (Mac/Windows)
  as its own app. Settings shows a "Desktop app" card with an Install button (`syncDesktopCard`, using only
  `desktop.install`); it's hidden in browsers and on phones. No desktop permissions are used, so there's no
  `claude-artifacts-manifest` tag.
- Dates: always use the local date (`todayISO()`), never `toISOString()` directly; that caused a UTC off-by-one bug.

## Shipping a change

1. **Bump `CACHE` in `sw.js`** (e.g. `parts-tracker-v4` → `-v5`) whenever any app file changes, so installed
   phones pick up the new version.
2. Test: serve the folder with any static server (e.g. `npx http-server . -p 8642 -c-1`) and check at a phone-size
   viewport (375×812). Check the browser console for errors. (Locally the app runs in web-app mode.)
3. **Update the artifact:** run `node build-artifact.mjs`, then republish `dist/parts-tracker.html` to
   https://claude.ai/artifact/67nMo5j9CpUy1ht2j9buP1 with the Artifact tool (pass that `url`; read it first).
   Keep its capabilities: `{"db": {}, "user": {}, "sample": {"images": true}, "assets": {}, "downloads": true, "desktop": {}}`
   (omitting `capabilities` on a republish keeps them). Artifacts only allow scripts from a few CDNs and no
   other network requests, so keep the artifact path free of new external loads.
4. Anything merged or pushed to `main` goes live on GitHub Pages within about a minute. For larger changes,
   open a pull request so the owner can review it before merging.

Keep the UI simple and thumb-friendly (big tap targets, works one-handed on an iPhone). Don't add accounts,
cloud sync or a backend unless the owner asks; they chose to postpone that.

## Receipt reading decision (December 2026)

The owner decided to **keep Claude for reading receipts** and to revisit this as a standalone app is developed.

- Today the claude.ai artifact is the accurate scanner: Claude reads photos on the owner's Claude subscription,
  at no extra cost. The web app's free OCR + rules (`parseReceiptText`) is much less accurate; that is expected.
- A standalone app can't use the owner's Claude account. Options weighed for later:
  - **Claude through the API:** same accuracy as the artifact. Needs an Anthropic API account (billed per scan)
    and, for anyone but the owner, a small server holding the key (never ship a key inside the app). The web
    app's Settings API key path (`readWithClaude`) is the same route, so it can be used to compare accuracy now.
  - **Apple's free on-device tools (native iOS app):** VisionKit document scanner (auto crop), Vision text
    recognition, and on Apple Intelligence iPhones (15 Pro or later) the Foundation Models framework to pull
    out the fields. Free and offline, likely a bit less accurate on messy invoices; older iPhones lack the AI.
  - The App Store will need a privacy notice if photos are sent to Anthropic.
- Also discussed, not built: an iPhone Shortcut using Apple's Live Text to send receipt text to the web app,
  and a shared (team-wide) receipt list in the artifact. Build either only if the owner asks.

## Two users and the work computer (planning, December 2026)

The owner wants two users (the owner and one other person) on iPhones, plus viewing everything and downloading
the receipt photos and information from a work computer. **Chosen (December 2026): the second person gets their
own Claude account and the owner shares the artifact with them as Editor; the receipt list is shared** (see
"Where receipts are stored"). The work computer runs the artifact installed from the Claude desktop app.

- The second person has no Claude account. They can't use the claude.ai artifact without one, and sharing the
  owner's Claude login is against Claude's terms (one account per person), so don't suggest it.
- Options discussed:
  - **They send the owner photos** (e.g. a shared iCloud album) and the owner adds them in the artifact
    with batch import. Free.
  - **A Claude account for them** (try free first; paid or a Team plan if limits bite), then share the artifact
    as Editor (only editors can upload photo assets) and switch receipts from per-person to one shared list,
    showing who added each receipt and moving the owner's existing receipts over.
  - **Web app + Supabase** with two email logins; scanning via the free reader or Claude through an API key
    kept on a Supabase Edge Function. This is the likely home for a future real app.
- Built (December 2026): **batch import** and **"Download everything"** (see How it works above).

## Getting a native iOS app onto the two iPhones (without the App Store)

The App Store isn't required. If the owner builds a native app:

- **Keep the web app instead:** Safari's "Add to Home Screen" already installs it on both phones, with no Apple
  fees or review. A native app is only worth it for things like Apple's document scanner / Live Text.
- **Free Apple account + Xcode on a Mac:** installs work for only 7 days; fine for testing, not daily use.
- **Apple Developer Program** (about $99/year; check Apple's current price):
  - **TestFlight (recommended for two people):** invite the other person by email; updates arrive
    automatically. Each build lasts 90 days. Internal testers don't need App Review.
  - **Ad Hoc:** register both iPhones; installs last up to a year; a new phone means a new build.
  - **Unlisted App Store app** (reviewed, link-only) or **private business distribution** (Apple Business
    Manager) are more official options, mostly for bigger teams.
- Building needs a Mac with Xcode, or an online build service.
