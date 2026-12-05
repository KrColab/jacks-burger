/* =====================================================================
   Zákaznícky objednávkový systém (Firebase Spark: Anonymous Auth + Firestore)
   ===================================================================== */

import { getFirebaseServices, ORDER_TIMEOUT_MS } from "./firebase-config.js";
import {
  onAuthStateChanged,
  signInAnonymously
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  collection,
  doc,
  addDoc,
  query,
  where,
  getDocs,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const CART_KEY = "jacks_cart_v1";
const CUSTOMER_KEY = "jacks_customer_v1";
// Tajny nazov temy v ntfy.sh (nahrad TVOJ_TAJNY_NAZOV_TEMY vlastnym tajnym retazcom)
const NTFY_ENDPOINT = "https://ntfy.sh/jacks-burger-obj-95f02k";

function notifyNewOrderNtfy() {
  try {
    fetch(NTFY_ENDPOINT, {
      method: "POST",
      keepalive: true,
      headers: {
        Title: "Nova objednavka - Jacks Burger",
        Priority: "high",
        Tags: "hamburger",
        Click: "https://jacksburger.sk/admin.html"
      },
      body: "Prisla nova objednavka! Skontroluj administraciu."
    }).catch(() => { });
  } catch {
    // ignoruj chybu notifikacie (adblocker alebo vypadok ntfy.sh)
  }
}

const $ = (s, r = document) => r.querySelector(s);
const eur = (n) => Number(n).toFixed(2).replace(".", ",") + " €";
const esc = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const { configured, auth, db } = getFirebaseServices();

const DEFAULT_PAUSED_MESSAGE =
  "Online objednávky sú momentálne pozastavené. Objednajte prosím telefonicky na 0951 473 213.";

let cart = normalizeCart(loadJSON(CART_KEY, []));
let openAddonCartIdx = null;
let pendingAssignAddon = null;
let currentUid = null;
let subscribedUid = null;
let myOrders = [];
let unsubOrders = null;
let resubscribeTimer = null;
let toastTimer = null;
let orderingMode = "auto";
let orderingPausedMsg = DEFAULT_PAUSED_MESSAGE;
let isSubmittingOrder = false;

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignoruj chybu kvóty
  }
}

/* ---------- Košík & prílohy k jedlám ---------- */
function detectCat(name) {
  if (typeof MENU === "undefined") return "";
  const clean = String(name || "").replace(/\s*\(Menu\)$/, "");
  if (MENU.burger?.items?.some((x) => x.name === clean)) return "burger";
  if (MENU.pizza?.items?.some((x) => x.name === clean)) return "pizza";
  if (MENU.minutky?.items?.some((x) => x.name === clean)) return "minutky";
  if (MENU.napoje?.items?.some((x) => x.name === clean)) return "napoje";
  if (MENU.prilohy?.groups?.some((g) => g.items?.some((x) => x.name === clean))) return "prilohy";
  return "";
}

function detectDeposit(name) {
  if (typeof MENU === "undefined") return 0;
  const item = MENU.napoje?.items?.find((x) => x.name === name);
  return Number(item?.deposit || 0);
}

function calcItemPrice(basePrice, addons, deposit = 0) {
  const extra = (addons || []).reduce((sum, a) => sum + Number(a.price || 0), 0);
  return Number((Number(basePrice || 0) + Number(deposit || 0) + extra).toFixed(2));
}

function normalizeCart(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((it) => {
    const addons = Array.isArray(it.addons)
      ? it.addons.map((a) => ({ name: String(a.name), price: Number(a.price) }))
      : [];
    const basePrice = Number(it.basePrice !== undefined ? it.basePrice : it.price || 0);
    const cat = it.cat || detectCat(it.name);
    const deposit = Number(it.deposit !== undefined ? it.deposit : detectDeposit(it.name)) || 0;
    const qty = Math.max(1, Number(it.qty || 1));
    const item = {
      name: String(it.name || ""),
      basePrice,
      deposit,
      price: calcItemPrice(basePrice, addons, deposit),
      qty,
      variant: it.variant || "",
      cat,
      sauce: String(it.sauce || ""),
      sauces: Array.isArray(it.sauces) ? it.sauces : undefined,
      addons
    };
    const sauces = normalizeItemSauces(item, qty);
    item.sauces = sauces;
    item.sauce = sauces[0] || "";
    return item;
  });
}

function isCustomizable(it) {
  return it.cat === "burger" || it.cat === "pizza";
}

function isMenuBurger(it) {
  return it.cat === "burger" && (it.variant === "menu" || /\(Menu\)$/.test(it.name || ""));
}

function normalizeItemSauces(it, qty) {
  if (!isMenuBurger(it)) return [];
  const count = Math.max(1, Number(qty || it.qty || 1));
  const src = Array.isArray(it.sauces)
    ? it.sauces.map((s) => String(s || ""))
    : it.sauce
      ? [String(it.sauce)]
      : [];
  const out = src.slice(0, count);
  while (out.length < count) out.push("");
  return out;
}

function formatSauceGroups(sauces) {
  const clean = (Array.isArray(sauces) ? sauces : []).map((s) => String(s || "").trim()).filter(Boolean);
  if (!clean.length) return [];
  if (clean.length === 1) return [clean[0]];
  const counts = new Map();
  clean.forEach((s) => counts.set(s, (counts.get(s) || 0) + 1));
  return [...counts.entries()].map(([name, cnt]) => `${cnt}× ${name}`);
}

function getMenuSauces() {
  if (typeof MENU !== "undefined" && Array.isArray(MENU.burger?.menuSauces) && MENU.burger.menuSauces.length) {
    return MENU.burger.menuSauces;
  }
  const grp = MENU?.prilohy?.groups?.find((g) => /omáčky/i.test(g.name || ""));
  return grp ? grp.items.map((x) => x.name) : ["Kečup", "Tatárska omáčka"];
}

function getAddonGroups(cat = "") {
  if (typeof MENU === "undefined" || !Array.isArray(MENU.prilohy?.groups)) return [];
  return MENU.prilohy.groups
    .filter((g) => g.addon)
    .map((g) => ({
      ...g,
      items: cat
        ? (g.items || []).filter((a) => !a.for || a.for.includes(cat))
        : (g.items || []),
    }))
    .filter((g) => g.items.length > 0);
}

function cartCount() {
  return cart.reduce((sum, it) => sum + it.qty, 0);
}

function cartTotal() {
  return cart.reduce((sum, it) => sum + it.price * it.qty, 0);
}

function cartDepositTotal() {
  return Number(cart.reduce((sum, it) => sum + Number(it.deposit || 0) * it.qty, 0).toFixed(2));
}

function isMeal(it) {
  return it.cat === "burger" || it.cat === "pizza" || it.cat === "minutky";
}

function cartMealCount() {
  return cart.reduce((sum, it) => sum + (isMeal(it) ? it.qty : 0), 0);
}

function getDeliveryZones() {
  if (typeof DELIVERY === "undefined" || !Array.isArray(DELIVERY)) return [];
  return DELIVERY.map((z) => ({
    fee: Number(z.fee || 0),
    minMeals: Number(z.minMeals || 1),
    freeFromMeals: Number(z.freeFromMeals || 1),
    label: String(z.label || ""),
    cond: String(z.cond || ""),
    places: String(z.places || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean)
  }));
}

function findDeliveryZone(city) {
  if (!city) return null;
  const target = String(city).trim().toLowerCase();
  return getDeliveryZones().find((z) => z.places.some((p) => p.toLowerCase() === target)) || null;
}

function calcDelivery(deliveryType, city) {
  if (deliveryType === "pickup") {
    return {
      isPickup: true,
      fee: 0,
      free: true,
      needsMeal: false,
      mealsNeeded: 0,
      label: "Osobný odber",
      note: "Osobný odber na prevádzke Mlynská 1798, Vranov nad Topľou."
    };
  }

  const meals = cartMealCount();
  const zone = findDeliveryZone(city);
  if (!zone) {
    return {
      isPickup: false,
      missingCity: true,
      fee: 0,
      free: false,
      needsMeal: false,
      mealsNeeded: 0,
      label: "Donáška",
      note: "Vyberte obec pre výpočet ceny donášky. Čakacia doba do 60 minút."
    };
  }

  const label = `Donáška (${city})`;
  if (meals < zone.minMeals) {
    return {
      isPickup: false,
      zone,
      fee: zone.fee,
      free: false,
      needsMeal: true,
      mealsNeeded: 0,
      label,
      note: "Na donášku je potrebné objednať aspoň 1 jedlo (burger, pizzu alebo minútku)."
    };
  }

  if (zone.fee === 0 || meals >= zone.freeFromMeals) {
    return {
      isPickup: false,
      zone,
      fee: 0,
      free: true,
      needsMeal: false,
      mealsNeeded: 0,
      label,
      note: "Donášku máte zdarma! Čakacia doba orientačne do 60 minút."
    };
  }

  const diff = zone.freeFromMeals - meals;
  const word = diff === 1 ? "jedlo" : diff <= 4 ? "jedlá" : "jedál";
  return {
    isPickup: false,
    zone,
    fee: zone.fee,
    free: false,
    needsMeal: false,
    mealsNeeded: diff,
    label,
    note: `Pridajte ešte ${diff} ${word} a donášku máte zdarma.`
  };
}

function populateCitySelect() {
  const sel = $("#orderCity");
  if (!sel) return;
  const current = sel.value;
  const zones = getDeliveryZones();
  const groupsHtml = zones
    .map((z) => {
      const grpLabel = z.fee === 0 ? "Zadarmo (od 1 jedla)" : `${z.label} (${z.cond})`;
      const opts = z.places.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("");
      return `<optgroup label="${esc(grpLabel)}">${opts}</optgroup>`;
    })
    .join("");
  sel.innerHTML = `<option value="">— Vyberte obec —</option>${groupsHtml}`;
  if (current) sel.value = current;
}

function addToCart(name, price, variant, cat, deposit = 0) {
  const resolvedCat = cat || detectCat(name);
  const dep = Number(deposit || detectDeposit(name) || 0);
  const idx = cart.findIndex(
    (it) =>
      it.name === name &&
      (it.variant || "") === (variant || "") &&
      (it.cat || "") === resolvedCat &&
      Number(it.deposit || 0) === dep &&
      (!it.addons || it.addons.length === 0)
  );
  if (idx >= 0) {
    cart[idx].qty += 1;
    if (isMenuBurger(cart[idx])) {
      cart[idx].sauces = normalizeItemSauces(cart[idx], cart[idx].qty);
      cart[idx].sauce = cart[idx].sauces[0] || "";
    }
  } else {
    const base = Number(price);
    const newItem = {
      name,
      basePrice: base,
      deposit: dep,
      price: calcItemPrice(base, [], dep),
      qty: 1,
      variant: variant || "",
      cat: resolvedCat,
      sauce: "",
      sauces: [],
      addons: []
    };
    if (isMenuBurger(newItem)) {
      newItem.sauces = [""];
    }
    cart.push(newItem);
  }
  saveJSON(CART_KEY, cart);
  renderCart();
  showToast(`Pridané: ${name}`);
}

function setItemSauce(cartIdx, slotIdx, sauce) {
  const it = cart[cartIdx];
  if (!it) return;
  const sauces = normalizeItemSauces(it, it.qty);
  sauces[slotIdx] = String(sauce || "");
  it.sauces = sauces;
  it.sauce = sauces[0] || "";
  saveJSON(CART_KEY, cart);
  renderCart();
}

function addAddonToItem(cartIdx, addonName, addonPrice) {
  const it = cart[cartIdx];
  if (!it || !isCustomizable(it)) return false;
  if (!Array.isArray(it.addons)) it.addons = [];
  if (it.addons.some((a) => a.name === addonName)) return false;
  it.addons.push({ name: addonName, price: Number(addonPrice) });
  it.price = calcItemPrice(it.basePrice, it.addons, it.deposit || 0);
  saveJSON(CART_KEY, cart);
  renderCart();
  return true;
}

function toggleAddonOnItem(cartIdx, addonName, addonPrice) {
  const it = cart[cartIdx];
  if (!it || !isCustomizable(it)) return;
  if (!Array.isArray(it.addons)) it.addons = [];
  const existsIdx = it.addons.findIndex((a) => a.name === addonName);
  if (existsIdx >= 0) {
    it.addons.splice(existsIdx, 1);
  } else {
    it.addons.push({ name: addonName, price: Number(addonPrice) });
  }
  it.price = calcItemPrice(it.basePrice, it.addons, it.deposit || 0);
  saveJSON(CART_KEY, cart);
  renderCart();
}

function removeAddonFromItem(cartIdx, addonName) {
  const it = cart[cartIdx];
  if (!it || !Array.isArray(it.addons)) return;
  it.addons = it.addons.filter((a) => a.name !== addonName);
  it.price = calcItemPrice(it.basePrice, it.addons, it.deposit || 0);
  saveJSON(CART_KEY, cart);
  renderCart();
}

function adjustOpenIdxAfterRemoval(removedIdx) {
  if (openAddonCartIdx === removedIdx) {
    openAddonCartIdx = null;
  } else if (openAddonCartIdx !== null && openAddonCartIdx > removedIdx) {
    openAddonCartIdx -= 1;
  }
}

function changeQty(idx, delta) {
  if (!cart[idx]) return;
  cart[idx].qty += delta;
  if (cart[idx].qty <= 0) {
    cart.splice(idx, 1);
    adjustOpenIdxAfterRemoval(idx);
  } else if (isMenuBurger(cart[idx])) {
    cart[idx].sauces = normalizeItemSauces(cart[idx], cart[idx].qty);
    cart[idx].sauce = cart[idx].sauces[0] || "";
  }
  saveJSON(CART_KEY, cart);
  renderCart();
}

function removeItem(idx) {
  cart.splice(idx, 1);
  adjustOpenIdxAfterRemoval(idx);
  saveJSON(CART_KEY, cart);
  renderCart();
}

function addonPickerHTML(it, idx) {
  const groups = getAddonGroups(it.cat);
  if (!groups.length) return "";
  const selectedNames = new Set((it.addons || []).map((a) => a.name));
  return `
    <div class="addon-picker" role="region" aria-label="Výber príloh k položke ${esc(it.name)}">
      ${groups
      .map(
        (g) => `
          <div class="addon-group">
            <div class="addon-group__title">${esc(g.name)}</div>
            <div class="addon-group__chips">
              ${g.items
            .map((a) => {
              const active = selectedNames.has(a.name);
              return `<button type="button" class="addon-chip" aria-pressed="${active}" data-pick-idx="${idx}" data-pick-name="${esc(a.name)}" data-pick-price="${a.price}">
                    <span>${esc(a.name)}</span>
                    <small>+${eur(a.price)}</small>
                  </button>`;
            })
            .join("")}
            </div>
          </div>`
      )
      .join("")}
    </div>`;
}

function renderCart() {
  const count = cartCount();
  const countEl = $("#cartCount");
  const cartBtn = $("#cartBtn");
  countEl.textContent = String(count);
  countEl.dataset.zero = count === 0 ? "true" : "false";
  cartBtn.classList.toggle("has-items", count > 0);

  const listEl = $("#cartItems");
  const summaryEl = $("#cartSummary");
  const formEl = $("#orderForm");

  if (!cart.length) {
    openAddonCartIdx = null;
    pendingAssignAddon = null;
    listEl.innerHTML = `<div class="cart-empty"><strong>Košík je prázdny</strong>Vyberte si burger, pizzu alebo minútky z menu a kliknite na tlačidlo pri položke.</div>`;
    summaryEl.hidden = true;
    formEl.hidden = true;
    updateModalWarnings();
    return;
  }

  let assignHTML = "";
  if (pendingAssignAddon) {
    const allowedCats = pendingAssignAddon.allowedCats || ["burger", "pizza"];
    const targets = cart
      .map((it, idx) => ({ it, idx }))
      .filter(({ it }) => isCustomizable(it) && allowedCats.includes(it.cat));
    if (!targets.length) {
      pendingAssignAddon = null;
    } else {
      assignHTML = `
        <div class="addon-assign">
          <div class="addon-assign__head">
            <span>Vyberte, ku ktorému jedlu pridať <strong>${esc(pendingAssignAddon.name)}</strong> (+${eur(pendingAssignAddon.price)}):</span>
            <button type="button" class="addon-assign__cancel" data-assign-cancel="1" aria-label="Zrušiť výber">×</button>
          </div>
          <div class="addon-assign__btns">
            ${targets
          .map(({ it, idx }) => {
            const already = (it.addons || []).some((a) => a.name === pendingAssignAddon.name);
            return `<button type="button" class="addon-assign__btn" data-assign-idx="${idx}" ${already ? "disabled" : ""}>
                  ${esc(it.name)}${already ? " (už pridané)" : ""}
                </button>`;
          })
          .join("")}
          </div>
        </div>`;
    }
  }

  listEl.innerHTML =
    assignHTML +
    cart
      .map((it, idx) => {
        const customizable = isCustomizable(it);
        const addons = it.addons || [];
        const addonChips = addons
          .map(
            (a) =>
              `<button type="button" class="cart-addon-pill" data-rm-addon-idx="${idx}" data-rm-addon-name="${esc(a.name)}" aria-label="Odobrať prílohu ${esc(a.name)}">+ ${esc(a.name)} (+${eur(a.price)}) <span>×</span></button>`
          )
          .join("");

        const extrasHTML = customizable
          ? `<div class="cart-row__extras">
               ${addonChips ? `<div class="cart-addons">${addonChips}</div>` : ""}
               <button type="button" class="cart-addon-btn" data-toggle-addons="${idx}" aria-expanded="${openAddonCartIdx === idx}">
                 ${addons.length ? `Prílohy (${addons.length})` : "+ Prílohy"}
               </button>
             </div>`
          : "";

        const menuSauces = getMenuSauces();
        const itemSauces = normalizeItemSauces(it, it.qty);
        const menuSauceHTML = isMenuBurger(it)
          ? `<div class="cart-row__sauces">
               ${itemSauces
            .map((val, sIdx) => {
              const lbl = it.qty > 1 ? `Omáčka k hranolkám (${sIdx + 1}. menu) *` : "Omáčka k hranolkám *";
              return `<div class="cart-row__sauce">
                <label class="cart-sauce__lbl" for="cartSauce-${idx}-${sIdx}">${lbl}</label>
                <select id="cartSauce-${idx}-${sIdx}" class="cart-sauce__select${!val ? " is-empty" : ""}" data-sauce-idx="${idx}" data-sauce-slot="${sIdx}" required>
                  <option value="">— Vyberte omáčku —</option>
                  ${menuSauces
                    .map((s) => `<option value="${esc(s)}"${val === s ? " selected" : ""}>${esc(s)}</option>`)
                    .join("")}
                </select>
              </div>`;
            })
            .join("")}
             </div>`
          : "";

        const pickerHTML = customizable && openAddonCartIdx === idx ? addonPickerHTML(it, idx) : "";

        return `
        <div class="cart-row">
          <div class="cart-row__main">
            <div class="cart-row__info">
              <div class="cart-row__name">${esc(it.name)}</div>
              <div class="cart-row__sub">${
                Number(it.deposit) > 0
                  ? `${eur(it.basePrice)} + záloha ${eur(it.deposit)} / ks`
                  : `${eur(it.price)} / ks`
              }</div>
            </div>
            <div class="cart-row__ctrl">
              <button type="button" class="qty-btn" data-qty-idx="${idx}" data-qty-d="-1" aria-label="Odobrať kus">−</button>
              <span class="qty-val">${it.qty}</span>
              <button type="button" class="qty-btn" data-qty-idx="${idx}" data-qty-d="1" aria-label="Pridať kus">+</button>
              <span class="cart-row__price">${eur(it.price * it.qty)}</span>
              <button type="button" class="cart-row__del" data-del-idx="${idx}" aria-label="Odstrániť položku">×</button>
            </div>
          </div>
          ${menuSauceHTML}
          ${extrasHTML}
          ${pickerHTML}
        </div>`;
      })
      .join("");

  const subtotal = Number(cartTotal().toFixed(2));
  const deliveryType = formEl?.deliveryType?.value || "delivery";
  const city = formEl?.city?.value || "";
  const deliv = calcDelivery(deliveryType, city);
  const grandTotal = Number((subtotal + deliv.fee).toFixed(2));

  const subEl = $("#cartSubtotal");
  if (subEl) subEl.textContent = eur(subtotal);

  const depositSum = cartDepositTotal();
  const depRowEl = $("#cartDepositRow");
  const depValEl = $("#cartDepositVal");
  if (depRowEl && depValEl) {
    depRowEl.hidden = depositSum <= 0;
    depValEl.textContent = eur(depositSum);
  }

  const delivRowEl = $("#cartDeliveryRow");
  const delivLblEl = $("#cartDeliveryLabel");
  const delivFeeEl = $("#cartDeliveryFee");
  if (delivRowEl && delivLblEl && delivFeeEl) {
    delivLblEl.textContent = deliv.label;
    if (deliv.missingCity) {
      delivFeeEl.textContent = "podľa obce";
      delivFeeEl.className = "";
    } else if (deliv.fee === 0) {
      delivFeeEl.textContent = "Zdarma (0,00 €)";
      delivFeeEl.className = "cart-summary__free";
    } else {
      delivFeeEl.textContent = eur(deliv.fee);
      delivFeeEl.className = "";
    }
  }

  $("#cartTotal").textContent = eur(grandTotal);

  const noteEl = $("#cartDeliveryNote");
  if (noteEl) {
    noteEl.textContent = deliv.note;
    noteEl.classList.toggle("is-free", Boolean(!deliv.isPickup && deliv.free));
    noteEl.classList.toggle("is-warn", Boolean(deliv.needsMeal));
  }

  summaryEl.hidden = false;
  formEl.hidden = false;
  updateModalWarnings();
}

function applyOrderingState() {
  const banner = $("#orderingPausedBanner");
  const textEl = $("#orderingPausedText");
  const isPaused = orderingMode === "off";
  if (banner && textEl) {
    if (!isPaused) {
      banner.hidden = true;
    } else {
      textEl.innerHTML = `<strong>Online objednávky pozastavené</strong>${esc(orderingPausedMsg || DEFAULT_PAUSED_MESSAGE)}`;
      banner.hidden = false;
    }
  }
  updateModalWarnings();
}

function getHoursOrderState() {
  if (typeof window !== "undefined" && window.JACKS_HOURS?.getOnlineOrderWindow) {
    return window.JACKS_HOURS.getOnlineOrderWindow();
  }
  return { open: true, reason: "open", message: "" };
}

function updateModalWarnings() {
  const testWarn = $("#cartTestWarn");
  if (testWarn) {
    testWarn.hidden = typeof ORDER_TEST_MODE !== "undefined" && !ORDER_TEST_MODE;
  }
  const isManuallyPaused = orderingMode === "off";
  const pausedWarn = $("#cartPausedWarn");
  if (pausedWarn) {
    pausedWarn.textContent = orderingPausedMsg || DEFAULT_PAUSED_MESSAGE;
    pausedWarn.hidden = !isManuallyPaused;
  }
  const hoursState = getHoursOrderState();
  const closedByHours = orderingMode === "auto" && !hoursState.open;
  const closedWarn = $("#cartClosedWarn");
  if (closedWarn) {
    closedWarn.hidden = isManuallyPaused || !closedByHours;
    if (closedByHours && hoursState.message) {
      closedWarn.innerHTML = esc(hoursState.message).replace(
        "0951 473 213",
        '<a href="tel:+421951473213">0951 473 213</a>'
      );
    }
  }
  $("#cartConfigWarn").hidden = configured;
  const submitBtn = $("#orderSubmitBtn");
  if (submitBtn) {
    submitBtn.disabled = !configured || isManuallyPaused || closedByHours || isSubmittingOrder;
    if (isSubmittingOrder) {
      submitBtn.textContent = "Odosielam…";
    } else if (isManuallyPaused) {
      submitBtn.textContent = "Online objednávky sú pozastavené";
    } else if (closedByHours) {
      submitBtn.textContent = hoursState.reason === "cutoff" ? "Online objednávky na dnes uzavreté" : "Mimo otváracej doby";
    } else {
      submitBtn.textContent = "Objednávka s povinnosťou platby";
    }
  }
}

function showToast(text, actionLabel = "Otvoriť košík", onAction = null) {
  const el = $("#orderToast");
  if (!el) return;
  el.innerHTML = `<span>${esc(text)}</span><button type="button" id="toastActionBtn">${esc(actionLabel)}</button>`;
  el.hidden = false;
  $("#toastActionBtn").onclick = () => {
    el.hidden = true;
    if (onAction) {
      onAction();
    } else {
      openModal("cartModal");
    }
  };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3400);
}

/* ---------- Modály ---------- */
function openModal(id) {
  const modal = $("#" + id);
  if (!modal) return;
  if (id === "cartModal") renderCart();
  if (id === "ordersModal") renderMyOrders();
  modal.hidden = false;
  document.body.style.overflow = "hidden";
}

function closeModal(id) {
  const modal = $("#" + id);
  if (!modal) return;
  modal.hidden = true;
  if ($("#cartModal").hidden && $("#ordersModal").hidden) {
    document.body.style.overflow = "";
  }
}

/* ---------- Moje objednávky (live Firestore) ---------- */
function fmtMMSS(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function fmtClock(ms) {
  return new Intl.DateTimeFormat("sk-SK", {
    timeZone: "Europe/Bratislava",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(ms));
}

function fmtDateTime(order) {
  const ms = order.createdAt?.toMillis?.() ?? (order.expiresAt ? order.expiresAt - ORDER_TIMEOUT_MS : Date.now());
  return new Intl.DateTimeFormat("sk-SK", {
    timeZone: "Europe/Bratislava",
    day: "numeric",
    month: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(ms));
}

function effectiveStatus(order) {
  if (order.status === "pending" && order.expiresAt && Date.now() >= order.expiresAt) {
    return "expired";
  }
  return order.status || "pending";
}

function renderMyOrders() {
  const listEl = $("#myOrdersList");
  const badgeEl = $("#myOrdersBadge");
  const activeCount = myOrders.filter((o) => effectiveStatus(o) === "pending").length;

  if (activeCount > 0) {
    badgeEl.textContent = String(activeCount);
    badgeEl.hidden = false;
  } else {
    badgeEl.hidden = true;
  }

  if (!configured) {
    listEl.innerHTML = `<div class="owarn owarn--info">História objednávok sa zobrazí po pripojení Firebase konfigurácie v <code>js/firebase-config.js</code>.</div>`;
    return;
  }

  if (!myOrders.length) {
    listEl.innerHTML = `<div class="cart-empty"><strong>Zatiaľ žiadne objednávky</strong>Vaše odoslané objednávky a ich potvrdenie prevádzkou v reálnom čase sa zobrazia tu.</div>`;
    return;
  }

  const labels = {
    pending: "Čaká na potvrdenie",
    accepted: "Potvrdená",
    completed: "Dokončená",
    cancelled: "Zrušená",
    rejected: "Zamietnutá",
    expired: "Čas vypršal"
  };

  listEl.innerHTML = myOrders
    .map((o) => {
      const st = effectiveStatus(o);
      const rem = (o.expiresAt || 0) - Date.now();
      const pct = Math.max(0, Math.min(100, (rem / ORDER_TIMEOUT_MS) * 100));
      const countdown =
        st === "pending"
          ? `<div class="my-order__countdown">
               <div class="my-order__countdown-row">
                 <span>Čakáme na potvrdenie kuchyne</span>
                 <span class="my-order__timer">${fmtMMSS(rem)}</span>
               </div>
               <div class="my-order__bar"><span style="width:${pct.toFixed(1)}%"></span></div>
             </div>`
          : "";
      const etaBox =
        st === "accepted" && o.estimatedMinutes
          ? `<div class="my-order__eta">
               ${o.address === "Osobný odber" ? "Pripravené na odber do" : "Očakávané doručenie do"}
               <strong>${o.estimatedMinutes} min</strong>${o.estimatedAt ? ` <span>(cca ${esc(fmtClock(o.estimatedAt))})</span>` : ""}
             </div>`
          : "";
      const itemsHtml = (o.items || [])
        .map((it) => {
          const sGroups =
            Array.isArray(it.sauces) && it.sauces.length
              ? formatSauceGroups(it.sauces)
              : it.sauce
                ? [String(it.sauce)]
                : [];
          const sauceLabel =
            Array.isArray(it.sauces) && it.sauces.length > 1
              ? "Omáčky k hranolkám"
              : "Omáčka k hranolkám";
          const sauceHtml = sGroups.length
            ? `<div class="my-order__sauce">${sauceLabel}: ${esc(sGroups.join(", "))}</div>`
            : "";
          const addonsHtml =
            Array.isArray(it.addons) && it.addons.length
              ? `<div class="my-order__addons">+ ${it.addons.map((a) => esc(a.name)).join(", + ")}</div>`
              : "";
          const depositHtml =
            Number(it.deposit) > 0
              ? `<div class="my-order__deposit">vrátane zálohy ${eur(Number(it.deposit) * Number(it.qty || 1))}</div>`
              : "";
          return `<li><div><span>${it.qty}× ${esc(it.name)}</span>${sauceHtml}${addonsHtml}${depositHtml}</div><span>${eur(it.price * it.qty)}</span></li>`;
        })
        .join("");

      const deliveryLineHtml =
        typeof o.deliveryFee === "number" && o.address !== "Osobný odber"
          ? `<div class="my-order__delivery"><span>Donáška${o.city ? ` (${esc(o.city)})` : ""}</span><span>${o.deliveryFee === 0 ? "Zdarma" : eur(o.deliveryFee)}</span></div>`
          : "";

      return `
        <article class="my-order my-order--${esc(st)}" data-my-order-id="${esc(o.id)}">
          <div class="my-order__top">
            <span class="my-order__time">${esc(fmtDateTime(o))} · ${esc(o.address || "")}</span>
            <span class="ostatus ostatus--${esc(st)}">${esc(labels[st] || st)}</span>
          </div>
          ${countdown}
          ${etaBox}
          <ul class="my-order__items">${itemsHtml}</ul>
          ${deliveryLineHtml}
          <div class="my-order__foot">
            <span>${esc(o.payment || "Hotovosť")}</span>
            <strong>${eur(o.total || 0)}</strong>
          </div>
        </article>`;
    })
    .join("");
}

function sortMyOrders(list) {
  return [...list].sort((a, b) => {
    const ta = a.createdAt?.toMillis?.() ?? a.localCreatedAt ?? (a.expiresAt ? a.expiresAt - ORDER_TIMEOUT_MS : 0);
    const tb = b.createdAt?.toMillis?.() ?? b.localCreatedAt ?? (b.expiresAt ? b.expiresAt - ORDER_TIMEOUT_MS : 0);
    return tb - ta;
  });
}

async function syncMyOrdersOnce(uid) {
  if (!db || !uid) return;
  try {
    const q = query(collection(db, "orders"), where("customerUid", "==", uid));
    const snap = await getDocs(q);
    myOrders = sortMyOrders(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
    renderMyOrders();
  } catch (err) {
    console.warn("Synchronizácia objednávok zlyhala:", err);
  }
}

function subscribeMyOrders(uid) {
  if (!db || !uid) return;
  if (subscribedUid === uid && unsubOrders) return;
  if (resubscribeTimer) {
    clearTimeout(resubscribeTimer);
    resubscribeTimer = null;
  }
  if (unsubOrders) {
    unsubOrders();
    unsubOrders = null;
  }
  subscribedUid = uid;
  // Single-field where dotaz nevyžaduje composite index vo Firestore; triedime v JS
  const q = query(collection(db, "orders"), where("customerUid", "==", uid));
  unsubOrders = onSnapshot(
    q,
    (snap) => {
      myOrders = sortMyOrders(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      renderMyOrders();
    },
    (err) => {
      console.error("Chyba načítania objednávok:", err);
      if (unsubOrders) {
        unsubOrders();
        unsubOrders = null;
      }
      subscribedUid = null;
      resubscribeTimer = setTimeout(() => {
        if (currentUid) subscribeMyOrders(currentUid);
      }, 5000);
    }
  );
}

/* ---------- Odoslanie objednávky ---------- */
async function submitOrder(e) {
  e.preventDefault();
  const errEl = $("#orderFormError");
  errEl.hidden = true;

  if (!configured || !db || !auth) {
    errEl.textContent = "Online objednávky ešte nie sú nakonfigurované. Zavolajte prosím na 0951 473 213.";
    errEl.hidden = false;
    return;
  }
  if (orderingMode === "off") {
    errEl.textContent = orderingPausedMsg || DEFAULT_PAUSED_MESSAGE;
    errEl.hidden = false;
    return;
  }
  if (orderingMode === "auto") {
    const hoursState = getHoursOrderState();
    if (!hoursState.open) {
      errEl.textContent = hoursState.message;
      errEl.hidden = false;
      return;
    }
  }
  if (!cart.length) {
    errEl.textContent = "Košík je prázdny.";
    errEl.hidden = false;
    return;
  }

  for (let i = 0; i < cart.length; i += 1) {
    if (!isMenuBurger(cart[i])) continue;
    const sauces = normalizeItemSauces(cart[i], cart[i].qty);
    const emptySlot = sauces.findIndex((s) => !s);
    if (emptySlot >= 0) {
      errEl.textContent = "Vyberte prosím omáčku k hranolkám pre každé burger menu.";
      errEl.hidden = false;
      const sel = $(`#cartSauce-${i}-${emptySlot}`);
      if (sel) sel.focus();
      return;
    }
  }

  const form = e.currentTarget;
  const firstName = form.firstName.value.trim();
  const lastName = form.lastName.value.trim();
  const phone = form.phone.value.trim();
  const email = form.email.value.trim();
  const deliveryType = form.deliveryType.value;
  const city = form.city.value.trim();
  const street = form.street.value.trim();
  const houseNo = form.houseNo.value.trim();
  const floor = form.floor.value.trim();
  const payment = form.payment.value;
  const note = form.note.value.trim();

  if (firstName.length < 2) {
    errEl.textContent = "Zadajte prosím meno.";
    errEl.hidden = false;
    form.firstName.focus();
    return;
  }
  if (lastName.length < 2) {
    errEl.textContent = "Zadajte prosím priezvisko.";
    errEl.hidden = false;
    form.lastName.focus();
    return;
  }
  if (phone.replace(/\D/g, "").length < 9) {
    errEl.textContent = "Zadajte prosím platné telefónne číslo.";
    errEl.hidden = false;
    form.phone.focus();
    return;
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errEl.textContent = "Zadajte prosím platnú e-mailovú adresu alebo pole nechajte prázdne.";
    errEl.hidden = false;
    form.email.focus();
    return;
  }

  let deliv = calcDelivery(deliveryType, city);
  if (deliveryType === "delivery") {
    if (!city || deliv.missingCity) {
      errEl.textContent = "Vyberte prosím obec doručenia.";
      errEl.hidden = false;
      form.city.focus();
      return;
    }
    if (street.length < 2) {
      errEl.textContent = "Zadajte prosím ulicu alebo adresu.";
      errEl.hidden = false;
      form.street.focus();
      return;
    }
    if (!houseNo) {
      errEl.textContent = "Zadajte prosím číslo domu.";
      errEl.hidden = false;
      form.houseNo.focus();
      return;
    }
    if (deliv.needsMeal) {
      errEl.textContent = "Na donášku je potrebné objednať aspoň 1 jedlo (burger, pizzu alebo minútku).";
      errEl.hidden = false;
      return;
    }
  }

  if (!form.consent || !form.consent.checked) {
    errEl.textContent = "Potvrďte prosím oboznámenie s obchodnými a reklamačnými informáciami a ochranou osobných údajov.";
    errEl.hidden = false;
    if (form.consent) form.consent.focus();
    return;
  }

  const name = `${firstName} ${lastName}`;
  const address =
    deliveryType === "pickup"
      ? "Osobný odber"
      : [`${street} ${houseNo}`, floor ? `posch. ${floor}` : "", city].filter(Boolean).join(", ");

  const submitBtn = $("#orderSubmitBtn");
  isSubmittingOrder = true;
  submitBtn.disabled = true;
  submitBtn.textContent = "Odosielam…";

  try {
    if (!currentUid) {
      const cred = await signInAnonymously(auth);
      currentUid = cred.user.uid;
    }
    subscribeMyOrders(currentUid);

    const subtotal = Number(cartTotal().toFixed(2));
    const deliveryFee = Number(deliv.fee.toFixed(2));
    const total = Number((subtotal + deliveryFee).toFixed(2));
    const items = cart.map((it) => {
      const saucesList = isMenuBurger(it) ? normalizeItemSauces(it, it.qty).filter(Boolean) : [];
      const sauceSummary = formatSauceGroups(saucesList).join(", ");
      return {
        name: it.name,
        price: Number(it.price),
        qty: Number(it.qty),
        ...(Number(it.deposit) > 0 ? { deposit: Number(it.deposit) } : {}),
        ...(it.variant ? { variant: it.variant } : {}),
        ...(sauceSummary ? { sauce: sauceSummary } : {}),
        ...(saucesList.length ? { sauces: saucesList } : {}),
        ...(Array.isArray(it.addons) && it.addons.length
          ? { addons: it.addons.map((a) => ({ name: a.name, price: Number(a.price) })) }
          : {})
      };
    });
    const expiresAt = Date.now() + ORDER_TIMEOUT_MS;

    const newOrderPayload = {
      customerUid: currentUid,
      name,
      firstName,
      lastName,
      phone,
      email,
      deliveryType,
      address,
      city: deliveryType === "pickup" ? "" : city,
      street: deliveryType === "pickup" ? "" : street,
      houseNo: deliveryType === "pickup" ? "" : houseNo,
      floor: deliveryType === "pickup" ? "" : floor,
      note,
      payment,
      items,
      subtotal,
      deliveryFee,
      total,
      status: "pending",
      createdAt: serverTimestamp(),
      expiresAt
    };

    const docRef = await addDoc(collection(db, "orders"), newOrderPayload);
    notifyNewOrderNtfy();

    // Okamžite pridaj lokálne (ak ešte nedorazilo z onSnapshot), aby používateľ hneď videl odpočet
    if (!myOrders.some((o) => o.id === docRef.id)) {
      myOrders = sortMyOrders([
        ...myOrders,
        {
          id: docRef.id,
          ...newOrderPayload,
          createdAt: null,
          localCreatedAt: Date.now()
        }
      ]);
    }

    saveJSON(CUSTOMER_KEY, {
      firstName,
      lastName,
      phone,
      email,
      city,
      street,
      houseNo,
      floor,
      deliveryType,
      payment
    });
    cart = [];
    openAddonCartIdx = null;
    pendingAssignAddon = null;
    saveJSON(CART_KEY, cart);
    form.note.value = "";
    if (form.consent) form.consent.checked = false;
    renderCart();
    closeModal("cartModal");
    openModal("ordersModal");
  } catch (err) {
    console.error("Chyba odoslania objednávky:", err);
    errEl.textContent = "Objednávku sa nepodarilo odoslať. Skúste znova alebo zavolajte na 0951 473 213.";
    errEl.hidden = false;
  } finally {
    isSubmittingOrder = false;
    updateModalWarnings();
  }
}

/* ---------- Inicializácia udalostí ---------- */
function bindEvents() {
  // Delegácia kliknutí na tlačidlá Pridať do košíka / Prílohy v menu
  $("#menuOut").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-add-name]");
    if (btn) {
      addToCart(btn.dataset.addName, btn.dataset.addPrice, btn.dataset.addVariant, btn.dataset.addCat || "", Number(btn.dataset.addDeposit || 0));
      return;
    }

    const addonBtn = e.target.closest("[data-addon-name]");
    if (!addonBtn) return;
    const addonName = addonBtn.dataset.addonName;
    const addonPrice = Number(addonBtn.dataset.addonPrice);
    const allowedCats = (addonBtn.dataset.addonFor || "burger,pizza")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const targets = cart
      .map((it, idx) => (isCustomizable(it) && allowedCats.includes(it.cat) ? idx : -1))
      .filter((idx) => idx >= 0);

    if (targets.length === 0) {
      const onlyBurger = allowedCats.length === 1 && allowedCats[0] === "burger";
      const onlyPizza = allowedCats.length === 1 && allowedCats[0] === "pizza";
      const msg = onlyBurger
        ? "Najprv pridajte do košíka burger"
        : onlyPizza
          ? "Najprv pridajte do košíka pizzu"
          : "Najprv pridajte do košíka burger alebo pizzu";
      showToast(msg, "Zavrieť", () => {
        $("#orderToast").hidden = true;
      });
      return;
    }

    if (targets.length === 1) {
      const targetIdx = targets[0];
      const added = addAddonToItem(targetIdx, addonName, addonPrice);
      if (added) {
        showToast(`Pridané k ${cart[targetIdx].name}: + ${addonName}`);
      } else {
        showToast(`${addonName} už máte na ${cart[targetIdx].name}`);
      }
      return;
    }

    pendingAssignAddon = { name: addonName, price: addonPrice, allowedCats };
    openModal("cartModal");
  });

  // Ovládanie položiek a príloh v košíku
  $("#cartItems").addEventListener("click", (e) => {
    const assignCancel = e.target.closest("[data-assign-cancel]");
    if (assignCancel) {
      pendingAssignAddon = null;
      renderCart();
      return;
    }
    const assignBtn = e.target.closest("[data-assign-idx]");
    if (assignBtn && pendingAssignAddon) {
      const idx = Number(assignBtn.dataset.assignIdx);
      addAddonToItem(idx, pendingAssignAddon.name, pendingAssignAddon.price);
      pendingAssignAddon = null;
      renderCart();
      return;
    }
    const toggleBtn = e.target.closest("[data-toggle-addons]");
    if (toggleBtn) {
      const idx = Number(toggleBtn.dataset.toggleAddons);
      openAddonCartIdx = openAddonCartIdx === idx ? null : idx;
      renderCart();
      return;
    }
    const pickBtn = e.target.closest("[data-pick-idx]");
    if (pickBtn) {
      toggleAddonOnItem(Number(pickBtn.dataset.pickIdx), pickBtn.dataset.pickName, Number(pickBtn.dataset.pickPrice));
      return;
    }
    const rmAddonBtn = e.target.closest("[data-rm-addon-idx]");
    if (rmAddonBtn) {
      removeAddonFromItem(Number(rmAddonBtn.dataset.rmAddonIdx), rmAddonBtn.dataset.rmAddonName);
      return;
    }
    const qBtn = e.target.closest("[data-qty-idx]");
    if (qBtn) {
      changeQty(Number(qBtn.dataset.qtyIdx), Number(qBtn.dataset.qtyD));
      return;
    }
    const dBtn = e.target.closest("[data-del-idx]");
    if (dBtn) removeItem(Number(dBtn.dataset.delIdx));
  });

  $("#cartItems").addEventListener("change", (e) => {
    const sauceSel = e.target.closest("[data-sauce-idx]");
    if (!sauceSel) return;
    setItemSauce(Number(sauceSel.dataset.sauceIdx), Number(sauceSel.dataset.sauceSlot || 0), sauceSel.value);
  });

  $("#cartBtn").addEventListener("click", () => openModal("cartModal"));
  $("#myOrdersBtn").addEventListener("click", () => {
    // zatvor prípadne mobilné navigačné menu
    const links = $("#links"), bBtn = $("#burgerBtn");
    if (links && links.classList.contains("open")) {
      links.classList.remove("open");
      if (bBtn) bBtn.setAttribute("aria-expanded", "false");
    }
    openModal("ordersModal");
  });
  $("#switchToOrdersBtn").addEventListener("click", () => {
    closeModal("cartModal");
    openModal("ordersModal");
  });

  $("#orderForm").addEventListener("click", (e) => {
    const legalLink = e.target.closest("[data-open-legal]");
    if (!legalLink) return;
    e.preventDefault();
    e.stopPropagation();
    const targetId = legalLink.dataset.openLegal;
    closeModal("cartModal");
    const gdprBox = $("#gdpr");
    if (gdprBox) gdprBox.open = true;
    const anchor = targetId ? $(`#${targetId}`) : gdprBox;
    if (anchor) {
      anchor.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  });

  document.addEventListener("click", (e) => {
    const target = e.target.closest("[data-close-modal]");
    if (target) closeModal(target.dataset.closeModal);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("#cartModal").hidden) closeModal("cartModal");
      if (!$("#ordersModal").hidden) closeModal("ordersModal");
    }
  });

  window.addEventListener("jacks:hours-updated", updateModalWarnings);

  // Prepínanie Donáška / Osobný odber a zoznam obcí
  populateCitySelect();
  const form = $("#orderForm");
  const saved = loadJSON(CUSTOMER_KEY, {});
  if (saved.firstName) {
    form.firstName.value = saved.firstName;
  } else if (saved.name) {
    const parts = String(saved.name).trim().split(/\s+/);
    form.firstName.value = parts[0] || "";
    if (!saved.lastName && parts.length > 1) {
      form.lastName.value = parts.slice(1).join(" ");
    }
  }
  if (saved.lastName) form.lastName.value = saved.lastName;
  if (saved.phone) form.phone.value = saved.phone;
  if (saved.email) form.email.value = saved.email;
  if (saved.city) form.city.value = saved.city;
  if (saved.street) form.street.value = saved.street;
  if (saved.houseNo) form.houseNo.value = saved.houseNo;
  if (saved.floor) form.floor.value = saved.floor;
  if (saved.deliveryType) {
    const r = form.querySelector(`input[name="deliveryType"][value="${saved.deliveryType}"]`);
    if (r) r.checked = true;
  }
  if (saved.payment) {
    const p = form.querySelector(`input[name="payment"][value="${saved.payment}"]`);
    if (p) p.checked = true;
  }

  const syncAddressVisibility = () => {
    const isPickup = form.deliveryType.value === "pickup";
    $("#orderAddressWrap").hidden = isPickup;
    form.city.required = !isPickup;
    form.street.required = !isPickup;
    form.houseNo.required = !isPickup;
  };
  form.addEventListener("change", (e) => {
    if (e.target.name === "deliveryType") {
      syncAddressVisibility();
      renderCart();
    } else if (e.target.name === "city") {
      renderCart();
    }
  });
  syncAddressVisibility();

  form.addEventListener("submit", submitOrder);
}

/* ---------- Štart ---------- */
bindEvents();
applyOrderingState();
renderCart();

if (configured && db) {
  onSnapshot(
    doc(db, "settings", "ordering"),
    (snap) => {
      const data = snap.exists() ? snap.data() : {};
      orderingMode = ["auto", "on", "off"].includes(data?.mode)
        ? data.mode
        : data?.enabled === false
          ? "off"
          : "auto";
      orderingPausedMsg = data?.message || DEFAULT_PAUSED_MESSAGE;
      applyOrderingState();
    },
    (err) => {
      console.warn("Načítanie stavu online objednávok zlyhalo:", err);
    }
  );
}

if (configured && auth) {
  onAuthStateChanged(auth, (user) => {
    if (!user) {
      signInAnonymously(auth).catch((err) => console.error("Anonymné prihlásenie zlyhalo:", err));
      return;
    }
    currentUid = user.uid;
    subscribeMyOrders(currentUid);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !currentUid) return;
    syncMyOrdersOnce(currentUid);
    if (!unsubOrders) subscribeMyOrders(currentUid);
  });

  window.addEventListener("online", () => {
    if (currentUid) subscribeMyOrders(currentUid);
  });
} else {
  renderMyOrders();
}

// Živý 1-sekundový odpočet pre čakajúce objednávky (bez prepisovania celého DOM)
setInterval(() => {
  if (!myOrders.some((o) => o.status === "pending")) return;
  const now = Date.now();
  let needsFullRender = false;

  myOrders.forEach((o) => {
    if (o.status !== "pending") return;
    const card = document.querySelector(`.my-order[data-my-order-id="${CSS.escape(o.id)}"]`);
    if (o.expiresAt && now >= o.expiresAt) {
      if (!card || !card.classList.contains("my-order--expired")) {
        needsFullRender = true;
      }
      return;
    }
    if (!card) return;
    const rem = (o.expiresAt || 0) - now;
    const pct = Math.max(0, Math.min(100, (rem / ORDER_TIMEOUT_MS) * 100));
    const timerEl = card.querySelector(".my-order__timer");
    const barEl = card.querySelector(".my-order__bar > span");
    if (timerEl) timerEl.textContent = fmtMMSS(rem);
    if (barEl) barEl.style.width = `${pct.toFixed(1)}%`;
  });

  if (needsFullRender) renderMyOrders();
}, 1000);
