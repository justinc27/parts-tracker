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
$("editForm").addEventListener("submit", async (e) => {
  e.preventDefault();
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
  const saveBtn = e.submitter;
  if (saveBtn) saveBtn.disabled = true;
  try {
    if (pendingPhoto) await attachPhoto(r, pendingPhoto);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
  // Known suppliers get their proper name; otherwise match the casing of a store you've used before
  // so "joe's garage" and "Joe's Garage" group together.
  r.store = canonicalStore(r.store);
  const existing = receipts.find((x) => x.store.toLowerCase() === r.store.toLowerCase());
  if (existing && !COMMON_SUPPLIERS.includes(r.store)) r.store = existing.store;
  await putReceipt(r);
  await refresh();
  show("dashboard");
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

async function handlePhoto(file) {
  if (!file) return;
  try {
    const img = await loadImage(file);
    const big = resizeCanvas(img, 1000);
    pendingPhoto = { display: big.toDataURL("image/jpeg", 0.75), thumb: resize(img, 600, 0.6), blob: await toBlob(big, 0.8) };
    $("preview").src = pendingPhoto.display;
    $("preview").hidden = false;
    let data;
    if (IN_ARTIFACT) {
      data = await readWithClaudeHere(await toBlob(resizeCanvas(img, 1800), 0.9));
    } else {
      const scanCopy = resize(img, 1800, 0.9); // higher-res copy for reading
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
