/* =====================================================================
   Správa cien – úprava cenníka menu, záloh a donášky (len vlastník)
   ===================================================================== */

import { getFirebaseServices, resolveServerRole } from "./firebase-config.js?v=48";
import {
  priceKeyFor,
  getDefaultPricesSnapshot,
  applyPriceOverrides,
  syncPriceCatalog,
  ensurePriceCatalogSynced
} from "./prices-sync.js?v=41";
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  doc,
  onSnapshot,
  setDoc,
  deleteDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) =>
  String(s).replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const eur = (n) => Number(n).toFixed(2).replace(".", ",") + " €";
const norm = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

const { configured, auth, db } = getFirebaseServices();
const defaults = getDefaultPricesSnapshot();

const MAX_LOGIN_FAILS = 5;
const LOGIN_COOLDOWN_MS = 60000;
let failedAttempts = 0;
let lockUntil = 0;

let activeCat = "all";
let searchQuery = "";
let unsubPrices = null;
let hasUnsaved = false;
let isBusy = false;

// Pracovná kópia editovaných cien (naplnená z defaults + Firestore settings/prices)
let draft = createDraftFrom(null);

function createDraftFrom(remote) {
  const items = { ...defaults.items };
  const deposits = { ...defaults.deposits };
  const delivery = {};
  const soldOut = {};
  defaults.delivery.forEach((z, idx) => {
    delivery[String(idx)] = Number(z.fee || 0);
  });

  let burgerMenuExtra = defaults.burgerMenuExtra;

  if (remote && typeof remote === "object") {
    if (typeof remote.burgerMenuExtra === "number" && Number.isFinite(remote.burgerMenuExtra) && remote.burgerMenuExtra >= 0) {
      burgerMenuExtra = Number(remote.burgerMenuExtra.toFixed(2));
    }
    if (remote.items && typeof remote.items === "object") {
      Object.keys(items).forEach((k) => {
        const v = remote.items[k];
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
          items[k] = Number(v.toFixed(2));
        }
      });
    }
    if (remote.deposits && typeof remote.deposits === "object") {
      Object.keys(deposits).forEach((k) => {
        const v = remote.deposits[k];
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
          deposits[k] = Number(v.toFixed(2));
        }
      });
    }
    if (remote.delivery && typeof remote.delivery === "object") {
      Object.keys(delivery).forEach((idx) => {
        const v = remote.delivery[idx];
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
          delivery[idx] = Number(v.toFixed(2));
        }
      });
    }
    if (remote.soldOut && typeof remote.soldOut === "object") {
      Object.keys(items).forEach((k) => {
        if (remote.soldOut[k] === true) {
          soldOut[k] = true;
        }
      });
    }
  }

  return { burgerMenuExtra, items, deposits, delivery, soldOut };
}

function showViewMode(mode) {
  $("#loginView").hidden = mode !== "login";
  $("#forbiddenView").hidden = mode !== "forbidden";
  $("#pricesView").hidden = mode !== "prices";
}

function showBanner(msg, type = "ok") {
  const el = $("#pricesBanner");
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    return;
  }
  el.textContent = msg;
  el.className = `pbanner ${type === "err" ? "pbanner--err" : "pbanner--ok"}`;
  el.hidden = false;
}

function updateSaveState() {
  const btn = $("#savePricesBtn");
  if (btn) btn.disabled = isBusy || !hasUnsaved;
  const resetBtn = $("#resetPricesBtn");
  if (resetBtn) resetBtn.disabled = isBusy;
}

function fmtInputNum(n) {
  return Number(n || 0).toFixed(2);
}

function priceChanged(a, b) {
  return Math.abs(Number(a || 0) - Number(b || 0)) > 0.001;
}

function renderRowItem({ key, name, meta, priceVal, defaultVal, depositVal = null, defaultDeposit = null, isSoldOut = false }) {
  const dirty =
    priceChanged(priceVal, defaultVal) ||
    (depositVal !== null && priceChanged(depositVal, defaultDeposit));

  const depositField =
    depositVal !== null
      ? `<label class="pfield">
           <span>Záloha</span>
           <div class="pinput-wrap">
             <input type="number" inputmode="decimal" step="0.01" min="0" max="50" class="pinput" data-pkind="deposit" data-pkey="${esc(key)}" value="${fmtInputNum(depositVal)}">
             <span class="pinput-unit" aria-hidden="true">€</span>
           </div>
         </label>`
      : "";

  const resetPill = dirty
    ? `<span class="ptag ptag--changed">Zmenené (pôv. ${eur(defaultVal)})</span>`
    : "";
  const soldOutPill = isSoldOut
    ? `<span class="ptag ptag--soldout">Vypredané</span>`
    : "";

  return `<div class="prow${dirty ? " is-changed" : ""}${isSoldOut ? " is-soldout" : ""}" data-row-key="${esc(key)}">
    <div class="prow__info">
      <div class="prow__name">${esc(name)} ${soldOutPill} ${resetPill}</div>
      ${meta ? `<div class="prow__meta">${esc(meta)}</div>` : ""}
    </div>
    <div class="prow__inputs">
      <div class="pfield pfield--avail">
        <span>Dostupnosť</span>
        <button type="button" class="psoldout-btn${isSoldOut ? " is-soldout" : ""}" data-ptoggle="soldout" data-pkey="${esc(key)}" aria-pressed="${isSoldOut ? "true" : "false"}">
          ${isSoldOut ? "Vypredané" : "Dostupné"}
        </button>
      </div>
      ${depositField}
      <label class="pfield">
        <span>Cena</span>
        <div class="pinput-wrap">
          <input type="number" inputmode="decimal" step="0.01" min="0" max="500" class="pinput" data-pkind="item" data-pkey="${esc(key)}" value="${fmtInputNum(priceVal)}">
          <span class="pinput-unit" aria-hidden="true">€</span>
        </div>
      </label>
    </div>
  </div>`;
}

function getCategoryItemKeys(catKey) {
  if (typeof MENU === "undefined") return [];
  return (MENU[catKey]?.items || []).map((it) => priceKeyFor(catKey, it));
}

function isCategoryAllSoldOut(catKey) {
  const keys = getCategoryItemKeys(catKey);
  return keys.length > 0 && keys.every((k) => draft.soldOut?.[k] === true);
}

function updateBulkSoldOutButtons() {
  const burgersBtn = $("#toggleAllBurgersBtn");
  const burgersSub = $("#toggleAllBurgersSub");
  if (burgersBtn && burgersSub) {
    const allOut = isCategoryAllSoldOut("burger");
    burgersBtn.classList.toggle("is-soldout", allOut);
    burgersBtn.setAttribute("aria-pressed", String(allOut));
    burgersSub.textContent = allOut
      ? "Všetky burgre vypredané · kliknutím obnoviť"
      : "Vypredať všetky burgre";
  }

  const pizzasBtn = $("#toggleAllPizzasBtn");
  const pizzasSub = $("#toggleAllPizzasSub");
  if (pizzasBtn && pizzasSub) {
    const allOut = isCategoryAllSoldOut("pizza");
    pizzasBtn.classList.toggle("is-soldout", allOut);
    pizzasBtn.setAttribute("aria-pressed", String(allOut));
    pizzasSub.textContent = allOut
      ? "Všetky pizze vypredané · kliknutím obnoviť"
      : "Vypredať všetky pizze";
  }
}

function updateSoldOutFilterLabel() {
  const pill = document.querySelector('#pricesCatFilters [data-pcat="soldout"]');
  if (!pill) return;
  const count = Object.keys(draft.soldOut || {}).filter((k) => draft.soldOut[k] === true).length;
  pill.textContent = count > 0 ? `Vypredané (${count})` : "Vypredané";
}

function renderPrices() {
  const container = $("#pricesContainer");
  if (!container || typeof MENU === "undefined") return;
  updateSoldOutFilterLabel();
  updateBulkSoldOutButtons();
  const q = norm(searchQuery.trim());
  const matches = (txt) => !q || norm(txt).includes(q);
  const onlySoldOut = activeCat === "soldout";
  const showCat = (k) => activeCat === "all" || activeCat === k || (onlySoldOut && k !== "delivery");
  const isItemSoldOut = (k) => Boolean(draft.soldOut?.[k]);
  const passesSoldOutFilter = (k) => !onlySoldOut || isItemSoldOut(k);
  const sections = [];

  if (showCat("burger")) {
    const rows = [];
    if (!onlySoldOut && matches("Príplatok za Burger menu hranolky cibuľové krúžky omáčka")) {
      const extraDirty = priceChanged(draft.burgerMenuExtra, defaults.burgerMenuExtra);
      rows.push(`<div class="prow prow--accent${extraDirty ? " is-changed" : ""}">
        <div class="prow__info">
          <div class="prow__name">Príplatok za Burger menu ${extraDirty ? `<span class="ptag ptag--changed">Zmenené (pôv. ${eur(defaults.burgerMenuExtra)})</span>` : ""}</div>
          <div class="prow__meta">Pripočíta sa k cene burgra pri objednávke „Ako menu“</div>
        </div>
        <div class="prow__inputs">
          <label class="pfield">
            <span>Príplatok</span>
            <div class="pinput-wrap">
              <input type="number" inputmode="decimal" step="0.10" min="0" max="50" class="pinput" data-pkind="menuExtra" value="${fmtInputNum(draft.burgerMenuExtra)}">
              <span class="pinput-unit" aria-hidden="true">€</span>
            </div>
          </label>
        </div>
      </div>`);
    }
    (MENU.burger?.items || []).forEach((it) => {
      if (!matches(`${it.name} ${it.desc || ""}`)) return;
      const key = priceKeyFor("burger", it);
      if (!passesSoldOutFilter(key)) return;
      rows.push(
        renderRowItem({
          key,
          name: it.name,
          meta: it.desc || "",
          priceVal: draft.items[key],
          defaultVal: defaults.items[key],
          isSoldOut: isItemSoldOut(key)
        })
      );
    });
    if (rows.length) {
      sections.push(`<section class="psec"><h2 class="psec__title">Burgre</h2><div class="psec__list">${rows.join("")}</div></section>`);
    }
  }

  if (showCat("pizza")) {
    const rows = (MENU.pizza?.items || [])
      .filter((it) => matches(`${it.name} ${it.desc || ""}`) && passesSoldOutFilter(priceKeyFor("pizza", it)))
      .map((it) => {
        const key = priceKeyFor("pizza", it);
        return renderRowItem({
          key,
          name: it.name,
          meta: it.desc || "",
          priceVal: draft.items[key],
          defaultVal: defaults.items[key],
          isSoldOut: isItemSoldOut(key)
        });
      });
    if (rows.length) {
      sections.push(`<section class="psec"><h2 class="psec__title">Pizza</h2><div class="psec__list">${rows.join("")}</div></section>`);
    }
  }

  if (showCat("minutky")) {
    const rows = (MENU.minutky?.items || [])
      .filter((it) => matches(`${it.name} ${it.desc || ""}`) && passesSoldOutFilter(priceKeyFor("minutky", it)))
      .map((it) => {
        const key = priceKeyFor("minutky", it);
        return renderRowItem({
          key,
          name: it.name,
          meta: it.desc || "",
          priceVal: draft.items[key],
          defaultVal: defaults.items[key],
          isSoldOut: isItemSoldOut(key)
        });
      });
    if (rows.length) {
      sections.push(`<section class="psec"><h2 class="psec__title">Minútky</h2><div class="psec__list">${rows.join("")}</div></section>`);
    }
  }

  if (showCat("napoje")) {
    const rows = (MENU.napoje?.items || [])
      .filter((it) => matches(`${it.name} ${it.desc || ""}`) && passesSoldOutFilter(priceKeyFor("napoje", it)))
      .map((it) => {
        const key = priceKeyFor("napoje", it);
        return renderRowItem({
          key,
          name: it.name,
          meta: it.desc || "",
          priceVal: draft.items[key],
          defaultVal: defaults.items[key],
          depositVal: draft.deposits[key],
          defaultDeposit: defaults.deposits[key],
          isSoldOut: isItemSoldOut(key)
        });
      });
    if (rows.length) {
      sections.push(`<section class="psec"><h2 class="psec__title">Nápoje a zálohy</h2><div class="psec__list">${rows.join("")}</div></section>`);
    }
  }

  if (showCat("prilohy")) {
    const groupBlocks = (MENU.prilohy?.groups || [])
      .map((g) => {
        const rows = (g.items || [])
          .filter(
            (it) =>
              matches(`${g.name} ${it.name} ${it.desc || ""} ${(it.for || []).join(" ")}`) &&
              passesSoldOutFilter(priceKeyFor("prilohy", it, g.name))
          )
          .map((it) => {
            const key = priceKeyFor("prilohy", it, g.name);
            const targetBadge = Array.isArray(it.for) && it.for.length
              ? ` · pre: ${it.for.join(", ")}`
              : "";
            return renderRowItem({
              key,
              name: it.name,
              meta: `${it.desc || ""}${targetBadge}`.replace(/^ · /, ""),
              priceVal: draft.items[key],
              defaultVal: defaults.items[key],
              isSoldOut: isItemSoldOut(key)
            });
          });
        if (!rows.length) return "";
        return `<div class="psub">
          <h3 class="psub__title">${esc(g.name)}</h3>
          <div class="psec__list">${rows.join("")}</div>
        </div>`;
      })
      .filter(Boolean);

    if (groupBlocks.length) {
      sections.push(`<section class="psec"><h2 class="psec__title">Prílohy a omáčky</h2>${groupBlocks.join("")}</section>`);
    }
  }

  if (showCat("delivery") && typeof DELIVERY !== "undefined") {
    const rows = DELIVERY.map((z, idx) => {
      if (!matches(`${z.places} ${z.cond} ${z.label}`)) return "";
      const k = String(idx);
      const val = draft.delivery[k] ?? Number(z.fee || 0);
      const defFee = defaults.delivery[idx]?.fee ?? Number(z.fee || 0);
      const dirty = priceChanged(val, defFee);
      return `<div class="prow${dirty ? " is-changed" : ""}" data-row-key="delivery::${k}">
        <div class="prow__info">
          <div class="prow__name">${esc(z.places)} ${dirty ? `<span class="ptag ptag--changed">Zmenené (pôv. ${eur(defFee)})</span>` : ""}</div>
          <div class="prow__meta">${esc(z.cond)} (0,00 € = Zadarmo)</div>
        </div>
        <div class="prow__inputs">
          <label class="pfield">
            <span>Donáška</span>
            <div class="pinput-wrap">
              <input type="number" inputmode="decimal" step="0.50" min="0" max="50" class="pinput" data-pkind="delivery" data-pkey="${k}" value="${fmtInputNum(val)}">
              <span class="pinput-unit" aria-hidden="true">€</span>
            </div>
          </label>
        </div>
      </div>`;
    }).filter(Boolean);

    if (rows.length) {
      sections.push(`<section class="psec"><h2 class="psec__title">Donáškové zóny</h2><div class="psec__list">${rows.join("")}</div></section>`);
    }
  }

  container.innerHTML = sections.length
    ? sections.join("")
    : onlySoldOut && !q
      ? `<div class="empty-box"><strong>Žiadne vypredané položky</strong>Všetky jedlá, nápoje aj prílohy sú aktuálne dostupné na objednanie.</div>`
      : `<div class="empty-box"><strong>Žiadne položky nezodpovedajú hľadaniu</strong>Skúste upraviť filter alebo hľadaný výraz.</div>`;
}

function updateRowDirtyVisual(inputEl) {
  const kind = inputEl.dataset.pkind;
  const key = inputEl.dataset.pkey;
  const row = inputEl.closest(".prow");
  if (!row) return;

  let dirty = false;
  let orig = 0;
  if (kind === "menuExtra") {
    orig = defaults.burgerMenuExtra;
    dirty = priceChanged(draft.burgerMenuExtra, orig);
  } else if (kind === "delivery") {
    orig = defaults.delivery[Number(key)]?.fee ?? 0;
    dirty = priceChanged(draft.delivery[key], orig);
  } else if (kind === "item" || kind === "deposit") {
    orig = defaults.items[key];
    dirty =
      priceChanged(draft.items[key], defaults.items[key]) ||
      (key in defaults.deposits && priceChanged(draft.deposits[key], defaults.deposits[key]));
  }
  row.classList.toggle("is-changed", dirty);
}

async function savePrices() {
  if (!db || isBusy) return;
  isBusy = true;
  updateSaveState();
  showBanner("");
  const btn = $("#savePricesBtn");
  if (btn) btn.textContent = "Ukladám…";

  try {
    const items = {};
    Object.keys(draft.items).forEach((k) => {
      if (priceChanged(draft.items[k], defaults.items[k])) {
        items[k] = Number(Number(draft.items[k]).toFixed(2));
      }
    });

    const deposits = {};
    Object.keys(draft.deposits).forEach((k) => {
      if (priceChanged(draft.deposits[k], defaults.deposits[k])) {
        deposits[k] = Number(Number(draft.deposits[k]).toFixed(2));
      }
    });

    const delivery = {};
    Object.keys(draft.delivery).forEach((k) => {
      const defFee = defaults.delivery[Number(k)]?.fee ?? 0;
      if (priceChanged(draft.delivery[k], defFee)) {
        delivery[k] = Number(Number(draft.delivery[k]).toFixed(2));
      }
    });

    const soldOut = {};
    Object.keys(draft.soldOut || {}).forEach((k) => {
      if (draft.soldOut[k] === true) soldOut[k] = true;
    });

    const payload = {
      burgerMenuExtra: Number(Number(draft.burgerMenuExtra).toFixed(2)),
      items,
      deposits,
      delivery,
      soldOut,
      updatedAt: serverTimestamp()
    };

    await setDoc(doc(db, "settings", "prices"), payload);
    applyPriceOverrides(payload);
    await syncPriceCatalog(db);
    hasUnsaved = false;
    $("#pricesStatus").textContent = "Uložené · zmeny platia na webe";
    showBanner("Zmeny cien a dostupnosti boli uložené a okamžite platia na stránke.", "ok");
    renderPrices();
  } catch (err) {
    console.error("Chyba ukladania cien:", err);
    showBanner("Nepodarilo sa uložiť ceny. Skontrolujte pripojenie a Firestore pravidlá.", "err");
  } finally {
    isBusy = false;
    if (btn) btn.textContent = "Uložiť zmeny";
    updateSaveState();
  }
}

async function resetToDefaults() {
  if (!db || isBusy) return;
  isBusy = true;
  updateSaveState();
  showBanner("");

  try {
    await deleteDoc(doc(db, "settings", "prices"));
    applyPriceOverrides(null);
    await syncPriceCatalog(db);
    draft = createDraftFrom(null);
    hasUnsaved = false;
    $("#pricesStatus").textContent = "Obnovené pôvodné ceny";
    showBanner("Pôvodné ceny boli obnovené.", "ok");
    renderPrices();
  } catch (err) {
    console.error("Chyba obnovenia pôvodných cien:", err);
    showBanner("Nepodarilo sa obnoviť pôvodné ceny. Skontrolujte Firestore pravidlá.", "err");
  } finally {
    isBusy = false;
    updateSaveState();
  }
}

function subscribeRemotePrices() {
  if (!db) return;
  if (unsubPrices) {
    unsubPrices();
    unsubPrices = null;
  }
  unsubPrices = onSnapshot(
    doc(db, "settings", "prices"),
    (snap) => {
      if (hasUnsaved) return;
      const data = snap.exists() ? snap.data() : null;
      applyPriceOverrides(data);
      ensurePriceCatalogSynced(db);
      draft = createDraftFrom(data);
      const countOverrides =
        (data?.items ? Object.keys(data.items).length : 0) +
        (data?.deposits ? Object.keys(data.deposits).length : 0) +
        (data?.delivery ? Object.keys(data.delivery).length : 0) +
        (data && typeof data.burgerMenuExtra === "number" && priceChanged(data.burgerMenuExtra, defaults.burgerMenuExtra) ? 1 : 0);
      const soldOutCount = data?.soldOut && typeof data.soldOut === "object"
        ? Object.keys(data.soldOut).filter((k) => data.soldOut[k] === true).length
        : 0;
      if (countOverrides > 0 && soldOutCount > 0) {
        $("#pricesStatus").textContent = `Aktívne úpravy (${countOverrides} cien · ${soldOutCount} vypredané)`;
      } else if (soldOutCount > 0) {
        $("#pricesStatus").textContent = `Vypredané položky (${soldOutCount})`;
      } else if (countOverrides > 0) {
        $("#pricesStatus").textContent = `Aktívne úpravy cien (${countOverrides})`;
      } else {
        $("#pricesStatus").textContent = "Predvolené ceny ponuky";
      }
      renderPrices();
    },
    (err) => {
      console.warn("Načítanie cenníka zlyhalo:", err);
    }
  );
}

/* ---------- Udalosti ---------- */
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured || !auth) return;
  const errEl = $("#loginError");
  const btn = $("#loginSubmitBtn");
  const now = Date.now();
  if (now < lockUntil) {
    const sec = Math.ceil((lockUntil - now) / 1000);
    errEl.textContent = `Príliš veľa neúspešných pokusov. Skúste znova o ${sec} s.`;
    errEl.hidden = false;
    return;
  }

  errEl.hidden = true;
  btn.disabled = true;
  btn.textContent = "Prihlasujem…";
  try {
    await signInWithEmailAndPassword(auth, $("#loginEmail").value.trim(), $("#loginPass").value);
    failedAttempts = 0;
    lockUntil = 0;
    if (window.location.hash !== "#cennik") {
      window.history.pushState({ view: "prices" }, "", `${window.location.pathname}${window.location.search}#cennik`);
    }
  } catch (err) {
    console.error("Prihlásenie zlyhalo:", err);
    failedAttempts += 1;
    if (failedAttempts >= MAX_LOGIN_FAILS) {
      lockUntil = Date.now() + LOGIN_COOLDOWN_MS;
      failedAttempts = 0;
      errEl.textContent = "Príliš veľa neúspešných pokusov. Prihlásenie je na 60 sekúnd pozastavené.";
    } else {
      errEl.textContent = "Nesprávny e-mail alebo heslo.";
    }
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Prihlásiť sa";
  }
});

$("#pricesCatFilters").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-pcat]");
  if (!pill) return;
  activeCat = pill.dataset.pcat;
  $("#pricesCatFilters").querySelectorAll(".filter-pill").forEach((el) => {
    el.setAttribute("aria-pressed", String(el === pill));
  });
  renderPrices();
});

$("#pricesSearch").addEventListener("input", (e) => {
  searchQuery = e.target.value;
  renderPrices();
});

$("#pricesQuickSoldOut")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-bulk-soldout]");
  if (!btn) return;
  const catKey = btn.dataset.bulkSoldout;
  const keys = getCategoryItemKeys(catKey);
  if (!keys.length) return;
  const nextSoldOut = !isCategoryAllSoldOut(catKey);
  if (!draft.soldOut) draft.soldOut = {};
  keys.forEach((k) => {
    if (nextSoldOut) draft.soldOut[k] = true;
    else delete draft.soldOut[k];
  });
  hasUnsaved = true;
  $("#pricesStatus").textContent = "Neuložené zmeny";
  updateSaveState();
  renderPrices();
});

$("#pricesContainer").addEventListener("click", (e) => {
  const toggleBtn = e.target.closest('[data-ptoggle="soldout"]');
  if (!toggleBtn) return;
  const key = toggleBtn.dataset.pkey;
  if (!key) return;
  if (!draft.soldOut) draft.soldOut = {};
  if (draft.soldOut[key] === true) {
    delete draft.soldOut[key];
  } else {
    draft.soldOut[key] = true;
  }
  hasUnsaved = true;
  $("#pricesStatus").textContent = "Neuložené zmeny";
  updateSaveState();
  renderPrices();
});

$("#pricesContainer").addEventListener("input", (e) => {
  const inp = e.target.closest("[data-pkind]");
  if (!inp) return;
  const raw = Number(inp.value);
  if (!Number.isFinite(raw) || raw < 0) return;
  const val = Number(raw.toFixed(2));
  const kind = inp.dataset.pkind;
  const key = inp.dataset.pkey;

  if (kind === "menuExtra") {
    draft.burgerMenuExtra = val;
  } else if (kind === "item") {
    draft.items[key] = val;
  } else if (kind === "deposit") {
    draft.deposits[key] = val;
  } else if (kind === "delivery") {
    draft.delivery[key] = val;
  }

  hasUnsaved = true;
  $("#pricesStatus").textContent = "Neuložené zmeny";
  updateSaveState();
  updateRowDirtyVisual(inp);
});

$("#savePricesBtn").addEventListener("click", savePrices);

$("#resetPricesBtn").addEventListener("click", () => {
  const modal = $("#resetConfirmModal");
  if (modal && !modal.open) modal.showModal();
});

$("#resetConfirmModal").addEventListener("click", (e) => {
  if (e.target.closest("[data-reset-close]")) {
    const modal = $("#resetConfirmModal");
    if (modal && modal.open) modal.close();
  }
});

$("#confirmResetBtn").addEventListener("click", async () => {
  const modal = $("#resetConfirmModal");
  if (modal && modal.open) modal.close();
  await resetToDefaults();
});

if (typeof HTMLDialogElement !== "undefined" && !("closedBy" in HTMLDialogElement.prototype)) {
  const isOutsideDialog = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = dialog.open && isOutsideDialog(e, dialog);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && dialog.open && isOutsideDialog(e, dialog)) dialog.close();
      pressedOutside = false;
    });
  }
}

if (!configured) {
  $("#configWarning").hidden = false;
  $("#loginSubmitBtn").disabled = true;
}

if (configured && auth) {
  onAuthStateChanged(auth, async (user) => {
    const errEl = $("#loginError");
    if (!user || user.isAnonymous) {
      if (unsubPrices) {
        unsubPrices();
        unsubPrices = null;
      }
      const passInp = $("#loginPass");
      if (passInp) passInp.value = "";
      if (window.location.hash === "#cennik") {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      }
      showViewMode("login");
      return;
    }

    let role = null;
    try {
      role = await resolveServerRole(db);
    } catch (err) {
      console.error("Overenie oprávnenia zlyhalo:", err);
      errEl.textContent = "Nepodarilo sa overiť oprávnenie. Skontrolujte pripojenie a Firestore pravidlá.";
      errEl.hidden = false;
      showViewMode("login");
      return;
    }

    if (role !== "admin") {
      if (unsubPrices) {
        unsubPrices();
        unsubPrices = null;
      }
      showViewMode("forbidden");
      return;
    }

    errEl.hidden = true;
    showViewMode("prices");
    subscribeRemotePrices();
  });
}
