/* =====================================================================
   Synchronizácia dynamického cenníka (Firestore `settings/prices`)
   ===================================================================== */

import {
  doc,
  getDoc,
  setDoc,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const CAT_KEYS = ["burger", "pizza", "minutky", "napoje"];

let defaultSnapshot = null;

function round2(n) {
  return Number(Number(n || 0).toFixed(2));
}

function stableStringify(val) {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(",")}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(val[k])}`).join(",")}}`;
}

export function buildPriceCatalog({ excludeSoldOut = false } = {}) {
  const menuObj = typeof MENU !== "undefined" ? MENU : null;
  const delivArr = typeof DELIVERY !== "undefined" ? DELIVERY : null;
  const items = {};
  const deposits = {};
  const meals = {};
  const customizable = {};
  const burgerAddons = {};
  const pizzaAddons = {};
  const delivery = {};

  if (menuObj) {
    const menuExtra = round2(menuObj.burger?.menuExtra || 0);
    (menuObj.burger?.items || []).forEach((it) => {
      if (excludeSoldOut && it.soldOut) return;
      const base = round2(it.price);
      const menuName = `${it.name} (Menu)`;
      items[it.name] = base;
      items[menuName] = round2(base + menuExtra);
      meals[it.name] = true;
      meals[menuName] = true;
      customizable[it.name] = "burger";
      customizable[menuName] = "burger";
    });

    (menuObj.pizza?.items || []).forEach((it) => {
      if (excludeSoldOut && it.soldOut) return;
      items[it.name] = round2(it.price);
      meals[it.name] = true;
      customizable[it.name] = "pizza";
    });

    (menuObj.minutky?.items || []).forEach((it) => {
      if (excludeSoldOut && it.soldOut) return;
      items[it.name] = round2(it.price);
      meals[it.name] = true;
    });

    (menuObj.napoje?.items || []).forEach((it) => {
      if (excludeSoldOut && it.soldOut) return;
      const dep = round2(it.deposit || 0);
      items[it.name] = round2(Number(it.price || 0) + dep);
      if (dep > 0) deposits[it.name] = dep;
    });

    (menuObj.prilohy?.groups || []).forEach((g) => {
      (g.items || []).forEach((it) => {
        if (excludeSoldOut && it.soldOut) return;
        const p = round2(it.price);
        if (g.addon) {
          const targets = Array.isArray(it.for) && it.for.length ? it.for : ["burger", "pizza"];
          if (targets.includes("burger")) burgerAddons[it.name] = p;
          if (targets.includes("pizza")) pizzaAddons[it.name] = p;
        } else {
          items[it.name] = p;
        }
      });
    });
  }

  (delivArr || []).forEach((z) => {
    const fee = round2(z.fee || 0);
    const freeFrom = Math.max(1, Math.round(Number(z.freeFromMeals || 1)));
    String(z.places || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean)
      .forEach((place) => {
        delivery[place] = { fee, freeFrom };
      });
  });

  return { items, deposits, meals, customizable, burgerAddons, pizzaAddons, delivery };
}

export function catalogSignature(cat) {
  if (!cat || typeof cat !== "object") return "";
  return stableStringify({
    items: cat.items || {},
    deposits: cat.deposits || {},
    meals: cat.meals || {},
    customizable: cat.customizable || {},
    burgerAddons: cat.burgerAddons || {},
    pizzaAddons: cat.pizzaAddons || {},
    delivery: cat.delivery || {}
  });
}

export async function syncPriceCatalog(db) {
  if (!db) return false;
  const cat = buildPriceCatalog({ excludeSoldOut: true });
  await setDoc(doc(db, "settings", "catalog"), {
    ...cat,
    updatedAt: serverTimestamp()
  });
  return true;
}

export async function ensurePriceCatalogSynced(db) {
  if (!db) return false;
  try {
    const expected = buildPriceCatalog({ excludeSoldOut: true });
    const snap = await getDoc(doc(db, "settings", "catalog"));
    if (snap.exists() && catalogSignature(snap.data()) === catalogSignature(expected)) {
      return false;
    }
    await syncPriceCatalog(db);
    return true;
  } catch (err) {
    console.warn("Synchronizácia cenového katalógu zlyhala:", err);
    return false;
  }
}

export function priceKeyFor(catKey, item, groupName = "") {
  const name = String(item?.name || "");
  if (catKey === "prilohy") {
    const targets = Array.isArray(item?.for) && item.for.length ? `::${item.for.join(",")}` : "";
    return `prilohy::${String(groupName || "")}::${name}${targets}`;
  }
  return `${catKey}::${name}`;
}

export function getDefaultPricesSnapshot() {
  if (defaultSnapshot) return defaultSnapshot;
  const menuObj = typeof MENU !== "undefined" ? MENU : null;
  const delivArr = typeof DELIVERY !== "undefined" ? DELIVERY : null;
  const items = {};
  const deposits = {};
  const depositDescs = {};

  if (menuObj) {
    CAT_KEYS.forEach((catKey) => {
      (menuObj[catKey]?.items || []).forEach((it) => {
        const key = priceKeyFor(catKey, it);
        items[key] = Number(it.price || 0);
        if (catKey === "napoje") {
          deposits[key] = Number(it.deposit || 0);
          depositDescs[key] = String(it.desc || "");
        }
      });
    });

    (menuObj.prilohy?.groups || []).forEach((g) => {
      (g.items || []).forEach((it) => {
        const key = priceKeyFor("prilohy", it, g.name);
        items[key] = Number(it.price || 0);
      });
    });
  }

  const delivery = (delivArr || []).map((z) => ({
    fee: Number(z.fee || 0),
    label: String(z.label || "")
  }));

  defaultSnapshot = {
    burgerMenuExtra: Number(menuObj?.burger?.menuExtra || 0),
    items,
    deposits,
    depositDescs,
    delivery
  };
  return defaultSnapshot;
}

function formatEurPlain(n) {
  return `${Number(n).toFixed(2).replace(".", ",")} €`;
}

function updateDepositDesc(baseDesc, newDeposit) {
  const txt = String(baseDesc || "");
  if (!txt) return "";
  if (/\+\s*\d+(?:[.,]\d+)?\s*€/.test(txt)) {
    return txt.replace(/\+\s*\d+(?:[.,]\d+)?\s*€/, `+${formatEurPlain(newDeposit)}`);
  }
  return newDeposit > 0 ? `${txt} · záloha +${formatEurPlain(newDeposit)}` : txt;
}

export function applyPriceOverrides(data) {
  const base = getDefaultPricesSnapshot();
  const menuObj = typeof MENU !== "undefined" ? MENU : null;
  const delivArr = typeof DELIVERY !== "undefined" ? DELIVERY : null;

  // Najprv obnov východiskové hodnoty z data.js
  if (menuObj) {
    if (menuObj.burger) menuObj.burger.menuExtra = base.burgerMenuExtra;
    CAT_KEYS.forEach((catKey) => {
      (menuObj[catKey]?.items || []).forEach((it) => {
        const key = priceKeyFor(catKey, it);
        if (key in base.items) it.price = base.items[key];
        it.soldOut = false;
        if (catKey === "napoje") {
          if (key in base.deposits) it.deposit = base.deposits[key];
          if (key in base.depositDescs) it.desc = base.depositDescs[key];
        }
      });
    });
    (menuObj.prilohy?.groups || []).forEach((g) => {
      (g.items || []).forEach((it) => {
        const key = priceKeyFor("prilohy", it, g.name);
        if (key in base.items) it.price = base.items[key];
        it.soldOut = false;
      });
    });
  }

  if (delivArr) {
    base.delivery.forEach((orig, idx) => {
      if (!delivArr[idx]) return;
      delivArr[idx].fee = orig.fee;
      delivArr[idx].label = orig.label;
    });
  }

  if (data && typeof data === "object") {
    if (
      menuObj?.burger &&
      typeof data.burgerMenuExtra === "number" &&
      Number.isFinite(data.burgerMenuExtra) &&
      data.burgerMenuExtra >= 0
    ) {
      menuObj.burger.menuExtra = Number(data.burgerMenuExtra.toFixed(2));
    }

    const itemOverrides = data.items && typeof data.items === "object" ? data.items : null;
    const depOverrides = data.deposits && typeof data.deposits === "object" ? data.deposits : null;
    const soldOutOverrides = data.soldOut && typeof data.soldOut === "object" ? data.soldOut : null;

    if (menuObj && (itemOverrides || depOverrides || soldOutOverrides)) {
      CAT_KEYS.forEach((catKey) => {
        (menuObj[catKey]?.items || []).forEach((it) => {
          const key = priceKeyFor(catKey, it);
          if (itemOverrides && typeof itemOverrides[key] === "number" && Number.isFinite(itemOverrides[key]) && itemOverrides[key] >= 0) {
            it.price = Number(itemOverrides[key].toFixed(2));
          }
          if (catKey === "napoje" && depOverrides && typeof depOverrides[key] === "number" && Number.isFinite(depOverrides[key]) && depOverrides[key] >= 0) {
            const dep = Number(depOverrides[key].toFixed(2));
            it.deposit = dep;
            it.desc = updateDepositDesc(base.depositDescs[key] ?? it.desc, dep);
          }
          it.soldOut = Boolean(soldOutOverrides && soldOutOverrides[key] === true);
        });
      });

      if (itemOverrides || soldOutOverrides) {
        (menuObj.prilohy?.groups || []).forEach((g) => {
          (g.items || []).forEach((it) => {
            const key = priceKeyFor("prilohy", it, g.name);
            if (itemOverrides && typeof itemOverrides[key] === "number" && Number.isFinite(itemOverrides[key]) && itemOverrides[key] >= 0) {
              it.price = Number(itemOverrides[key].toFixed(2));
            }
            it.soldOut = Boolean(soldOutOverrides && soldOutOverrides[key] === true);
          });
        });
      }
    }

    const delivOverrides = data.delivery && typeof data.delivery === "object" ? data.delivery : null;
    if (delivArr && delivOverrides) {
      delivArr.forEach((z, idx) => {
        const nextFee = delivOverrides[String(idx)];
        if (typeof nextFee === "number" && Number.isFinite(nextFee) && nextFee >= 0) {
          const rounded = Number(nextFee.toFixed(2));
          z.fee = rounded;
          z.label = rounded === 0 ? "Zadarmo" : formatEurPlain(rounded);
        }
      });
    }
  }

  window.dispatchEvent(new CustomEvent("jacks:prices-updated"));
}

export function subscribePriceOverrides(db, onApplied) {
  if (!db) return null;
  getDefaultPricesSnapshot();
  return onSnapshot(
    doc(db, "settings", "prices"),
    (snap) => {
      applyPriceOverrides(snap.exists() ? snap.data() : null);
      if (typeof onApplied === "function") onApplied(snap.exists() ? snap.data() : null);
    },
    (err) => {
      console.warn("Načítanie dynamického cenníka zlyhalo:", err);
    }
  );
}
