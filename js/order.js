/* =====================================================================
   Zákaznícky objednávkový systém (Firebase Spark: Anonymous Auth + Firestore)
   ===================================================================== */

import { getFirebaseServices, ORDER_TIMEOUT_MS } from "./firebase-config.js?v=48";
import { subscribePriceOverrides } from "./prices-sync.js?v=41";
import { subscribeScheduleOverrides } from "./schedule-sync.js?v=56";
import {
  onAuthStateChanged,
  signInAnonymously
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  increment,
  writeBatch,
  query,
  where,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const CART_KEY = "jacks_cart_v1";
const CUSTOMER_KEY = "jacks_customer_v1";
const MAX_MEALS = 20;
const MAX_ADDONS_PER_ITEM = 8;
const MAX_ADDON_QTY = 3;
const MAX_ORDER_LINES = 15;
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
        Click: "https://jacksburger.sk/admin/"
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
  String(s).replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const { configured, auth, db } = getFirebaseServices();

const DEFAULT_PAUSED_MESSAGE =
  "Online objednávky sú momentálne pozastavené. Objednajte prosím telefonicky na 0951 473 213.";

let cart = normalizeCart(loadJSON(CART_KEY, []));
let openAddonKey = null;
let pendingAssignAddon = null;
let currentUid = null;
let subscribedUid = null;
let myOrders = [];
let unsubOrders = null;
let resubscribeTimer = null;
const EXPIRY_VERIFY_GRACE_MS = 12000;
const PENDING_POLL_MS = 8000;
const POST_EXPIRY_POLL_WINDOW_MS = 90000;
let pendingPollTimer = null;
let visibilityRetryTimer = null;
let lastHiddenAt = 0;
let syncOrdersInFlight = false;
let syncOrdersQueued = false;
const verifiedPendingAt = new Map();
const verifyingOrderIds = new Set();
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

function removeStorageKey(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignoruj chybu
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

function normAddonQty(q) {
  const n = Math.round(Number(q));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_ADDON_QTY, n);
}

function addonsTotalCount(addons) {
  return (addons || []).reduce((sum, a) => sum + normAddonQty(a?.qty), 0);
}

function formatAddonLabel(a) {
  const q = normAddonQty(a?.qty);
  const name = String(a?.name || "");
  return q > 1 ? `${q}× ${name}` : name;
}

function calcItemPrice(basePrice, addons, deposit = 0) {
  const extra = (addons || []).reduce((sum, a) => sum + Number(a.price || 0) * normAddonQty(a?.qty), 0);
  return Number((Number(basePrice || 0) + Number(deposit || 0) + extra).toFixed(2));
}

function normalizeCart(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((it) => {
    const addons = Array.isArray(it.addons)
      ? it.addons.map((a) => ({ name: String(a.name), price: Number(a.price), qty: normAddonQty(a.qty) }))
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
      addons,
      unitAddons: Array.isArray(it.unitAddons) ? it.unitAddons : undefined
    };
    const sauces = normalizeItemSauces(item, qty);
    item.sauces = sauces;
    item.sauce = sauces[0] || "";
    const unitAddons = normalizeItemUnitAddons(item, qty);
    item.unitAddons = unitAddons;
    if (isCustomizable(item)) {
      item.addons = unitAddons[0] || [];
      item.price = calcItemPrice(basePrice, item.addons, deposit);
    }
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

function cloneAddonsList(list) {
  return Array.isArray(list)
    ? list.map((a) => ({ name: String(a.name), price: Number(a.price), qty: normAddonQty(a.qty) }))
    : [];
}

function normalizeItemUnitAddons(it, qty) {
  if (!isCustomizable(it)) return [];
  const count = Math.max(1, Number(qty || it.qty || 1));
  let src;
  if (Array.isArray(it.unitAddons)) {
    src = it.unitAddons.map((slot) => cloneAddonsList(slot));
  } else if (Array.isArray(it.addons) && it.addons.length) {
    src = Array.from({ length: count }, () => cloneAddonsList(it.addons));
  } else {
    src = [];
  }
  const out = src.slice(0, count);
  while (out.length < count) out.push([]);
  return out;
}

function unitWord(it) {
  if (isMenuBurger(it)) return "menu";
  if (it.cat === "pizza") return "pizza";
  return "burger";
}

function calcItemTotal(it) {
  if (isCustomizable(it)) {
    const units = normalizeItemUnitAddons(it, it.qty);
    const dep = Number(it.deposit || 0);
    return Number(
      units.reduce((sum, addons) => sum + calcItemPrice(it.basePrice, addons, dep), 0).toFixed(2)
    );
  }
  return Number((Number(it.price || 0) * Number(it.qty || 1)).toFixed(2));
}

function addonsSignature(addons) {
  return (addons || [])
    .map((a) => `${a.name}:${Number(a.price).toFixed(2)}:${normAddonQty(a.qty)}`)
    .sort()
    .join("|");
}

function getCustomizableTargets(allowedCats) {
  const out = [];
  cart.forEach((it, idx) => {
    if (!isCustomizable(it) || !allowedCats.includes(it.cat)) return;
    const units = normalizeItemUnitAddons(it, it.qty);
    for (let u = 0; u < it.qty; u += 1) {
      out.push({ it, idx, unit: u, addons: units[u] });
    }
  });
  return out;
}

function getMenuSauces() {
  const grp = MENU?.prilohy?.groups?.find((g) => /omáčky/i.test(g.name || ""));
  const soldOutSauces = new Set(
    (grp?.items || []).filter((x) => x.soldOut).map((x) => x.name)
  );
  const base =
    typeof MENU !== "undefined" && Array.isArray(MENU.burger?.menuSauces) && MENU.burger.menuSauces.length
      ? MENU.burger.menuSauces
      : grp
        ? grp.items.map((x) => x.name)
        : ["Kečup", "Tatárska omáčka"];
  const avail = base.filter((s) => !soldOutSauces.has(s));
  return avail.length ? avail : base;
}

function getAddonGroups(cat = "") {
  if (typeof MENU === "undefined" || !Array.isArray(MENU.prilohy?.groups)) return [];
  return MENU.prilohy.groups
    .filter((g) => g.addon)
    .map((g) => ({
      ...g,
      items: (g.items || []).filter((a) => !a.soldOut && (!cat || !a.for || a.for.includes(cat))),
    }))
    .filter((g) => g.items.length > 0);
}

function isItemSoldOut(name, cat = "") {
  if (typeof MENU === "undefined") return false;
  const rawName = String(name || "").trim();
  const clean = rawName.replace(/\s*\(Menu\)$/, "").trim();
  const resolvedCat = cat || detectCat(rawName);
  if (resolvedCat === "burger") {
    return Boolean(MENU.burger?.items?.find((x) => x.name === clean)?.soldOut);
  }
  if (resolvedCat === "pizza" || resolvedCat === "minutky" || resolvedCat === "napoje") {
    return Boolean(MENU[resolvedCat]?.items?.find((x) => x.name === rawName)?.soldOut);
  }
  if (resolvedCat === "prilohy") {
    for (const g of MENU.prilohy?.groups || []) {
      if (g.addon) continue;
      const m = (g.items || []).find((x) => x.name === rawName);
      if (m) return Boolean(m.soldOut);
    }
  }
  return false;
}

function cartCount() {
  return cart.reduce((sum, it) => sum + it.qty, 0);
}

function cartTotal() {
  return Number(cart.reduce((sum, it) => sum + calcItemTotal(it), 0).toFixed(2));
}

function cartDepositTotal() {
  return Number(cart.reduce((sum, it) => sum + Number(it.deposit || 0) * it.qty, 0).toFixed(2));
}

function refreshCartPricesFromMenu() {
  if (typeof MENU === "undefined" || !cart.length) {
    return { changed: false, removedCount: 0, removedAddonsCount: 0, removedSaucesCount: 0 };
  }
  let changed = false;
  let removedCount = 0;
  let removedAddonsCount = 0;
  let removedSaucesCount = 0;
  const availableSauces = new Set(getMenuSauces());
  const verified = [];

  cart.forEach((it) => {
    const rawName = String(it?.name || "").trim();
    const clean = rawName.replace(/\s*\(Menu\)$/, "").trim();
    const cat = detectCat(rawName);
    if (!cat) {
      removedCount += 1;
      changed = true;
      return;
    }

    if (it.cat !== cat) {
      it.cat = cat;
      changed = true;
    }

    const rawQty = Number(it.qty);
    const nextQty = Number.isFinite(rawQty) ? Math.max(1, Math.min(50, Math.round(rawQty))) : 1;
    if (nextQty !== it.qty) {
      it.qty = nextQty;
      changed = true;
    }

    let found = false;
    let nextBase = it.basePrice;
    if (cat === "burger") {
      const m = MENU.burger?.items?.find((x) => x.name === clean);
      if (m && !m.soldOut) {
        found = true;
        const asMenu = it.variant === "menu" || /\(Menu\)$/.test(rawName);
        const expectedName = asMenu ? `${clean} (Menu)` : clean;
        const expectedVariant = asMenu ? "menu" : "";
        if (it.name !== expectedName) {
          it.name = expectedName;
          changed = true;
        }
        if ((it.variant || "") !== expectedVariant) {
          it.variant = expectedVariant;
          changed = true;
        }
        nextBase = asMenu
          ? Number((Number(m.price) + Number(MENU.burger.menuExtra || 0)).toFixed(2))
          : Number(m.price);
      }
    } else if (cat === "pizza" || cat === "minutky" || cat === "napoje") {
      const m = MENU[cat]?.items?.find((x) => x.name === rawName);
      if (m && !m.soldOut) {
        found = true;
        if (it.name !== rawName) {
          it.name = rawName;
          changed = true;
        }
        if (it.variant) {
          it.variant = "";
          changed = true;
        }
        nextBase = Number(m.price);
      }
    } else if (cat === "prilohy") {
      for (const g of MENU.prilohy?.groups || []) {
        if (g.addon) continue;
        const m = (g.items || []).find((x) => x.name === rawName);
        if (m && !m.soldOut) {
          found = true;
          if (it.name !== rawName) {
            it.name = rawName;
            changed = true;
          }
          if (it.variant) {
            it.variant = "";
            changed = true;
          }
          nextBase = Number(m.price);
          break;
        }
      }
    }

    if (!found) {
      removedCount += 1;
      changed = true;
      return;
    }

    if (nextBase !== it.basePrice) {
      it.basePrice = nextBase;
      changed = true;
    }

    const nextDep = cat === "napoje" ? detectDeposit(it.name) : 0;
    if (nextDep !== Number(it.deposit || 0)) {
      it.deposit = nextDep;
      changed = true;
    }

    if (isCustomizable(it)) {
      const addonMap = new Map();
      getAddonGroups(it.cat).forEach((g) => {
        (g.items || []).forEach((a) => addonMap.set(a.name, Number(a.price)));
      });
      const units = normalizeItemUnitAddons(it, it.qty);
      const cleanUnits = units.map((slot) => {
        const seen = new Set();
        const out = [];
        slot.forEach((a) => {
          const aName = String(a?.name || "");
          if (!addonMap.has(aName)) {
            removedAddonsCount += 1;
            changed = true;
            return;
          }
          if (seen.has(aName) || out.length >= MAX_ADDONS_PER_ITEM) {
            changed = true;
            return;
          }
          seen.add(aName);
          const expectedAddonPrice = addonMap.get(aName);
          const expectedQty = normAddonQty(a?.qty);
          if (expectedAddonPrice !== Number(a.price) || expectedQty !== Number(a?.qty || 1)) changed = true;
          out.push({ name: aName, price: expectedAddonPrice, qty: expectedQty });
        });
        return out;
      });
      it.unitAddons = cleanUnits;
      it.addons = cleanUnits[0] || [];
    } else {
      if ((Array.isArray(it.addons) && it.addons.length) || (Array.isArray(it.unitAddons) && it.unitAddons.some((u) => u.length))) {
        changed = true;
      }
      it.addons = [];
      it.unitAddons = [];
    }

    if (isMenuBurger(it)) {
      const sauces = normalizeItemSauces(it, it.qty);
      const nextSauces = sauces.map((s) => {
        if (s && !availableSauces.has(s)) {
          removedSaucesCount += 1;
          changed = true;
          return "";
        }
        return s;
      });
      it.sauces = nextSauces;
      it.sauce = nextSauces[0] || "";
    }

    const nextUnitPrice = calcItemPrice(it.basePrice, it.addons, it.deposit || 0);
    if (nextUnitPrice !== it.price) {
      it.price = nextUnitPrice;
      changed = true;
    }
    verified.push(it);
  });

  if (removedCount > 0) cart = verified;
  if (changed) saveJSON(CART_KEY, cart);
  return { changed, removedCount, removedAddonsCount, removedSaucesCount };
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
  if (isItemSoldOut(name, resolvedCat)) {
    showToast("Táto položka je momentálne vypredaná.");
    return false;
  }
  if (isMeal({ cat: resolvedCat }) && cartMealCount() >= MAX_MEALS) {
    showToast(
      `Maximálny limit je ${MAX_MEALS} jedál na jednu online objednávku. Pri väčšej objednávke zavolajte na 0951 473 213.`,
      "Zavrieť",
      () => { hideToast(); }
    );
    return false;
  }
  const dep = Number(deposit || detectDeposit(name) || 0);
  const idx = cart.findIndex(
    (it) =>
      it.name === name &&
      (it.variant || "") === (variant || "") &&
      (it.cat || "") === resolvedCat &&
      Number(it.deposit || 0) === dep
  );
  if (idx >= 0) {
    cart[idx].qty += 1;
    if (isMenuBurger(cart[idx])) {
      cart[idx].sauces = normalizeItemSauces(cart[idx], cart[idx].qty);
      cart[idx].sauce = cart[idx].sauces[0] || "";
    }
    if (isCustomizable(cart[idx])) {
      cart[idx].unitAddons = normalizeItemUnitAddons(cart[idx], cart[idx].qty);
      cart[idx].addons = cart[idx].unitAddons[0] || [];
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
      addons: [],
      unitAddons: []
    };
    if (isMenuBurger(newItem)) {
      newItem.sauces = [""];
    }
    if (isCustomizable(newItem)) {
      newItem.unitAddons = [[]];
    }
    cart.push(newItem);
  }
  saveJSON(CART_KEY, cart);
  window.dispatchEvent(
    new CustomEvent("jacks:analytics", {
      detail: { event: "add_cart", itemName: String(name || "").slice(0, 80) }
    })
  );
  renderCart();
  triggerCartBump();
  showToast(`Pridané: ${name}`);
  return true;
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

function addAddonToItem(cartIdx, unitIdx, addonName, addonPrice) {
  const it = cart[cartIdx];
  if (!it || !isCustomizable(it)) return false;
  const addonAvailable = getAddonGroups(it.cat).some((g) => (g.items || []).some((a) => a.name === addonName));
  if (!addonAvailable) {
    showToast("Táto príloha je momentálne vypredaná.");
    return false;
  }
  it.unitAddons = normalizeItemUnitAddons(it, it.qty);
  const slot = it.unitAddons[unitIdx];
  if (!slot) return false;
  const existing = slot.find((a) => a.name === addonName);
  let nextQty = 1;
  if (existing) {
    const currQty = normAddonQty(existing.qty);
    if (currQty >= MAX_ADDON_QTY) {
      showToast(`Na jedno jedlo je možné pridať maximálne ${MAX_ADDON_QTY}× ${addonName}.`);
      return "max_qty";
    }
    nextQty = currQty + 1;
    existing.qty = nextQty;
    existing.price = Number(addonPrice);
  } else {
    if (slot.length >= MAX_ADDONS_PER_ITEM) {
      showToast(`Na jedno jedlo je možné pridať maximálne ${MAX_ADDONS_PER_ITEM} druhov príloh.`);
      return "limit";
    }
    slot.push({ name: addonName, price: Number(addonPrice), qty: 1 });
  }
  it.addons = it.unitAddons[0] || [];
  it.price = calcItemPrice(it.basePrice, it.addons, it.deposit || 0);
  saveJSON(CART_KEY, cart);
  renderCart();
  return nextQty;
}

function changeAddonQty(cartIdx, unitIdx, addonName, addonPrice, delta) {
  if (delta > 0) {
    addAddonToItem(cartIdx, unitIdx, addonName, addonPrice);
    return;
  }
  const it = cart[cartIdx];
  if (!it || !isCustomizable(it)) return;
  it.unitAddons = normalizeItemUnitAddons(it, it.qty);
  const slot = it.unitAddons[unitIdx];
  if (!slot) return;
  const existsIdx = slot.findIndex((a) => a.name === addonName);
  if (existsIdx < 0) return;
  const nextQty = normAddonQty(slot[existsIdx].qty) - 1;
  if (nextQty <= 0) {
    slot.splice(existsIdx, 1);
  } else {
    slot[existsIdx].qty = nextQty;
  }
  it.addons = it.unitAddons[0] || [];
  it.price = calcItemPrice(it.basePrice, it.addons, it.deposit || 0);
  saveJSON(CART_KEY, cart);
  renderCart();
}

function removeAddonFromItem(cartIdx, unitIdx, addonName) {
  const it = cart[cartIdx];
  if (!it || !isCustomizable(it)) return;
  it.unitAddons = normalizeItemUnitAddons(it, it.qty);
  if (!it.unitAddons[unitIdx]) return;
  it.unitAddons[unitIdx] = it.unitAddons[unitIdx].filter((a) => a.name !== addonName);
  it.addons = it.unitAddons[0] || [];
  it.price = calcItemPrice(it.basePrice, it.addons, it.deposit || 0);
  saveJSON(CART_KEY, cart);
  renderCart();
}

function adjustOpenIdxAfterRemoval(removedIdx) {
  if (!openAddonKey) return;
  const [openIdx, openUnit] = openAddonKey.split(":").map(Number);
  if (openIdx === removedIdx) {
    openAddonKey = null;
  } else if (openIdx > removedIdx) {
    openAddonKey = `${openIdx - 1}:${openUnit}`;
  }
}

function changeQty(idx, delta) {
  if (!cart[idx]) return;
  if (delta > 0 && isMeal(cart[idx]) && cartMealCount() + delta > MAX_MEALS) {
    showToast(
      `Maximálny limit je ${MAX_MEALS} jedál na jednu online objednávku. Pri väčšej objednávke zavolajte na 0951 473 213.`,
      "Zavrieť",
      () => { hideToast(); }
    );
    return;
  }
  cart[idx].qty += delta;
  if (cart[idx].qty <= 0) {
    cart.splice(idx, 1);
    adjustOpenIdxAfterRemoval(idx);
  } else {
    if (isMenuBurger(cart[idx])) {
      cart[idx].sauces = normalizeItemSauces(cart[idx], cart[idx].qty);
      cart[idx].sauce = cart[idx].sauces[0] || "";
    }
    if (isCustomizable(cart[idx])) {
      cart[idx].unitAddons = normalizeItemUnitAddons(cart[idx], cart[idx].qty);
      cart[idx].addons = cart[idx].unitAddons[0] || [];
      cart[idx].price = calcItemPrice(cart[idx].basePrice, cart[idx].addons, cart[idx].deposit || 0);
    }
    if (openAddonKey && openAddonKey.startsWith(`${idx}:`)) {
      const openUnit = Number(openAddonKey.split(":")[1]);
      if (openUnit >= cart[idx].qty) openAddonKey = null;
    }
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

function renderAddonPillsHTML(addons, idx, unitIdx, isPickerOpen = false) {
  return (addons || [])
    .map((a) => {
      const q = normAddonQty(a.qty);
      if (isPickerOpen) {
        return `<span class="cart-addon-pill cart-addon-pill--locked">
          <span class="addon-chip__lbl">${q > 1 ? `<b>${q}×</b> ` : "+ "}${esc(a.name)} <small>+${eur(a.price * q)}</small></span>
        </span>`;
      }
      return `<span class="addon-chip addon-chip--qty cart-addon-pill">
        <span class="addon-chip__lbl">${esc(a.name)} <small>+${eur(a.price * q)}</small></span>
        <button type="button" class="addon-chip__step" data-pick-idx="${idx}" data-pick-unit="${unitIdx}" data-pick-name="${esc(a.name)}" data-pick-price="${a.price}" data-pick-delta="-1" aria-label="Odobrať ${esc(a.name)}">−</button>
        <span class="addon-chip__qty">${q}×</span>
        <button type="button" class="addon-chip__step" data-pick-idx="${idx}" data-pick-unit="${unitIdx}" data-pick-name="${esc(a.name)}" data-pick-price="${a.price}" data-pick-delta="1" aria-label="Pridať ${esc(a.name)}" ${q >= MAX_ADDON_QTY ? "disabled" : ""}>+</button>
      </span>`;
    })
    .join("");
}

function addonPickerHTML(it, idx, unitIdx = 0) {
  const groups = getAddonGroups(it.cat);
  if (!groups.length) return "";
  const unitList = normalizeItemUnitAddons(it, it.qty);
  const qtyMap = new Map((unitList[unitIdx] || []).map((a) => [a.name, normAddonQty(a.qty)]));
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
              const q = qtyMap.get(a.name) || 0;
              if (q === 0) {
                return `<button type="button" class="addon-chip" aria-pressed="false" data-pick-idx="${idx}" data-pick-unit="${unitIdx}" data-pick-name="${esc(a.name)}" data-pick-price="${a.price}" data-pick-delta="1">
                    <span>${esc(a.name)}</span>
                    <small>+${eur(a.price)}</small>
                  </button>`;
              }
              return `<span class="addon-chip addon-chip--qty">
                  <span class="addon-chip__lbl">${esc(a.name)} <small>+${eur(a.price)}</small></span>
                  <button type="button" class="addon-chip__step" data-pick-idx="${idx}" data-pick-unit="${unitIdx}" data-pick-name="${esc(a.name)}" data-pick-price="${a.price}" data-pick-delta="-1" aria-label="Odobrať ${esc(a.name)}">−</button>
                  <span class="addon-chip__qty">${q}×</span>
                  <button type="button" class="addon-chip__step" data-pick-idx="${idx}" data-pick-unit="${unitIdx}" data-pick-name="${esc(a.name)}" data-pick-price="${a.price}" data-pick-delta="1" aria-label="Pridať ${esc(a.name)}" ${q >= MAX_ADDON_QTY ? "disabled" : ""}>+</button>
                </span>`;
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

  const barCartBtn = $("#barCartBtn");
  const barEmptyBtn = $("#barMenuBtn") || $("#barCallBtn");
  const stickyFoot = $("#cartStickyFoot");
  const stickyTotalEl = $("#cartStickyTotal");
  if (barCartBtn && barEmptyBtn) {
    if (count > 0) {
      barCartBtn.textContent = `Košík (${count} ks · ${eur(cartTotal())})`;
      barCartBtn.hidden = false;
      barEmptyBtn.hidden = true;
    } else {
      barCartBtn.hidden = true;
      barEmptyBtn.hidden = false;
    }
  }

  const listEl = $("#cartItems");
  const summaryEl = $("#cartSummary");
  const formEl = $("#orderForm");

  if (!cart.length) {
    openAddonKey = null;
    pendingAssignAddon = null;
    listEl.innerHTML = `<div class="cart-empty"><strong>Košík je prázdny</strong>Vyberte si burger, pizzu alebo minútky z menu a kliknite na tlačidlo pri položke.</div>`;
    summaryEl.hidden = true;
    formEl.hidden = true;
    if (stickyFoot) stickyFoot.hidden = true;
    updateModalWarnings();
    return;
  }

  let assignHTML = "";
  if (pendingAssignAddon) {
    const allowedCats = pendingAssignAddon.allowedCats || ["burger", "pizza"];
    const targets = getCustomizableTargets(allowedCats);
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
          .map(({ it, idx, unit, addons }) => {
            const existing = (addons || []).find((a) => a.name === pendingAssignAddon.name);
            const q = existing ? normAddonQty(existing.qty) : 0;
            const maxed = q >= MAX_ADDON_QTY;
            const numLabel = it.qty > 1 ? ` (${unit + 1}. ${unitWord(it)})` : "";
            const stateNote = maxed ? ` (max ${MAX_ADDON_QTY}×)` : q > 0 ? ` (${q}×)` : "";
            return `<button type="button" class="addon-assign__btn" data-assign-idx="${idx}" data-assign-unit="${unit}" ${maxed ? "disabled" : ""}>
                  ${esc(it.name)}${numLabel}${stateNote}
                </button>`;
          })
          .join("")}
          </div>
        </div>`;
    }
  }

  const mealsAtLimit = cartMealCount() >= MAX_MEALS;
  listEl.innerHTML =
    assignHTML +
    cart
      .map((it, idx) => {
        const customizable = isCustomizable(it);
        const isMenu = isMenuBurger(it);
        const menuSauces = getMenuSauces();
        const itemSauces = normalizeItemSauces(it, it.qty);
        const unitAddons = customizable ? normalizeItemUnitAddons(it, it.qty) : [];
        const rowTotal = calcItemTotal(it);
        const plusDisabled = isMeal(it) && mealsAtLimit;

        let subHTML = "";
        let detailsHTML = "";

        if (customizable && it.qty > 1) {
          const hasAnyAddon = unitAddons.some((u) => u.length > 0);
          subHTML = `${hasAnyAddon ? "základ " : ""}${eur(it.basePrice)} / ks`;

          detailsHTML = `<div class="cart-units">
            ${unitAddons
              .map((uAddons, uIdx) => {
                const uPrice = calcItemPrice(it.basePrice, uAddons, it.deposit || 0);
                const uSauce = itemSauces[uIdx] || "";
                const unitKey = `${idx}:${uIdx}`;
                const chipsHTML = renderAddonPillsHTML(uAddons, idx, uIdx, openAddonKey === unitKey);
                const addonCount = addonsTotalCount(uAddons);
                const sauceRowHTML = isMenu
                  ? `<div class="cart-unit__sauce">
                       <label class="cart-sauce__lbl cart-sauce__lbl--num" for="cartSauce-${idx}-${uIdx}">Omáčka *</label>
                       <select id="cartSauce-${idx}-${uIdx}" class="cart-sauce__select${!uSauce ? " is-empty" : ""}" data-sauce-idx="${idx}" data-sauce-slot="${uIdx}" required>
                         <option value="">— Vyberte omáčku —</option>
                         ${menuSauces
                           .map((s) => `<option value="${esc(s)}"${uSauce === s ? " selected" : ""}>${esc(s)}</option>`)
                           .join("")}
                       </select>
                     </div>`
                  : "";
                const unitPickerHTML = openAddonKey === unitKey ? addonPickerHTML(it, idx, uIdx) : "";
                return `<div class="cart-unit">
                  <div class="cart-unit__head">
                    <span class="cart-unit__title">${uIdx + 1}. ${unitWord(it)}</span>
                    <span class="cart-unit__price${uAddons.length ? " has-addons" : ""}">${eur(uPrice)}</span>
                  </div>
                  ${sauceRowHTML}
                  <div class="cart-unit__extras">
                    ${chipsHTML ? `<div class="cart-addons">${chipsHTML}</div>` : ""}
                    <button type="button" class="cart-addon-btn" data-toggle-addons="${idx}" data-toggle-unit="${uIdx}" aria-expanded="${openAddonKey === unitKey}">
                      ${addonCount ? `Prílohy (${addonCount})` : "+ Prílohy"}
                    </button>
                  </div>
                  ${unitPickerHTML}
                </div>`;
              })
              .join("")}
          </div>`;
        } else {
          subHTML =
            Number(it.deposit) > 0
              ? `${eur(it.basePrice)} + záloha ${eur(it.deposit)} / ks`
              : `${eur(it.price)} / ks`;

          const addons = unitAddons[0] || [];
          const unitKey = `${idx}:0`;
          const addonChips = renderAddonPillsHTML(addons, idx, 0, openAddonKey === unitKey);
          const addonCount = addonsTotalCount(addons);

          const extrasHTML = customizable
            ? `<div class="cart-row__extras">
                 ${addonChips ? `<div class="cart-addons">${addonChips}</div>` : ""}
                 <button type="button" class="cart-addon-btn" data-toggle-addons="${idx}" data-toggle-unit="0" aria-expanded="${openAddonKey === unitKey}">
                   ${addonCount ? `Prílohy (${addonCount})` : "+ Prílohy"}
                 </button>
               </div>`
            : "";

          const menuSauceHTML = isMenu
            ? `<div class="cart-row__sauces">
                 <div class="cart-row__sauce">
                   <label class="cart-sauce__lbl" for="cartSauce-${idx}-0">Omáčka k hranolkám *</label>
                   <select id="cartSauce-${idx}-0" class="cart-sauce__select${!itemSauces[0] ? " is-empty" : ""}" data-sauce-idx="${idx}" data-sauce-slot="0" required>
                     <option value="">— Vyberte omáčku —</option>
                     ${menuSauces
                       .map((s) => `<option value="${esc(s)}"${itemSauces[0] === s ? " selected" : ""}>${esc(s)}</option>`)
                       .join("")}
                   </select>
                 </div>
               </div>`
            : "";

          const pickerHTML = customizable && openAddonKey === unitKey ? addonPickerHTML(it, idx, 0) : "";
          detailsHTML = `${menuSauceHTML}${extrasHTML}${pickerHTML}`;
        }

        return `
        <div class="cart-row">
          <div class="cart-row__top">
            <div class="cart-row__info">
              <div class="cart-row__name">${esc(it.name)}</div>
              <div class="cart-row__sub">${subHTML}</div>
            </div>
            <button type="button" class="cart-row__del" data-del-idx="${idx}" aria-label="Odstrániť položku">×</button>
          </div>
          <div class="cart-row__bar">
            <div class="cart-row__qty">
              <button type="button" class="qty-btn" data-qty-idx="${idx}" data-qty-d="-1" aria-label="Odobrať kus">−</button>
              <span class="qty-val">${it.qty}</span>
              <button type="button" class="qty-btn" data-qty-idx="${idx}" data-qty-d="1" aria-label="Pridať kus"${plusDisabled ? ` disabled title="Maximálne ${MAX_MEALS} jedál na objednávku"` : ""}>+</button>
            </div>
            <span class="cart-row__price">${eur(rowTotal)}</span>
          </div>
          ${detailsHTML}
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
  if (stickyTotalEl) stickyTotalEl.textContent = eur(grandTotal);
  if (stickyFoot) {
    stickyFoot.hidden = false;
    requestAnimationFrame(syncCartStickyFoot);
  }
  updateModalWarnings();
}

function syncCartStickyFoot() {
  const modal = $("#cartModal");
  const foot = $("#cartStickyFoot");
  if (!modal || !foot || foot.hidden || !modal.open) return;

  const activeEl = document.activeElement;
  const isTyping = Boolean(
    activeEl &&
      modal.contains(activeEl) &&
      activeEl.matches('input:not([type="radio"]):not([type="checkbox"]), textarea, select')
  );

  const modalBody = modal.querySelector(".omodal__body");
  const submitBtn = $("#orderSubmitBtn");
  let submitVisible = false;
  if (modalBody && submitBtn && !submitBtn.closest("[hidden]")) {
    const bodyRect = modalBody.getBoundingClientRect();
    const btnRect = submitBtn.getBoundingClientRect();
    submitVisible = btnRect.height > 0 && btnRect.top <= bodyRect.bottom - 18;
  }

  const shouldHide = isTyping || submitVisible;
  foot.classList.toggle("is-hidden", shouldHide);
  foot.inert = shouldHide;
}

function applyOrderingState() {
  const banner = $("#orderingPausedBanner");
  const textEl = $("#orderingPausedText");
  const isPaused = orderingMode === "off";
  if (typeof window !== "undefined") {
    window.JACKS_ORDERING = { mode: orderingMode, paused: isPaused };
    window.dispatchEvent(
      new CustomEvent("jacks:ordering-updated", { detail: { mode: orderingMode, paused: isPaused } })
    );
  }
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

function hasPendingOrder() {
  return myOrders.some((o) => effectiveStatus(o) === "pending");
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
  const hasPending = hasPendingOrder();
  const pendingWarn = $("#cartPendingWarn");
  if (pendingWarn) {
    pendingWarn.hidden = !hasPending || isManuallyPaused || closedByHours;
  }
  $("#cartConfigWarn").hidden = configured;
  const submitBtn = $("#orderSubmitBtn");
  if (submitBtn) {
    submitBtn.disabled = !configured || isManuallyPaused || closedByHours || hasPending || isSubmittingOrder;
    if (isSubmittingOrder) {
      submitBtn.textContent = "Odosielam…";
    } else if (isManuallyPaused) {
      submitBtn.textContent = "Online objednávky sú pozastavené";
    } else if (closedByHours) {
      submitBtn.textContent = hoursState.reason === "cutoff" ? "Online objednávky na dnes uzavreté" : "Mimo otváracej doby";
    } else if (hasPending) {
      submitBtn.textContent = "Čaká sa na potvrdenie objednávky";
    } else {
      submitBtn.textContent = "Objednávka s povinnosťou platby";
    }
  }
}

let supportsDisplayTransition;
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay());
}

async function waitFiniteAnimations(el, timeoutMs = 400) {
  if (typeof el.getAnimations !== "function") return;
  const anims = el
    .getAnimations({ subtree: true })
    .filter((a) => a.effect?.getTiming?.().iterations !== Infinity);
  if (anims.length === 0) return;
  await Promise.race([
    Promise.allSettled(anims.map((a) => a.finished)),
    new Promise((r) => setTimeout(r, timeoutMs))
  ]);
}

const addBtnTimers = new WeakMap();
function flashAddButton(btn) {
  if (!btn) return;
  if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.textContent;
  btn.textContent = "✓ Pridané";
  btn.classList.add("is-added");
  const prev = addBtnTimers.get(btn);
  if (prev) clearTimeout(prev);
  addBtnTimers.set(
    btn,
    setTimeout(() => {
      if (btn.dataset.origLabel) btn.textContent = btn.dataset.origLabel;
      btn.classList.remove("is-added");
      addBtnTimers.delete(btn);
    }, 650)
  );
}

function triggerCartBump() {
  const targets = [$("#cartCount"), $("#barCartBtn")];
  for (const el of targets) {
    if (!el || el.hidden) continue;
    el.classList.remove("is-bump");
    void el.offsetWidth;
    el.classList.add("is-bump");
    el.addEventListener("animationend", () => el.classList.remove("is-bump"), { once: true });
  }
}

async function hideToast() {
  clearTimeout(toastTimer);
  const el = $("#orderToast");
  if (!el || el.hidden) return;
  if (canTransitionDisplay()) {
    el.hidden = true;
    return;
  }
  if (el.hasAttribute("data-closing")) return;
  el.setAttribute("data-closing", "");
  await waitFiniteAnimations(el, 350);
  if (!el.hasAttribute("data-closing")) return;
  el.removeAttribute("data-closing");
  el.hidden = true;
}

function showToast(text, actionLabel = "Otvoriť košík", onAction = null) {
  const el = $("#orderToast");
  if (!el) return;
  el.innerHTML = `<span>${esc(text)}</span><button type="button" id="toastActionBtn">${esc(actionLabel)}</button>`;
  el.removeAttribute("data-closing");
  el.hidden = false;
  $("#toastActionBtn").onclick = () => {
    hideToast();
    if (onAction) {
      onAction();
    } else {
      openModal("cartModal");
    }
  };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    hideToast();
  }, 3400);
}

/* ---------- Modály ---------- */
function openModal(id) {
  const modal = $("#" + id);
  if (!modal) return;
  modal.removeAttribute("data-closing");
  if (id === "cartModal") renderCart();
  if (id === "ordersModal") {
    renderMyOrders();
    if (currentUid) syncMyOrdersOnce(currentUid);
  }
  if (!modal.open) modal.showModal();
  if (id === "cartModal") requestAnimationFrame(syncCartStickyFoot);
  const heading = modal.querySelector(".omodal__title[tabindex]");
  if (heading) heading.focus({ preventScroll: true });
}

async function closeModal(id, { immediate = false } = {}) {
  const modal = $("#" + id);
  if (!modal || !modal.open) return;
  if (immediate || supportsTopLayerExit()) {
    modal.removeAttribute("data-closing");
    modal.close();
    return;
  }
  if (modal.hasAttribute("data-closing")) return;
  modal.setAttribute("data-closing", "");
  await waitFiniteAnimations(modal, 400);
  if (!modal.hasAttribute("data-closing")) return;
  modal.removeAttribute("data-closing");
  if (modal.open) modal.close();
}

for (const dialog of document.querySelectorAll("dialog.omodal")) {
  dialog.addEventListener("cancel", (e) => {
    if (supportsTopLayerExit()) return;
    e.preventDefault();
    closeModal(dialog.id);
  });
}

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
      if (pressedOutside && dialog.open && isOutsideDialog(e, dialog)) closeModal(dialog.id);
      pressedOutside = false;
    });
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

function effectiveStatus(order, now = Date.now()) {
  if (order.status === "pending" && order.expiresAt && now >= order.expiresAt) {
    const lastVerified = verifiedPendingAt.get(order.id) || 0;
    if (lastVerified >= order.expiresAt || now >= order.expiresAt + EXPIRY_VERIFY_GRACE_MS) {
      return "expired";
    }
    return "pending";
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
  updateModalWarnings();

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
                 <span>${rem <= 0 ? "Overujem potvrdenie prevádzkou…" : "Čakáme na potvrdenie kuchyne"}</span>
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
              ? `<div class="my-order__addons">+ ${it.addons.map((a) => esc(formatAddonLabel(a))).join(", + ")}</div>`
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
  syncPendingPollTimer();
}

function sortMyOrders(list) {
  return list.toSorted((a, b) => {
    const ta = a.createdAt?.toMillis?.() ?? a.localCreatedAt ?? (a.expiresAt ? a.expiresAt - ORDER_TIMEOUT_MS : 0);
    const tb = b.createdAt?.toMillis?.() ?? b.localCreatedAt ?? (b.expiresAt ? b.expiresAt - ORDER_TIMEOUT_MS : 0);
    return tb - ta;
  });
}

function mergeOrdersWithOptimistic(serverDocs) {
  const now = Date.now();
  const byId = new Map(serverDocs.map((o) => [o.id, o]));
  myOrders.forEach((o) => {
    if (
      o.status === "pending" &&
      o.localCreatedAt &&
      now - o.localCreatedAt < 15000 &&
      !byId.has(o.id)
    ) {
      byId.set(o.id, o);
    }
  });
  return sortMyOrders(Array.from(byId.values()));
}

function getOrdersNeedingPoll(now = Date.now()) {
  return myOrders.filter(
    (o) =>
      o.status === "pending" &&
      (!o.expiresAt || now < o.expiresAt + POST_EXPIRY_POLL_WINDOW_MS)
  );
}

function stopPendingPollTimer() {
  if (pendingPollTimer) {
    clearInterval(pendingPollTimer);
    pendingPollTimer = null;
  }
}

function syncPendingPollTimer() {
  if (!db || !currentUid || document.visibilityState === "hidden" || getOrdersNeedingPoll().length === 0) {
    stopPendingPollTimer();
    return;
  }
  if (pendingPollTimer) return;
  pendingPollTimer = setInterval(() => {
    if (document.visibilityState === "hidden" || !currentUid) {
      stopPendingPollTimer();
      return;
    }
    const list = getOrdersNeedingPoll();
    if (!list.length) {
      stopPendingPollTimer();
      return;
    }
    const now = Date.now();
    list.forEach((o) => {
      const last = verifiedPendingAt.get(o.id) || 0;
      if (now - last >= 4000) {
        verifyOrderFromServer(o.id);
      }
    });
  }, PENDING_POLL_MS);
}

async function verifyOrderFromServer(orderId) {
  if (!db || !orderId || verifyingOrderIds.has(orderId)) return;
  verifyingOrderIds.add(orderId);
  try {
    const snap = await getDocFromServer(doc(db, "orders", orderId));
    verifiedPendingAt.set(orderId, Date.now());
    if (snap.exists()) {
      const fresh = { id: snap.id, ...snap.data() };
      const idx = myOrders.findIndex((o) => o.id === fresh.id);
      if (idx >= 0) {
        const next = myOrders.slice();
        next[idx] = fresh;
        myOrders = sortMyOrders(next);
      } else {
        myOrders = sortMyOrders([...myOrders, fresh]);
      }
      renderMyOrders();
    }
  } catch (err) {
    console.warn("Overenie stavu objednávky na serveri zlyhalo:", err);
  } finally {
    verifyingOrderIds.delete(orderId);
    syncPendingPollTimer();
  }
}

async function syncMyOrdersOnce(uid) {
  if (!db || !uid) return;
  if (syncOrdersInFlight) {
    syncOrdersQueued = true;
    return;
  }
  syncOrdersInFlight = true;
  try {
    const q = query(collection(db, "orders"), where("customerUid", "==", uid));
    let snap;
    try {
      snap = await getDocsFromServer(q);
    } catch {
      snap = await getDocs(q);
    }
    const now = Date.now();
    const fromCache = Boolean(snap.metadata?.fromCache);
    const serverDocs = snap.docs.map((d) => {
      if (!fromCache) verifiedPendingAt.set(d.id, now);
      return { id: d.id, ...d.data() };
    });
    myOrders = mergeOrdersWithOptimistic(serverDocs);
    renderMyOrders();
    syncPendingPollTimer();
  } catch (err) {
    console.warn("Synchronizácia objednávok zlyhala:", err);
  } finally {
    syncOrdersInFlight = false;
    if (syncOrdersQueued) {
      syncOrdersQueued = false;
      if (currentUid) syncMyOrdersOnce(currentUid);
    }
  }
}

function subscribeMyOrders(uid, { force = false } = {}) {
  if (!db || !uid) return;
  if (!force && subscribedUid === uid && unsubOrders) return;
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
      const now = Date.now();
      const fromCache = Boolean(snap.metadata?.fromCache);
      const serverDocs = snap.docs.map((d) => {
        if (!fromCache) verifiedPendingAt.set(d.id, now);
        return { id: d.id, ...d.data() };
      });
      myOrders = mergeOrdersWithOptimistic(serverDocs);
      renderMyOrders();
      syncPendingPollTimer();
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
function setFieldError(field, message) {
  if (!field) return;
  field.setAttribute("aria-invalid", "true");
  const container = field.closest(".oform__field");
  if (container && field.id) {
    const errId = `${field.id}Error`;
    let msgEl = document.getElementById(errId);
    if (!msgEl) {
      msgEl = document.createElement("span");
      msgEl.id = errId;
      msgEl.className = "oform__err";
      container.appendChild(msgEl);
    }
    msgEl.textContent = message;
    msgEl.hidden = false;
    field.setAttribute("aria-describedby", errId);
  }
  field.focus();
}

function clearFieldError(field) {
  if (!field) return;
  field.removeAttribute("aria-invalid");
  if (field.id) {
    const errId = `${field.id}Error`;
    if (field.getAttribute("aria-describedby") === errId) {
      field.removeAttribute("aria-describedby");
    }
    const msgEl = document.getElementById(errId);
    if (msgEl) {
      msgEl.textContent = "";
      msgEl.hidden = true;
    }
  }
}

function clearAllFieldErrors(form) {
  if (!form) return;
  form.querySelectorAll("[aria-invalid]").forEach((el) => clearFieldError(el));
}

async function submitOrder(e) {
  e.preventDefault();
  const errEl = $("#orderFormError");
  errEl.hidden = true;
  clearAllFieldErrors(e.currentTarget);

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
  if (hasPendingOrder()) {
    errEl.textContent = "Máte odoslanú objednávku, ktorá čaká na potvrdenie prevádzkou. Ďalšiu môžete odoslať až po jej prijatí, zamietnutí alebo vypršaní.";
    errEl.hidden = false;
    return;
  }
  const priceCheck = refreshCartPricesFromMenu();
  const hasSoldOutChanges =
    priceCheck.removedCount > 0 || priceCheck.removedAddonsCount > 0 || priceCheck.removedSaucesCount > 0;
  if (priceCheck.changed || hasSoldOutChanges) {
    renderCart();
  }
  if (hasSoldOutChanges) {
    errEl.textContent = "Niektoré položky alebo prílohy v košíku sú momentálne vypredané alebo sa zmenila ich ponuka. Skontrolujte prosím košík a odošlite objednávku znova.";
    errEl.hidden = false;
    return;
  }
  if (!cart.length) {
    errEl.textContent = "Košík je prázdny.";
    errEl.hidden = false;
    return;
  }
  if (cartMealCount() > MAX_MEALS) {
    errEl.textContent = `V jednej online objednávke je možné objednať maximálne ${MAX_MEALS} jedál. Pre väčšiu objednávku nám zavolajte na 0951 473 213.`;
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
    setFieldError(form.firstName, "Zadajte prosím meno.");
    return;
  }
  if (lastName.length < 2) {
    setFieldError(form.lastName, "Zadajte prosím priezvisko.");
    return;
  }
  if (phone.replace(/\D/g, "").length < 9) {
    setFieldError(form.phone, "Zadajte prosím platné telefónne číslo.");
    return;
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setFieldError(form.email, "Zadajte prosím platnú e-mailovú adresu alebo pole nechajte prázdne.");
    return;
  }

  let deliv = calcDelivery(deliveryType, city);
  if (deliveryType === "delivery") {
    if (!city || deliv.missingCity) {
      setFieldError(form.city, "Vyberte prosím obec doručenia.");
      return;
    }
    if (street.length < 2) {
      setFieldError(form.street, "Zadajte prosím ulicu alebo adresu.");
      return;
    }
    if (!houseNo) {
      setFieldError(form.houseNo, "Zadajte prosím číslo domu.");
      return;
    }
    if (deliv.needsMeal) {
      errEl.textContent = "Na donášku je potrebné objednať aspoň 1 jedlo (burger, pizzu alebo minútku).";
      errEl.hidden = false;
      return;
    }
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

    const items = [];
    cart.forEach((it) => {
      if (!isCustomizable(it) || it.qty <= 1) {
        const saucesList = isMenuBurger(it) ? normalizeItemSauces(it, it.qty).filter(Boolean) : [];
        const sauceSummary = formatSauceGroups(saucesList).join(", ");
        const unitAddons = isCustomizable(it) ? normalizeItemUnitAddons(it, it.qty)[0] || [] : [];
        const unitPrice = isCustomizable(it)
          ? calcItemPrice(it.basePrice, unitAddons, it.deposit || 0)
          : Number(it.price);
        items.push({
          name: it.name,
          price: unitPrice,
          qty: Number(it.qty),
          ...(Number(it.deposit) > 0 ? { deposit: Number(it.deposit) } : {}),
          ...(it.variant ? { variant: it.variant } : {}),
          ...(sauceSummary ? { sauce: sauceSummary } : {}),
          ...(saucesList.length ? { sauces: saucesList } : {}),
          ...(unitAddons.length
            ? {
                addons: unitAddons.map((a) => {
                  const q = normAddonQty(a.qty);
                  return { name: a.name, price: Number(a.price), ...(q > 1 ? { qty: q } : {}) };
                })
              }
            : {})
        });
        return;
      }

      const units = normalizeItemUnitAddons(it, it.qty);
      const unitSauces = isMenuBurger(it) ? normalizeItemSauces(it, it.qty) : [];
      const groups = new Map();
      for (let u = 0; u < it.qty; u += 1) {
        const addons = units[u] || [];
        const sig = addonsSignature(addons);
        if (!groups.has(sig)) {
          groups.set(sig, { addons, sauces: [], qty: 0 });
        }
        const g = groups.get(sig);
        g.qty += 1;
        if (unitSauces[u]) g.sauces.push(unitSauces[u]);
      }
      groups.forEach((g) => {
        const sauceSummary = formatSauceGroups(g.sauces).join(", ");
        items.push({
          name: it.name,
          price: calcItemPrice(it.basePrice, g.addons, it.deposit || 0),
          qty: g.qty,
          ...(Number(it.deposit) > 0 ? { deposit: Number(it.deposit) } : {}),
          ...(it.variant ? { variant: it.variant } : {}),
          ...(sauceSummary ? { sauce: sauceSummary } : {}),
          ...(g.sauces.length ? { sauces: g.sauces } : {}),
          ...(g.addons.length
            ? {
                addons: g.addons.map((a) => {
                  const q = normAddonQty(a.qty);
                  return { name: a.name, price: Number(a.price), ...(q > 1 ? { qty: q } : {}) };
                })
              }
            : {})
        });
      });
    });

    if (items.length > MAX_ORDER_LINES) {
      errEl.textContent = `V jednej online objednávke môže byť maximálne ${MAX_ORDER_LINES} rôznych položiek alebo kombinácií. Pre väčšiu objednávku nám zavolajte na 0951 473 213.`;
      errEl.hidden = false;
      return;
    }

    const subtotal = Number(items.reduce((sum, it) => sum + Number(it.price) * Number(it.qty), 0).toFixed(2));
    const deliveryFee = Number(deliv.fee.toFixed(2));
    const total = Number((subtotal + deliveryFee).toFixed(2));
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

    const orderRef = doc(collection(db, "orders"));
    const batch = writeBatch(db);
    batch.set(orderRef, newOrderPayload);
    batch.set(doc(db, "customerLocks", currentUid), {
      orderId: orderRef.id,
      expiresAt,
      createdAt: serverTimestamp()
    });
    await batch.commit();
    const orderedNames = items
      .flatMap((it) =>
        Array.from({ length: Math.min(5, Math.max(1, Number(it.qty || 1))) }, () =>
          String(it.name || "").trim().slice(0, 80)
        )
      )
      .filter(Boolean)
      .slice(0, 20);
    window.dispatchEvent(
      new CustomEvent("jacks:analytics", { detail: { event: "order_submit", items: orderedNames } })
    );
    if (!window.__jacksPulseReady && db && auth?.currentUser?.isAnonymous) {
      const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bratislava" }).format(new Date());
      setDoc(
        doc(db, "stats_daily", ymd),
        { date: ymd, ev_order_submit: increment(1), updatedAt: serverTimestamp() },
        { merge: true }
      ).catch(() => {});
    }
    notifyNewOrderNtfy();

    // Okamžite pridaj lokálne (ak ešte nedorazilo z onSnapshot), aby používateľ hneď videl odpočet
    if (!myOrders.some((o) => o.id === orderRef.id)) {
      myOrders = sortMyOrders([
        ...myOrders,
        {
          id: orderRef.id,
          ...newOrderPayload,
          createdAt: null,
          localCreatedAt: Date.now()
        }
      ]);
    }
    syncPendingPollTimer();

    if (form.rememberCustomer && form.rememberCustomer.checked) {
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
    } else {
      removeStorageKey(CUSTOMER_KEY);
    }
    cart = [];
    openAddonKey = null;
    pendingAssignAddon = null;
    saveJSON(CART_KEY, cart);
    form.note.value = "";
    renderCart();
    closeModal("cartModal", { immediate: true });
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
      if (addToCart(btn.dataset.addName, btn.dataset.addPrice, btn.dataset.addVariant, btn.dataset.addCat || "", Number(btn.dataset.addDeposit || 0))) {
        flashAddButton(btn);
      }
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
    const targets = getCustomizableTargets(allowedCats);

    if (targets.length === 0) {
      const onlyBurger = allowedCats.length === 1 && allowedCats[0] === "burger";
      const onlyPizza = allowedCats.length === 1 && allowedCats[0] === "pizza";
      const msg = onlyBurger
        ? "Najprv pridajte do košíka burger"
        : onlyPizza
          ? "Najprv pridajte do košíka pizzu"
          : "Najprv pridajte do košíka burger alebo pizzu";
      showToast(msg, "Zavrieť", () => {
        hideToast();
      });
      return;
    }

    if (targets.length === 1) {
      const { it, idx, unit } = targets[0];
      const addedQty = addAddonToItem(idx, unit, addonName, addonPrice);
      if (typeof addedQty === "number") {
        triggerCartBump();
        flashAddButton(addonBtn);
        showToast(addedQty > 1 ? `Pridané k ${it.name}: ${addedQty}× ${addonName}` : `Pridané k ${it.name}: + ${addonName}`);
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
      const unit = Number(assignBtn.dataset.assignUnit || 0);
      addAddonToItem(idx, unit, pendingAssignAddon.name, pendingAssignAddon.price);
      pendingAssignAddon = null;
      renderCart();
      return;
    }
    const toggleBtn = e.target.closest("[data-toggle-addons]");
    if (toggleBtn) {
      const key = `${toggleBtn.dataset.toggleAddons}:${toggleBtn.dataset.toggleUnit || 0}`;
      openAddonKey = openAddonKey === key ? null : key;
      renderCart();
      return;
    }
    const pickBtn = e.target.closest("[data-pick-idx]");
    if (pickBtn) {
      changeAddonQty(
        Number(pickBtn.dataset.pickIdx),
        Number(pickBtn.dataset.pickUnit || 0),
        pickBtn.dataset.pickName,
        Number(pickBtn.dataset.pickPrice),
        Number(pickBtn.dataset.pickDelta || 1)
      );
      return;
    }
    const rmAddonBtn = e.target.closest("[data-rm-addon-idx]");
    if (rmAddonBtn) {
      removeAddonFromItem(
        Number(rmAddonBtn.dataset.rmAddonIdx),
        Number(rmAddonBtn.dataset.rmAddonUnit || 0),
        rmAddonBtn.dataset.rmAddonName
      );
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
  $("#barCartBtn")?.addEventListener("click", () => openModal("cartModal"));
  $("#cartScrollToFormBtn")?.addEventListener("click", () => {
    $("#orderForm")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  const cartModal = $("#cartModal");
  const cartBody = cartModal?.querySelector(".omodal__body");
  if (cartBody) {
    let scrollRaf = 0;
    cartBody.addEventListener(
      "scroll",
      () => {
        if (scrollRaf) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = 0;
          syncCartStickyFoot();
        });
      },
      { passive: true }
    );
  }
  if (cartModal) {
    cartModal.addEventListener("focusin", syncCartStickyFoot);
    cartModal.addEventListener("focusout", () => {
      setTimeout(syncCartStickyFoot, 80);
    });
  }
  window.addEventListener("resize", syncCartStickyFoot, { passive: true });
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
    closeModal("cartModal", { immediate: true });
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

  window.addEventListener("jacks:hours-updated", updateModalWarnings);

  // Prepínanie Donáška / Osobný odber a zoznam obcí
  populateCitySelect();
  const form = $("#orderForm");
  const saved = loadJSON(CUSTOMER_KEY, null);
  const hasSavedCustomer = Boolean(saved && typeof saved === "object" && Object.keys(saved).length > 0);
  if (hasSavedCustomer) {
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
  }
  if (form.rememberCustomer) {
    form.rememberCustomer.checked = hasSavedCustomer;
  }

  const syncAddressVisibility = () => {
    const isPickup = form.deliveryType.value === "pickup";
    $("#orderAddressWrap").hidden = isPickup;
    form.city.required = !isPickup;
    form.street.required = !isPickup;
    form.houseNo.required = !isPickup;
  };
  form.addEventListener("input", (e) => {
    clearFieldError(e.target);
  });
  form.addEventListener("change", (e) => {
    clearFieldError(e.target);
    if (e.target.name === "deliveryType") {
      syncAddressVisibility();
      if (e.target.value === "pickup") {
        clearFieldError(form.city);
        clearFieldError(form.street);
        clearFieldError(form.houseNo);
      }
      renderCart();
    } else if (e.target.name === "city") {
      renderCart();
    } else if (e.target.name === "rememberCustomer" && !e.target.checked) {
      removeStorageKey(CUSTOMER_KEY);
    }
  });
  syncAddressVisibility();

  form.addEventListener("submit", submitOrder);
}

/* ---------- Štart ---------- */
refreshCartPricesFromMenu();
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
  subscribePriceOverrides(db, () => {
    const res = refreshCartPricesFromMenu();
    populateCitySelect();
    renderCart();
    if (res.removedCount > 0 || res.removedAddonsCount > 0 || res.removedSaucesCount > 0) {
      showToast("Niektoré položky alebo prílohy v košíku sa práve vypredali a boli upravené.");
    }
  });
  subscribeScheduleOverrides(db, () => {
    updateModalWarnings();
  });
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
    if (document.hidden) {
      lastHiddenAt = Date.now();
      stopPendingPollTimer();
      if (visibilityRetryTimer) {
        clearTimeout(visibilityRetryTimer);
        visibilityRetryTimer = null;
      }
      return;
    }
    if (!currentUid) return;
    const hiddenFor = lastHiddenAt ? Date.now() - lastHiddenAt : 0;
    if (!unsubOrders || hiddenFor >= 20000) {
      subscribeMyOrders(currentUid, { force: true });
    }
    syncMyOrdersOnce(currentUid);
    if (visibilityRetryTimer) clearTimeout(visibilityRetryTimer);
    if (myOrders.some((o) => o.status === "pending")) {
      visibilityRetryTimer = setTimeout(() => {
        visibilityRetryTimer = null;
        if (!document.hidden && currentUid) {
          syncMyOrdersOnce(currentUid);
        }
      }, 2000);
    }
    syncPendingPollTimer();
  });

  window.addEventListener("online", () => {
    if (!currentUid) return;
    subscribeMyOrders(currentUid, { force: true });
    syncMyOrdersOnce(currentUid);
    syncPendingPollTimer();
  });

  window.addEventListener("pageshow", (e) => {
    if (!e.persisted || !currentUid) return;
    subscribeMyOrders(currentUid, { force: true });
    syncMyOrdersOnce(currentUid);
    syncPendingPollTimer();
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
    const st = effectiveStatus(o, now);
    if (o.expiresAt && now >= o.expiresAt) {
      if ((verifiedPendingAt.get(o.id) || 0) < o.expiresAt && !verifyingOrderIds.has(o.id)) {
        verifyOrderFromServer(o.id);
      }
      if (st === "expired") {
        if (!card || !card.classList.contains("my-order--expired")) {
          needsFullRender = true;
        }
        return;
      }
      if (card) {
        const timerEl = card.querySelector(".my-order__timer");
        const barEl = card.querySelector(".my-order__bar > span");
        const labelEl = card.querySelector(".my-order__countdown-row > span:first-child");
        if (timerEl) timerEl.textContent = "00:00";
        if (barEl) barEl.style.width = "0.0%";
        if (labelEl) labelEl.textContent = "Overujem potvrdenie prevádzkou…";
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
