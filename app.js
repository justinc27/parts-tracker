// Parts Tracker — receipt scanning + spend tracking.
// Runs two ways from the same code:
//  - Installed web app (GitHub Pages): receipts in IndexedDB on this device.
//  - claude.ai artifact (built by build-artifact.mjs): receipts in the artifact's private per-person
//    store (synced across the owner's devices), photos as artifact assets, scanning through Claude.
const IN_ARTIFACT = typeof window.claude?.use === "function";
const cap = { sample: null, assets: null, downloads: null }; // artifact capabilities that resolved
let cloud = null; // { col, cache } when receipts live in the artifact store

// ---------- Local storage (IndexedDB) ----------
const DB_NAME = "parts-tracker";
const STORE = "receipts";
let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const result = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(result?.result ?? result);
    t.onerror = () => reject(t.error);
  });
}
const idbAll = () => tx("readonly", (s) => s.getAll());
const idbPut = (r) => tx("readwrite", (s) => s.put(r));
const idbDelete = (id) => tx("readwrite", (s) => s.delete(id));

// ---------- Artifact store ----------
// Each person's receipts are private documents under data/users/<their id>/r_<receipt id>.
function setStoreNote(msg) {
  const el = document.getElementById("storeNote");
  if (!el) return;
  el.hidden = !msg;
  el.textContent = msg || "";
}
async function initArtifact() {
  const names = ["db", "user", "sample", "assets", "downloads"];
  const [db, user, sample, assets, downloads] = await Promise.all(names.map((n) => window.claude.use(n).catch(() => null)));
  Object.assign(cap, { sample, assets, downloads });
  const uid = db && user ? await user.id() : null;
  if (!db || !uid) { setStoreNote("Sign in to Claude to keep receipts in your account. For now they're saved in this browser only."); return; }
  const col = db.collection("data/users/" + uid);
  cloud = { col, cache: [] };
  await new Promise((resolve) => {
    let first = true;
    const done = () => { if (first) { first = false; resolve(); } else refresh(); };
    const timer = setTimeout(() => { setStoreNote("Can't reach your saved receipts yet. New receipts will still be saved."); done(); }, 10000);
    col.onSnapshot((snap) => {
      cloud.cache = snap.docs.filter((d) => d.id.startsWith("r_")).map((d) => structuredClone(d.data()));
      if (!snap.metadata.fromCache) { clearTimeout(timer); setStoreNote(""); }
      done();
    }, (e) => {
      clearTimeout(timer);
      setStoreNote(`Your saved receipts couldn't be loaded (${e.code}). Reopen the page to try again.`);
      done();
    });
  });
}
const plain = (r) => JSON.parse(JSON.stringify(r)); // db documents must be plain JSON

// Storage used by the rest of the app, whichever place receipts live.
async function getAll() { return cloud ? cloud.cache : idbAll(); }
async function putReceipt(r) {
  if (!cloud) return idbPut(r);
  const body = plain(r);
  const i = cloud.cache.findIndex((x) => x.id === r.id);
  if (i >= 0) cloud.cache[i] = body; else cloud.cache.push(body);
  await cloud.col.doc("r_" + r.id).set(body);
}
async function deleteReceipt(id) {
  if (!cloud) return idbDelete(id);
  cloud.cache = cloud.cache.filter((x) => x.id !== id);
  await cloud.col.doc("r_" + id).delete();
}

// ---------- Helpers ----------
const $ = (id) => document.getElementById(id);
const money = (n) => (n || 0).toLocaleString(undefined, { style: "currency", currency: "USD" });
const todayISO = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); }; // local date
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const normStore = (s) => s.trim().replace(/\s+/g, " ");
const round2 = (n) => Math.round(n * 100) / 100;
const fmtDate = (iso) => new Date(iso + "T00:00:00").toLocaleDateString();

// ---------- Returns & cores ----------
// A receipt's `returns` is a list of refunds: { id, date, amount, type: "part" | "core", note }.
// Net spend = total paid − everything refunded.
const returnsOf = (r) => r.returns ?? [];
const refunded = (r) => round2(returnsOf(r).reduce((a, x) => a + x.amount, 0));
const net = (r) => round2(r.total - refunded(r));
const coreReturn = (r) => returnsOf(r).find((x) => x.type === "core");
const coreOutstanding = (r) => (r.coreCharge || 0) > 0 && !coreReturn(r);
const daysAgo = (iso) => Math.floor((Date.now() - new Date(iso + "T00:00:00")) / 864e5);

let receipts = [];
let editing = null; // receipt being edited (or null for new)
let pendingPhoto = null; // a new photo taken in the editor: { display, thumb, blob }

// Receipt photo: an artifact asset id, or a data URL kept with the receipt.
const imgSrc = (r) => (r?.imageId ? "/_blob/" + r.imageId : r?.image || "");

// ---------- In-page dialogs (artifacts can't show alert/confirm pop-ups) ----------
function confirmBox(message, okLabel = "OK", danger = false) {
  return new Promise((resolve) => {
    const box = $("dialog"), ok = $("dialogOk"), cancel = $("dialogCancel");
    $("dialogMsg").textContent = message;
    ok.textContent = okLabel;
    ok.className = danger ? "danger-solid" : "primary";
    cancel.hidden = false;
    box.hidden = false;
    ok.focus();
    const close = (v) => { box.hidden = true; ok.onclick = cancel.onclick = box.onclick = null; resolve(v); };
    ok.onclick = () => close(true);
    cancel.onclick = () => close(false);
    box.onclick = (e) => { if (e.target === box) close(false); };
  });
}
let toastTimer;
function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

// ---------- Navigation ----------
function show(view) {
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${view}`));
  document.querySelectorAll(".tab[data-view]").forEach((t) => t.classList.toggle("active", t.dataset.view === view));
  window.scrollTo(0, 0);
}
document.querySelectorAll(".tab[data-view]").forEach((t) => t.addEventListener("click", () => show(t.dataset.view)));
$("addBtn").addEventListener("click", () => openEditor(null));
$("settingsBtn").addEventListener("click", () => { loadKeyUI(); show("settings"); });

// ---------- Dashboard ----------
function inRange(r, range) {
  const d = new Date(r.date + "T00:00:00");
  const now = new Date();
  if (range === "year") return d.getFullYear() === now.getFullYear();
  if (range === "month") return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  if (range === "30") return now - d <= 30 * 864e5;
  return true;
}
function barRows(entries, sub) {
  const max = Math.max(...entries.map((e) => e[1]), 1);
  return entries.map(([name, amt]) => `
    <div class="row">
      <div class="name">${esc(name)}</div><div class="amt">${money(amt)}</div>
      <div class="track"><div class="fill" style="width:${(amt / max) * 100}%"></div></div>
      ${sub ? `<div class="sub">${esc(sub(name))}</div>` : ""}
    </div>`).join("");
}
function renderDashboard() {
  const range = $("rangeSel").value;
  const rs = receipts.filter((r) => inRange(r, range));
  const total = round2(rs.reduce((a, r) => a + net(r), 0));
  const paid = round2(rs.reduce((a, r) => a + r.total, 0));
  $("grandTotal").textContent = money(total);
  $("receiptCount").textContent = `${rs.length} receipt${rs.length === 1 ? "" : "s"}`;
  $("paidLine").hidden = paid === total;
  $("paidLine").textContent = `Paid ${money(paid)} · returns & cores back −${money(round2(paid - total))}`;

  renderCores();

  const byStore = {}, countByStore = {};
  rs.forEach((r) => { byStore[r.store] = (byStore[r.store] || 0) + net(r); countByStore[r.store] = (countByStore[r.store] || 0) + 1; });
  const storeEntries = Object.entries(byStore).sort((a, b) => b[1] - a[1]);
  $("byStore").innerHTML = storeEntries.length
    ? barRows(storeEntries, (n) => `${countByStore[n]} receipt${countByStore[n] === 1 ? "" : "s"} · ${total ? Math.round((byStore[n] / total) * 100) : 0}% of spend`)
    : `<p class="muted">No receipts${range === "all" ? " yet. Tap ＋ to scan one." : " in this period."}</p>`;

  const byMonth = {};
  rs.forEach((r) => { const k = r.date.slice(0, 7); byMonth[k] = (byMonth[k] || 0) + net(r); });
  const monthEntries = Object.entries(byMonth).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 12)
    .map(([k, v]) => [new Date(k + "-01T00:00:00").toLocaleDateString(undefined, { month: "short", year: "numeric" }), v]);
  $("byMonth").innerHTML = monthEntries.length ? barRows(monthEntries) : `<p class="muted">—</p>`;
}
$("rangeSel").addEventListener("change", renderDashboard);

// Outstanding cores always show every receipt, regardless of the period filter.
function renderCores() {
  const due = receipts.filter(coreOutstanding).sort((a, b) => a.date.localeCompare(b.date));
  $("coresCard").hidden = !due.length;
  $("coresTotal").textContent = money(round2(due.reduce((a, r) => a + r.coreCharge, 0)));
  $("coresList").innerHTML = due.map((r) => {
    const d = daysAgo(r.date);
    return `
    <div class="core-row">
      <div class="meta" data-open="${r.id}">
        <div class="store">${esc(r.store)}${r.parts ? ` · <span class="muted">${esc(r.parts)}</span>` : ""}${r.partNumber ? ` <span class="muted">#${esc(r.partNumber)}</span>` : ""}</div>
        <div class="muted small-line ${d > 30 ? "old" : ""}">Bought ${fmtDate(r.date)} · ${d === 0 ? "today" : `${d} day${d === 1 ? "" : "s"} ago`}</div>
      </div>
      <div class="amt">${money(r.coreCharge)}</div>
      <button class="secondary" data-core="${r.id}">Mark returned</button>
    </div>`;
  }).join("");
  $("coresList").querySelectorAll("[data-open]").forEach((el) =>
    el.addEventListener("click", () => openEditor(receipts.find((r) => r.id === el.dataset.open))));
  $("coresList").querySelectorAll("[data-core]").forEach((el) => el.addEventListener("click", async () => {
    const r = receipts.find((x) => x.id === el.dataset.core);
    if (!(await confirmBox(`Mark the ${money(r.coreCharge)} core from ${r.store} as returned today?`, "Mark returned"))) return;
    await addReturn(r, { type: "core", amount: r.coreCharge, date: todayISO(), note: "Core returned" });
  }));
}

async function addReturn(r, ret) {
  r.returns = [...returnsOf(r), { id: crypto.randomUUID(), ...ret, amount: round2(ret.amount) }];
  await putReceipt(r);
  await refresh();
}

// ---------- List ----------
function renderList() {
  const q = $("search").value.toLowerCase().trim();
  const rs = receipts
    .filter((r) => !q || [r.store, r.parts, r.partNumber, r.vehicle, r.notes].join(" ").toLowerCase().includes(q))
    .sort((a, b) => b.date.localeCompare(a.date) || b.created - a.created);
  $("list").innerHTML = rs.length ? rs.map((r) => {
    const n = net(r);
    const partRet = returnsOf(r).some((x) => x.type === "part");
    const badges = [
      coreOutstanding(r) ? `<span class="badge core">Core due</span>` : "",
      partRet ? `<span class="badge ret">${n <= 0 ? "Returned" : "Partial return"}</span>` : "",
    ].join("");
    return `
    <div class="item" data-id="${r.id}">
      ${imgSrc(r) ? `<img src="${esc(imgSrc(r))}" alt="" loading="lazy">` : `<div class="noimg">🧾</div>`}
      <div class="meta">
        <div class="store">${esc(r.store)}${badges}</div>
        <div class="sub">${esc(fmtDate(r.date))}${r.parts ? " · " + esc(r.parts) : ""}${r.vehicle ? " · " + esc(r.vehicle) : ""}</div>
        ${r.partNumber ? `<div class="sub">#${esc(r.partNumber)}</div>` : ""}
      </div>
      <div class="amt">${money(n)}${n !== r.total ? `<s>${money(r.total)}</s>` : ""}</div>
    </div>`;
  }).join("") : `<p class="muted">No receipts found.</p>`;
  $("list").querySelectorAll(".item").forEach((el) =>
    el.addEventListener("click", () => openEditor(receipts.find((r) => r.id === el.dataset.id))));
}
$("search").addEventListener("input", renderList);

function fillDatalists() {
  const uniq = (k) => [...new Set(receipts.map((r) => r[k]).filter(Boolean))].sort();
  $("vehicleList").innerHTML = uniq("vehicle").map((s) => `<option value="${esc(s)}">`).join("");
}

async function refresh() {
  receipts = await getAll();
  renderDashboard();
  renderList();
  fillDatalists();
}

// ---------- Editor ----------
function openEditor(r) {
  editing = r;
  pendingPhoto = null;
  $("editTitle").textContent = r ? "Edit receipt" : "Add receipt";
  $("fStore").value = r?.store ?? "";
  $("fTotal").value = r ? r.total.toFixed(2) : "";
  $("fDate").value = r?.date ?? todayISO();
  $("fParts").value = r?.parts ?? "";
  $("fPartNo").value = r?.partNumber ?? "";
  $("fCore").value = r?.coreCharge ? r.coreCharge.toFixed(2) : "";
  $("fVehicle").value = r?.vehicle ?? "";
  $("fNotes").value = r?.notes ?? "";
  $("deleteBtn").hidden = !r;
  $("preview").hidden = !imgSrc(r);
  if (imgSrc(r)) $("preview").src = imgSrc(r);
  $("cropBtn").hidden = true; // cropping is for a photo just taken
  setStatus(null);
  renderReturns();
  show("edit");
}

// Returns card in the editor (only for receipts that are already saved).
function renderReturns() {
  const r = editing;
  $("returnsCard").hidden = !r;
  if (!r) return;
  const n = net(r);
  $("netLine").innerHTML = refunded(r)
    ? `Paid ${money(r.total)} · refunded −${money(refunded(r))} · <strong>counts as ${money(n)}</strong>`
    : `Paid ${money(r.total)}`;

  const cr = coreReturn(r);
  $("coreStatus").innerHTML = !r.coreCharge ? "" : cr
    ? `<div class="core-status"><span>✅ Core ${money(cr.amount)} returned ${fmtDate(cr.date)}</span></div>`
    : `<div class="core-status"><span>⏳ Core ${money(r.coreCharge)} outstanding</span><button type="button" class="primary" id="coreBackBtn">Core returned</button></div>`;
  $("coreBackBtn")?.addEventListener("click", async () => {
    await addReturn(r, { type: "core", amount: r.coreCharge, date: todayISO(), note: "Core returned" });
    editing = receipts.find((x) => x.id === r.id);
    renderReturns();
  });

  $("returnHistory").innerHTML = returnsOf(r).length ? returnsOf(r).map((x) => `
    <div class="hist-row">
      <div class="meta">${x.type === "core" ? "Core refund" : esc(x.note || "Part returned")}<div class="muted">${fmtDate(x.date)}</div></div>
      <div class="amt">−${money(x.amount)}</div>
      <button type="button" class="secondary" data-undo="${x.id}">Undo</button>
    </div>`).join("") : "";
  $("returnHistory").querySelectorAll("[data-undo]").forEach((el) => el.addEventListener("click", async () => {
    if (!(await confirmBox("Remove this refund? The amount will count toward your spending again.", "Remove refund", true))) return;
    r.returns = returnsOf(r).filter((x) => x.id !== el.dataset.undo);
    await putReceipt(r);
    await refresh();
    editing = receipts.find((x) => x.id === r.id);
    renderReturns();
  }));

  // Pre-fill the return form with what's left of the part cost (excluding the core, which has its own checkbox).
  const partsLeft = round2(r.total - (r.coreCharge || 0) - returnsOf(r).filter((x) => x.type === "part").reduce((a, x) => a + x.amount, 0));
  $("rAmount").value = partsLeft > 0 ? partsLeft.toFixed(2) : "";
  $("rDate").value = todayISO();
  $("rNote").value = "";
  $("rCoreWrap").hidden = !coreOutstanding(r);
  $("rCore").checked = coreOutstanding(r);
  $("rCoreAmt").textContent = money(r.coreCharge || 0);
}

$("returnBtn").addEventListener("click", async () => {
  const r = editing;
  if (!r) return;
  const amount = round2(parseFloat($("rAmount").value) || 0);
  const withCore = coreOutstanding(r) && $("rCore").checked;
  const max = net(r) - (withCore ? r.coreCharge : 0);
  if (amount <= 0 && !withCore) return toast("Enter the refund amount.");
  if (amount > max + 0.001) return toast(`That's more than what's left on this receipt (${money(max)}).`);
  const date = $("rDate").value || todayISO();
  r.returns = [...returnsOf(r)];
  if (amount > 0) r.returns.push({ id: crypto.randomUUID(), type: "part", amount, date, note: $("rNote").value.trim() || "Part returned" });
  if (withCore) r.returns.push({ id: crypto.randomUUID(), type: "core", amount: r.coreCharge, date, note: "Core returned" });
  await putReceipt(r);
  await refresh();
  editing = receipts.find((x) => x.id === r.id);
  renderReturns();
});
$("cancelBtn").addEventListener("click", () => show(editing ? "list" : "dashboard"));
$("deleteBtn").addEventListener("click", async () => {
  if (!editing || !(await confirmBox(`Delete the ${editing.store} receipt for ${money(editing.total)}? This can't be undone.`, "Delete", true))) return;
  await deleteReceipt(editing.id);
  if (editing.imageId && cap.assets) cap.assets.delete(editing.imageId).catch(() => {});
  await refresh();
  show("list");
});
let saving = false; // one save at a time, so a second tap can't save the receipt twice
$("editForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (saving) return;
  const r = {
    id: editing?.id ?? crypto.randomUUID(),
    created: editing?.created ?? Date.now(),
    store: normStore($("fStore").value),
    total: Math.round(parseFloat($("fTotal").value) * 100) / 100,
    date: $("fDate").value,
    parts: $("fParts").value.trim(),
    partNumber: $("fPartNo").value.trim().toUpperCase(),
    coreCharge: round2(parseFloat($("fCore").value) || 0),
    vehicle: $("fVehicle").value.trim(),
    notes: $("fNotes").value.trim(),
    image: editing?.image ?? null,
    imageId: editing?.imageId ?? null,
    returns: editing ? returnsOf(editing) : [],
  };
  if (r.coreCharge > r.total) return toast("The core charge can't be more than the receipt total.");
  const saveBtn = $("editForm").querySelector('button[type="submit"]');
  saving = true;
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving…";
  try {
    if (pendingPhoto) await attachPhoto(r, pendingPhoto);
    // Known suppliers get their proper name; otherwise match the casing of a store you've used before
    // so "joe's garage" and "Joe's Garage" group together.
    r.store = canonicalStore(r.store);
    const existing = receipts.find((x) => x.store.toLowerCase() === r.store.toLowerCase());
    if (existing && !COMMON_SUPPLIERS.includes(r.store)) r.store = existing.store;
    await putReceipt(r);
    pendingPhoto = null;
    await refresh();
    show("dashboard");
  } catch (err) {
    console.error(err);
    toast("Couldn't save the receipt. Try again.");
  } finally {
    saving = false;
    saveBtn.disabled = false;
    saveBtn.textContent = "Save";
  }
});

// ---------- Supplier autofill ----------
// Suggests suppliers you've used before (most-used first), then common parts suppliers.
const COMMON_SUPPLIERS = [
  "AutoZone", "O'Reilly Auto Parts", "NAPA Auto Parts", "Advance Auto Parts", "Pep Boys", "Carquest", "RockAuto",
  "Harbor Freight", "The Home Depot", "Lowe's", "Walmart", "Amazon", "eBay", "Summit Racing", "JEGS", "Tractor Supply",
  "Fleet Farm", "Costco", "Target", "LKQ", "Pick-n-Pull", "Car-Part.com", "FCP Euro", "PartsGeek", "CarParts.com",
  "Auto Value", "Bumper to Bumper", "Parts Authority", "Discount Tire", "Tire Rack", "Batteries Plus", "Fastenal",
  "Grainger", "McMaster-Carr", "Ace Hardware", "Menards", "Northern Tool", "Dealership",
];
const acNorm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, "");

// Correct a typed/scanned supplier to its proper name: "autozone #4521" → "AutoZone",
// "oreillys" → "O'Reilly Auto Parts", "home depot" → "The Home Depot". Unknown stores are left as typed.
const tight = (s) => s.toLowerCase().replace(/#\s*\d+|\bstore\s*\d+/g, "").replace(/[^a-z0-9]/g, "");
const core = (t) => {
  let c = t.replace(/^the/, "").replace(/(autoparts|autopart|parts|auto|inc|llc|store|stores)$/, "").replace(/s$/, "");
  c = c.replace(/(autoparts|parts|auto)$/, "");
  return c.length >= 3 ? c : t;
};
function canonicalStore(name) {
  const t = tight(name);
  if (!t) return name;
  for (const s of COMMON_SUPPLIERS) if (tight(s) === t) return s;
  const c = core(t);
  for (const s of COMMON_SUPPLIERS) if (core(tight(s)) === c) return s;
  return name;
}
let acItems = [], acIndex = -1;

function storeSuggestions(query) {
  const counts = {};
  receipts.forEach((r) => { counts[r.store] = (counts[r.store] || 0) + 1; });
  const yours = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b));
  const all = [...yours, ...COMMON_SUPPLIERS.filter((s) => !yours.some((y) => y.toLowerCase() === s.toLowerCase()))];
  const q = acNorm(query.trim());
  if (!q) return yours.slice(0, 6).map((name) => ({ name, count: counts[name] }));
  const qTight = q.replace(/ /g, "");
  const starts = [], inWord = [];
  for (const name of all) {
    const n = acNorm(name);
    if (n.toLowerCase() === q) continue; // already typed exactly
    if (n.startsWith(q) || n.replace(/ /g, "").startsWith(qTight)) starts.push(name);
    else if (n.split(" ").some((w) => w.startsWith(q))) inWord.push(name);
  }
  return [...starts, ...inWord].slice(0, 6).map((name) => ({ name, count: counts[name] }));
}

function highlight(name, query) {
  const q = query.trim();
  const i = q ? name.toLowerCase().indexOf(q.toLowerCase()) : -1;
  return i < 0 ? esc(name) : esc(name.slice(0, i)) + `<b>${esc(name.slice(i, i + q.length))}</b>` + esc(name.slice(i + q.length));
}

function renderSuggest() {
  const input = $("fStore"), list = $("storeSuggest");
  acItems = storeSuggestions(input.value);
  acIndex = -1;
  list.hidden = !acItems.length;
  input.setAttribute("aria-expanded", String(!list.hidden));
  list.innerHTML = acItems.map((s, i) => `
    <li role="option" data-i="${i}">
      <span>${highlight(s.name, input.value)}</span>
      ${s.count ? `<span class="hint">used ${s.count}×</span>` : ""}
    </li>`).join("");
}
function closeSuggest() { $("storeSuggest").hidden = true; $("fStore").setAttribute("aria-expanded", "false"); acIndex = -1; }
function pickSuggest(i) {
  if (!acItems[i]) return;
  $("fStore").value = acItems[i].name;
  closeSuggest();
  $("fTotal").focus();
}
function moveSuggest(dir) {
  if ($("storeSuggest").hidden) return renderSuggest();
  acIndex = (acIndex + dir + acItems.length) % acItems.length;
  $("storeSuggest").querySelectorAll("li").forEach((li, i) => li.classList.toggle("active", i === acIndex));
}

$("fStore").addEventListener("input", renderSuggest);
$("fStore").addEventListener("focus", renderSuggest);
$("fStore").addEventListener("blur", () => setTimeout(() => {
  closeSuggest();
  const v = $("fStore").value.trim();
  if (v) $("fStore").value = canonicalStore(v);
}, 120));
$("fStore").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") { e.preventDefault(); moveSuggest(1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); moveSuggest(-1); }
  else if (e.key === "Enter" && !$("storeSuggest").hidden && acIndex >= 0) { e.preventDefault(); pickSuggest(acIndex); }
  else if (e.key === "Escape") closeSuggest();
});
// pointerdown (not click) so the pick happens before the input loses focus
$("storeSuggest").addEventListener("pointerdown", (e) => {
  const li = e.target.closest("li");
  if (!li) return;
  e.preventDefault();
  pickSuggest(+li.dataset.i);
});

function setStatus(msg, isError = false) {
  const el = $("scanStatus");
  el.hidden = !msg;
  el.textContent = msg ?? "";
  el.classList.toggle("error", isError);
}

// ---------- Image handling ----------
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}
function resizeCanvas(img, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  return c;
}
const resize = (img, maxSide, quality = 0.85) => resizeCanvas(img, maxSide).toDataURL("image/jpeg", quality);
const toBlob = (canvas, quality) => new Promise((res) => canvas.toBlob(res, "image/jpeg", quality));
const savedKey = () => { try { return localStorage.getItem("claudeKey"); } catch { return null; } };

// ---------- Receipt cut-out ----------
// Finds the receipt in a photo (bright, plain paper against a darker background) and returns its four
// corners [top-left, top-right, bottom-right, bottom-left] in the photo's pixels, or null when unsure.
function findReceipt(src) {
  const scale = Math.min(1, 320 / Math.max(src.width, src.height));
  const w = Math.max(8, Math.round(src.width * scale)), h = Math.max(8, Math.round(src.height * scale)), n = w * h;
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  const lum = new Uint8Array(n), sat = new Float32Array(n), hist = new Array(256).fill(0);
  for (let i = 0; i < n; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], mx = Math.max(r, g, b);
    lum[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    sat[i] = mx ? (mx - Math.min(r, g, b)) / mx : 0;
    hist[lum[i]]++;
  }
  // Split light from dark (Otsu's method).
  let all = 0, sumB = 0, wB = 0, best = -1, thr = 128;
  for (let t = 0; t < 256; t++) all += t * hist[t];
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB || wB === n) continue;
    sumB += t * hist[t];
    const v = wB * (n - wB) * (sumB / wB - (all - sumB) / (n - wB)) ** 2;
    if (v > best) { best = v; thr = t; }
  }
  // Paper in shadow can be darker than that split, so also try lower brightness levels (lowest first);
  // a level that lets in the background fails the shape and edge checks below.
  for (const f of [0.55, 0.7, 0.85, 1]) {
    const quad = paperAt(Math.max(40, thr * f));
    if (quad) return quad.map(([x, y]) => [Math.min(src.width, x / scale), Math.min(src.height, y / scale)]);
  }
  return null;

  function paperAt(level) {
    let mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) mask[i] = lum[i] > level && sat[i] < 0.35 ? 1 : 0;
    mask = morph(morph(mask, w, h, 1, true), w, h, 1, false); // fill small gaps left by printed text (not thin strips of table)

    // Biggest light patch = the receipt.
    const label = new Int32Array(n).fill(-1), stack = [];
    let bestId = -1, bestSize = 0;
    for (let s = 0; s < n; s++) {
      if (!mask[s] || label[s] >= 0) continue;
      let size = 0;
      label[s] = s; stack.push(s);
      while (stack.length) {
        const p = stack.pop(), x = p % w;
        size++;
        for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) {
          if (q >= 0 && q < n && mask[q] && label[q] < 0) { label[q] = s; stack.push(q); }
        }
      }
      if (size > bestSize) { bestSize = size; bestId = s; }
    }
    if (bestSize < n * 0.04) return null;

    // Corners: extreme points along the diagonals (upright receipts) or the axes (tilted ones), whichever is bigger.
    const ext = { a: [Infinity], b: [-Infinity], c: [-Infinity], d: [Infinity], t: [Infinity], r: [-Infinity], bt: [-Infinity], l: [Infinity] };
    let inSum = 0, outSum = 0;
    const rowMin = new Int32Array(h).fill(w), rowMax = new Int32Array(h).fill(-1);
    for (let i = 0; i < n; i++) {
      if (label[i] !== bestId) { outSum += lum[i]; continue; }
      inSum += lum[i];
      const x = i % w, y = (i / w) | 0, pt = [x + 0.5, y + 0.5];
      if (x < rowMin[y]) rowMin[y] = x;
      if (x > rowMax[y]) rowMax[y] = x;
      if (x + y < ext.a[0]) ext.a = [x + y, pt];
      if (x - y > ext.b[0]) ext.b = [x - y, pt];
      if (x + y > ext.c[0]) ext.c = [x + y, pt];
      if (x - y < ext.d[0]) ext.d = [x - y, pt];
      if (y < ext.t[0]) ext.t = [y, pt];
      if (x > ext.r[0]) ext.r = [x, pt];
      if (y > ext.bt[0]) ext.bt = [y, pt];
      if (x < ext.l[0]) ext.l = [x, pt];
    }
    if (inSum / bestSize - outSum / (n - bestSize) < 25) return null; // receipt doesn't stand out from the background
    const diag = [ext.a[1], ext.b[1], ext.c[1], ext.d[1]], axes = [ext.t[1], ext.r[1], ext.bt[1], ext.l[1]];
    let quad = quadArea(diag) >= quadArea(axes) ? diag : axes;
    let filled = 0; // the patch's area with the holes left by printing filled in
    for (let y = 0; y < h; y++) if (rowMax[y] >= 0) filled += rowMax[y] - rowMin[y] + 1;
    if (filled / quadArea(quad) < 0.8) return null; // not a four-sided shape

    // Order clockwise from the top-left.
    const cx = quad.reduce((a, p) => a + p[0], 0) / 4, cy = quad.reduce((a, p) => a + p[1], 0) / 4;
    quad.sort((p, q) => Math.atan2(p[1] - cy, p[0] - cx) - Math.atan2(q[1] - cy, q[0] - cx));
    const start = quad.reduce((bi, p, i) => (p[0] + p[1] < quad[bi][0] + quad[bi][1] ? i : bi), 0);
    quad = [...quad.slice(start), ...quad.slice(0, start)];

    // The paper may run off the photo (a full-page invoice). Every side that's inside the photo must be a
    // clear paper edge: brighter just inside than just outside. Light and shadow on a pale counter isn't.
    const at = (x, y) => lum[Math.min(h - 1, Math.max(0, Math.round(y))) * w + Math.min(w - 1, Math.max(0, Math.round(x)))];
    const onBorder = ([x, y]) => [x < 3, x > w - 3, y < 3, y > h - 3];
    let realSides = 0;
    for (let i = 0; i < 4; i++) {
      const p = quad[i], q = quad[(i + 1) % 4], bp = onBorder(p), bq = onBorder(q);
      if (bp.some((b, k) => b && bq[k])) continue; // this side is the photo's own edge
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      let nx = (q[1] - p[1]) / len, ny = -(q[0] - p[0]) / len; // normal, turned to point away from the middle
      const mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2;
      if (nx * (mx - cx) + ny * (my - cy) < 0) { nx = -nx; ny = -ny; }
      const diffs = [];
      for (let t = 0.15; t <= 0.85; t += 0.05) {
        const x = p[0] + (q[0] - p[0]) * t, y = p[1] + (q[1] - p[1]) * t;
        diffs.push(at(x - nx * 3, y - ny * 3) - at(x + nx * 3, y + ny * 3));
      }
      diffs.sort((a, b) => a - b);
      if (diffs[diffs.length >> 1] < 20) return null; // soft or missing edge: not sure it's paper
      realSides++;
    }
    if (!realSides) return null; // the paper fills the photo: nothing to cut away

    // Push out by under a pixel so the paper's edge isn't cut, without bringing back the table.
    return quad.map(([x, y]) => {
      const d = Math.hypot(x - cx, y - cy) || 1, k = (d + 0.5) / d;
      return [Math.max(0, cx + (x - cx) * k), Math.max(0, cy + (y - cy) * k)];
    });
  }
}
// Grow (or shrink) the light areas of a mask by r pixels.
function morph(m, w, h, r, grow) {
  const tmp = new Uint8Array(m.length), out = new Uint8Array(m.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = grow ? 0 : 1;
    for (let k = -r; k <= r; k++) { const s = m[y * w + Math.min(w - 1, Math.max(0, x + k))]; v = grow ? v | s : v & s; }
    tmp[y * w + x] = v;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = grow ? 0 : 1;
    for (let k = -r; k <= r; k++) { const s = tmp[Math.min(h - 1, Math.max(0, y + k)) * w + x]; v = grow ? v | s : v & s; }
    out[y * w + x] = v;
  }
  return out;
}
function quadArea(q) {
  let a = 0;
  for (let i = 0; i < 4; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % 4]; a += x1 * y2 - x2 * y1; }
  return Math.abs(a) / 2;
}
// Cut out the four-cornered area of a canvas and straighten it into a rectangle.
function warpQuad(src, quad, maxSide = 1800) {
  const [tl, tr, br, bl] = quad, dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  let W = Math.max(dist(tl, tr), dist(bl, br)), H = Math.max(dist(tl, bl), dist(tr, br));
  const k = Math.min(1, maxSide / Math.max(W, H));
  W = Math.max(1, Math.round(W * k)); H = Math.max(1, Math.round(H * k));
  const sw = src.width, sh = src.height, sd = src.getContext("2d").getImageData(0, 0, sw, sh).data;
  const out = document.createElement("canvas");
  out.width = W; out.height = H;
  const octx = out.getContext("2d"), od = octx.createImageData(W, H), o = od.data;
  // Map the unit square onto the corners (Heckbert's square-to-quad formula).
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad;
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3, dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  const den = dx1 * dy2 - dx2 * dy1 || 1e-9;
  const g = (dx3 * dy2 - dx2 * dy3) / den, hh = (dx1 * dy3 - dx3 * dy1) / den;
  const a = x1 - x0 + g * x1, b = x3 - x0 + hh * x3, d = y1 - y0 + g * y1, e = y3 - y0 + hh * y3;
  for (let j = 0; j < H; j++) {
    const v = (j + 0.5) / H;
    for (let i = 0; i < W; i++) {
      const u = (i + 0.5) / W, z = g * u + hh * v + 1;
      const x = Math.min(sw - 1, Math.max(0, (a * u + b * v + x0) / z - 0.5));
      const y = Math.min(sh - 1, Math.max(0, (d * u + e * v + y0) / z - 0.5));
      const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, xj = Math.min(sw - 1, xi + 1), yj = Math.min(sh - 1, yi + 1);
      const p00 = (yi * sw + xi) * 4, p10 = (yi * sw + xj) * 4, p01 = (yj * sw + xi) * 4, p11 = (yj * sw + xj) * 4, q = (j * W + i) * 4;
      for (let ch = 0; ch < 3; ch++) {
        o[q + ch] = (sd[p00 + ch] * (1 - fx) + sd[p10 + ch] * fx) * (1 - fy) + (sd[p01 + ch] * (1 - fx) + sd[p11 + ch] * fx) * fy;
      }
      o[q + 3] = 255;
    }
  }
  octx.putImageData(od, 0, 0);
  return out;
}
// (Re)build the saved copies of a new photo from its cut-out (or the whole photo when there's no cut-out).
async function buildPhoto(p) {
  p.paper = p.quad ? warpQuad(p.source, p.quad) : p.source;
  const big = resizeCanvas(p.paper, 1000);
  Object.assign(p, { display: big.toDataURL("image/jpeg", 0.75), thumb: resize(p.paper, 600, 0.6), blob: await toBlob(big, 0.8) });
  $("preview").src = p.display;
  $("preview").hidden = false;
  $("cropBtn").hidden = false;
  $("cropBtn").textContent = p.quad ? "✂️ Adjust crop" : "✂️ Crop to receipt";
}

// Crop screen: drag the four corners onto the receipt's edges.
let crop = null;
function openCropper() {
  const p = pendingPhoto;
  if (!p) return;
  $("cropper").hidden = false;
  const stage = $("cropStage"), cv = $("cropCanvas"), dpr = window.devicePixelRatio || 1;
  const s = Math.min((stage.clientWidth - 32) / p.source.width, (stage.clientHeight - 32) / p.source.height);
  cv.style.width = `${p.source.width * s}px`;
  cv.style.height = `${p.source.height * s}px`;
  cv.width = Math.round(p.source.width * s * dpr);
  cv.height = Math.round(p.source.height * s * dpr);
  const W = p.source.width, H = p.source.height, m = 0.08;
  const quad = p.quad ?? [[W * m, H * m], [W * (1 - m), H * m], [W * (1 - m), H * (1 - m)], [W * m, H * (1 - m)]];
  crop = { quad: quad.map((pt) => [...pt]), s, dpr, drag: -1 };
  drawCrop();
}
function drawCrop() {
  const p = pendingPhoto, cv = $("cropCanvas"), ctx = cv.getContext("2d"), { quad, s, dpr } = crop;
  ctx.setTransform(s * dpr, 0, 0, s * dpr, 0, 0);
  ctx.drawImage(p.source, 0, 0);
  ctx.beginPath();
  ctx.rect(0, 0, p.source.width, p.source.height);
  quad.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.fillStyle = "rgba(0,0,0,.55)";
  ctx.fill("evenodd");
  ctx.beginPath();
  quad.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.lineWidth = 2.5 / s;
  ctx.strokeStyle = "#fb923c";
  ctx.stroke();
  for (const [x, y] of quad) {
    ctx.beginPath();
    ctx.arc(x, y, 13 / s, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(255,255,255,.9)";
    ctx.fill();
    ctx.stroke();
  }
}
function cropPoint(e) {
  const r = $("cropCanvas").getBoundingClientRect();
  return [(e.clientX - r.left) / crop.s, (e.clientY - r.top) / crop.s];
}
$("cropCanvas").addEventListener("pointerdown", (e) => {
  const [x, y] = cropPoint(e);
  let best = -1, bestD = 44 / crop.s; // finger-sized grab area
  crop.quad.forEach(([qx, qy], i) => { const d = Math.hypot(qx - x, qy - y); if (d < bestD) { bestD = d; best = i; } });
  crop.drag = best;
  if (best >= 0) $("cropCanvas").setPointerCapture(e.pointerId);
});
$("cropCanvas").addEventListener("pointermove", (e) => {
  if (!crop || crop.drag < 0) return;
  const [x, y] = cropPoint(e), src = pendingPhoto.source;
  crop.quad[crop.drag] = [Math.min(src.width, Math.max(0, x)), Math.min(src.height, Math.max(0, y))];
  drawCrop();
});
const endDrag = () => { if (crop) crop.drag = -1; };
$("cropCanvas").addEventListener("pointerup", endDrag);
$("cropCanvas").addEventListener("pointercancel", endDrag);
async function closeCropper(quad) {
  $("cropper").hidden = true;
  if (quad !== undefined && pendingPhoto) { pendingPhoto.quad = quad; await buildPhoto(pendingPhoto); }
  crop = null;
}
$("cropBtn").addEventListener("click", openCropper);
$("cropDone").addEventListener("click", () => closeCropper(quadArea(crop.quad) > 100 ? crop.quad : null));
$("cropWhole").addEventListener("click", () => closeCropper(null));
$("cropCancel").addEventListener("click", () => closeCropper());

async function handlePhoto(file) {
  if (!file) return;
  try {
    const img = await loadImage(file);
    const source = resizeCanvas(img, 2000);
    let quad = null;
    try { quad = findReceipt(source); } catch (e) { console.warn("Couldn't find the receipt edges", e); }
    pendingPhoto = { source, quad };
    await buildPhoto(pendingPhoto);
    const paper = pendingPhoto.paper; // Claude / OCR read just the receipt
    let data;
    if (IN_ARTIFACT) {
      data = await readWithClaudeHere(await toBlob(resizeCanvas(paper, 1800), 0.9));
    } else {
      const scanCopy = resize(paper, 1800, 0.9); // higher-res copy for reading
      const key = savedKey();
      data = key ? await readWithClaude(scanCopy, key) : await readWithOCR(scanCopy);
    }
    applyExtracted(data);
  } catch (err) {
    console.error(err);
    setStatus(`Couldn't read the receipt automatically (${err.message}). Fill in the fields below.`, true);
  }
}

// Keep the new photo with the receipt: an artifact asset when possible, else a small inline copy.
async function attachPhoto(r, photo) {
  const oldAsset = r.imageId;
  if (cloud && cap.assets) {
    try {
      const up = await cap.assets.upload(photo.blob, { type: "image/jpeg" });
      r.imageId = up.id;
      r.image = null;
      if (oldAsset) cap.assets.delete(oldAsset).catch(() => {});
      return;
    } catch (e) {
      console.warn("Photo upload failed", e);
    }
  }
  r.imageId = null;
  r.image = cloud ? photo.thumb : photo.display; // keep artifact documents well under their size limit
}
$("cameraInput").addEventListener("change", (e) => { handlePhoto(e.target.files[0]); e.target.value = ""; });
$("fileInput").addEventListener("change", (e) => { handlePhoto(e.target.files[0]); e.target.value = ""; });

function applyExtracted(d) {
  const filled = [];
  if (d.store) { $("fStore").value = canonicalStore(matchKnownStore(d.store)); filled.push("store"); }
  if (d.total != null && !isNaN(d.total)) { $("fTotal").value = Number(d.total).toFixed(2); filled.push("total"); }
  if (d.date && /^\d{4}-\d{2}-\d{2}$/.test(d.date)) { $("fDate").value = d.date; filled.push("date"); }
  if (d.parts) { $("fParts").value = d.parts; filled.push("parts"); }
  if (d.part_numbers) { $("fPartNo").value = d.part_numbers.toUpperCase(); filled.push("part number"); }
  if (d.core_charge > 0) { $("fCore").value = Number(d.core_charge).toFixed(2); filled.push("core charge"); }
  setStatus(filled.length
    ? `Filled in ${filled.join(", ")}. Double-check, then tap Save.`
    : "Couldn't find the details on this receipt. Fill them in below.", !filled.length);
}

// Reuse an existing store name if the scanned one is close (e.g. "AUTOZONE #1234" → "AutoZone").
function matchKnownStore(name) {
  const clean = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  const known = [...new Set(receipts.map((r) => r.store))];
  return known.find((k) => { const kc = k.toLowerCase().replace(/[^a-z0-9]/g, ""); return kc && (clean.includes(kc) || kc.includes(clean)); }) ?? name;
}

// ---------- Reading: on-device OCR (free, no key) ----------
const KNOWN_STORES = [
  ["autozone", "AutoZone"], ["o'reilly", "O'Reilly Auto Parts"], ["oreilly", "O'Reilly Auto Parts"], ["napa", "NAPA Auto Parts"],
  ["advance auto", "Advance Auto Parts"], ["pep boys", "Pep Boys"], ["carquest", "Carquest"], ["rockauto", "RockAuto"],
  ["harbor freight", "Harbor Freight"], ["home depot", "The Home Depot"], ["lowe's", "Lowe's"], ["lowes", "Lowe's"],
  ["walmart", "Walmart"], ["amazon", "Amazon"], ["summit racing", "Summit Racing"], ["jegs", "JEGS"], ["ebay", "eBay"],
  ["tractor supply", "Tractor Supply"], ["fleet farm", "Fleet Farm"], ["costco", "Costco"], ["target", "Target"],
];
let tesseractLoad;
async function readWithOCR(dataUrl) {
  setStatus("Loading text reader…");
  tesseractLoad ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
    s.onload = () => resolve(window.Tesseract);
    s.onerror = () => { tesseractLoad = null; reject(new Error("text reader needs an internet connection")); };
    document.head.appendChild(s);
  });
  const Tesseract = await tesseractLoad;
  setStatus("Reading receipt…");
  const { data } = await Tesseract.recognize(dataUrl, "eng", {
    logger: (m) => m.status === "recognizing text" && setStatus(`Reading receipt… ${Math.round(m.progress * 100)}%`),
  });
  return parseReceiptText(data.text);
}

function parseReceiptText(text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const lower = text.toLowerCase();
  const amountRe = /\$?\s*(\d{1,5}(?:,\d{3})*[.,]\d{2})\b/g;
  const toNum = (s) => parseFloat(s.replace(/[$\s]/g, "").replace(/,(\d{2})$/, ".$1").replace(/,/g, ""));

  // Store
  let store = KNOWN_STORES.find(([k]) => lower.includes(k))?.[1];
  if (!store) {
    store = lines.slice(0, 6).find((l) => /[a-z]{3,}/i.test(l) && !/receipt|welcome|thank|store\s*#|tel|phone|www|\d{3}[-.)\s]\d{3}/i.test(l));
    if (store) store = store.replace(/[^a-z0-9&' .-]/gi, "").trim();
  }

  // Total: prefer a "total" line that isn't subtotal/tax/savings; else the largest amount on the receipt.
  let total = null;
  const totalLines = lines.filter((l) => /total|amount due|balance due|grand/i.test(l) && !/sub\s*-?\s*total|tax|sav|discount|items?/i.test(l));
  for (const l of totalLines.reverse()) {
    const m = [...l.matchAll(amountRe)];
    if (m.length) { total = toNum(m[m.length - 1][1]); break; }
  }
  if (total == null) {
    const all = [...text.matchAll(amountRe)].map((m) => toNum(m[1])).filter((n) => n > 0 && n < 100000);
    if (all.length) total = Math.max(...all);
  }

  // Date
  let date = null;
  const m1 = text.match(/\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})\b/);
  const m2 = text.match(/\b(20\d{2})[\/-](\d{1,2})[\/-](\d{1,2})\b/);
  if (m2) date = `${m2[1]}-${m2[2].padStart(2, "0")}-${m2[3].padStart(2, "0")}`;
  else if (m1) {
    let y = m1[3]; if (y.length === 2) y = "20" + y;
    const mo = +m1[1], d = +m1[2];
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) date = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  if (date && (isNaN(new Date(date)) || new Date(date) > new Date(Date.now() + 864e5))) date = null;

  // Core charge: a line mentioning "core" with an amount (but not a core refund/return).
  let core_charge = null;
  const coreLine = lines.find((l) => /\bcore\b/i.test(l) && !/refund|credit|return/i.test(l) && /\d[.,]\d{2}/.test(l));
  if (coreLine) { const m = [...coreLine.matchAll(amountRe)]; if (m.length) core_charge = toNum(m[m.length - 1][1]); }
  if (core_charge != null && total != null && core_charge >= total) core_charge = null;

  return { store, total, date, parts: null, core_charge };
}

// ---------- Reading: Claude (optional, much more accurate) ----------
const RECEIPT_SCHEMA = {
  type: "object",
  properties: {
    store: { type: ["string", "null"], description: "Business name where the parts were bought, cleaned up (e.g. 'AutoZone', not 'AUTOZONE #4521')" },
    total: { type: ["number", "null"], description: "Final amount paid including tax, in dollars" },
    date: { type: ["string", "null"], description: "Purchase date as YYYY-MM-DD" },
    parts: { type: ["string", "null"], description: "Short comma-separated list of the parts purchased, in plain words (e.g. 'Brake pads, rotors, brake fluid')" },
    part_numbers: { type: ["string", "null"], description: "Manufacturer/store part numbers (SKUs) printed for each part, comma-separated, in the same order as the parts list; null if none are printed" },
    core_charge: { type: ["number", "null"], description: "Total refundable core charge/deposit on the receipt in dollars, or null if there is none" },
  },
  required: ["store", "total", "date", "parts", "part_numbers", "core_charge"],
  additionalProperties: false,
};
let anthropicLoad;
async function readWithClaude(dataUrl, apiKey) {
  setStatus("Reading receipt with Claude…");
  anthropicLoad ??= import("https://esm.sh/@anthropic-ai/sdk");
  const { default: Anthropic } = await anthropicLoad;
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const response = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 2000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema: RECEIPT_SCHEMA } },
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: dataUrl.split(",")[1] } },
        { type: "text", text: "This is a receipt for vehicle/equipment parts. Extract the store name, the final total paid, the purchase date, a short list of the parts bought, their part numbers, and any core charge (refundable deposit on the old part). Use null for anything you can't read." },
      ],
    }],
  });
  if (response.stop_reason === "refusal") throw new Error("Claude declined to read this image");
  const text = response.content.find((b) => b.type === "text")?.text;
  if (!text) throw new Error("no answer from Claude");
  return JSON.parse(text);
}

// In the claude.ai artifact: Claude reads the photo on the viewer's own Claude account (no API key).
const SAMPLE_ERRORS = {
  not_granted: "you chose not to let this page use Claude",
  sampling_disabled: "Claude isn't available on this account",
  images_unavailable: "photo reading isn't available here",
  rate_limited: "Claude is busy or you've hit your usage limit, try again later",
  image_rejected: "that image couldn't be read, try another photo",
  refused: "Claude couldn't read this photo",
  invalid_json: "Claude's answer was unclear, try again",
};
async function readWithClaudeHere(blob) {
  if (!cap.sample) throw new Error("reading receipts isn't available here");
  setStatus("Reading receipt with Claude… (the first time, Claude asks to allow this)");
  const fields = Object.entries(RECEIPT_SCHEMA.properties).map(([k, v]) => `- ${k}: ${v.description}`).join("\n");
  try {
    return await cap.sample.json(
      "The image is a photo of a receipt for vehicle or equipment parts. Read it and reply with only one JSON object " +
      "with exactly these keys (use null for anything you can't read):\n" + fields +
      '\nExample: {"store":"AutoZone","total":96.29,"date":"2026-11-25","parts":"Brake caliper","part_numbers":"C1234","core_charge":25}',
      { images: [blob] },
    );
  } catch (e) {
    throw new Error(SAMPLE_ERRORS[e?.code] || "Claude couldn't read it right now");
  }
}

// ---------- Settings ----------
function loadKeyUI() {
  if (IN_ARTIFACT) return;
  const k = savedKey();
  $("apiKey").value = "";
  $("keyStatus").textContent = k ? `Using Claude to read receipts (key ending …${k.slice(-4)}).` : "Using free on-device text reading.";
}
$("saveKeyBtn").addEventListener("click", () => {
  const v = $("apiKey").value.trim();
  if (v) localStorage.setItem("claudeKey", v);
  loadKeyUI();
});
$("clearKeyBtn").addEventListener("click", () => { localStorage.removeItem("claudeKey"); loadKeyUI(); });

// ---------- CSV export / import ----------
const COLS = ["date", "store", "total", "parts", "partNumber", "vehicle", "notes", "coreCharge", "coreReturned", "partsRefunded", "net"];
const csvCell = (v) => /[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? "");
const csvRow = (r) => ({
  ...r,
  coreCharge: r.coreCharge || "",
  coreReturned: coreReturn(r)?.date ?? "",
  partsRefunded: round2(returnsOf(r).filter((x) => x.type === "part").reduce((a, x) => a + x.amount, 0)) || "",
  net: net(r),
});
$("exportBtn").addEventListener("click", async () => {
  const rows = [COLS.join(","), ...[...receipts].sort((a, b) => a.date.localeCompare(b.date)).map((r) => { const x = csvRow(r); return COLS.map((c) => csvCell(x[c])).join(","); })];
  const csv = rows.join("\n"), filename = `parts-receipts-${todayISO()}.csv`;
  if (IN_ARTIFACT) {
    if (!cap.downloads) return toast("Saving files isn't available here. Open the artifact in a browser to export.");
    try { await cap.downloads.save({ filename, data: csv }); }
    catch (err) { if (err?.code !== "declined") toast(err?.code === "host_unavailable" ? "This app can't save files. Open the artifact in a browser to export." : "Couldn't save the file. Try again."); }
    return;
  }
  const blob = new Blob([csv], { type: "text/csv" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: filename });
  a.click();
});
function parseCSV(text) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}
$("importInput").addEventListener("change", async (e) => {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  const [header, ...rows] = parseCSV(await file.text());
  const idx = Object.fromEntries(COLS.map((c) => [c, header.indexOf(c)]));
  let n = 0;
  for (const row of rows) {
    const total = parseFloat(row[idx.total]);
    if (!row[idx.store] || isNaN(total)) continue;
    const date = row[idx.date] || todayISO();
    const coreCharge = round2(parseFloat(row[idx.coreCharge]) || 0);
    const partsRefunded = round2(parseFloat(row[idx.partsRefunded]) || 0);
    const coreDate = row[idx.coreReturned];
    const returns = [];
    if (partsRefunded > 0) returns.push({ id: crypto.randomUUID(), type: "part", amount: partsRefunded, date, note: "Part returned" });
    if (coreCharge > 0 && coreDate) returns.push({ id: crypto.randomUUID(), type: "core", amount: coreCharge, date: coreDate, note: "Core returned" });
    await putReceipt({
      id: crypto.randomUUID(), created: Date.now(), image: null,
      date, store: canonicalStore(normStore(row[idx.store])), total, coreCharge, returns,
      parts: row[idx.parts] ?? "", partNumber: (row[idx.partNumber] ?? "").toUpperCase(), vehicle: row[idx.vehicle] ?? "", notes: row[idx.notes] ?? "",
    });
    n++;
  }
  await refresh();
  toast(`Imported ${n} receipt${n === 1 ? "" : "s"}.`);
});

// ---------- Boot ----------
// Fix store names saved before auto-correct existed (e.g. "Autozone" → "AutoZone"). Runs once per load.
async function fixStoreNames() {
  for (const r of receipts) {
    const fixed = canonicalStore(r.store);
    if (fixed !== r.store) { r.store = fixed; await putReceipt(r); }
  }
}
(async () => {
  if (IN_ARTIFACT) {
    // Artifact: no API key or offline install; receipts live in the Claude account.
    $("keyCard").hidden = true;
    $("artifactNote").hidden = false;
    $("dataNote").textContent = "Your receipts are saved to your Claude account in this artifact, so they show up wherever you open it. Export a CSV backup now and then.";
    setStoreNote("Loading your receipts…");
    await refresh(); // draw the empty page while the store answers
    await initArtifact();
  } else {
    if ("serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("sw.js");
    if (navigator.storage?.persist) navigator.storage.persist();
  }
  await refresh();
  await fixStoreNames();
})();
