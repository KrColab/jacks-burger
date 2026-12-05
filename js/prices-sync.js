/* =====================================================================
   Synchronizácia dynamického cenníka (Firestore `settings/prices`)
   ===================================================================== */

import { doc, onSnapshot } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const CAT_KEYS = ["burger", "pizza", "minutky", "napoje"];

let defaultSnapshot = null;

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

    if (menuObj && (itemOverrides || depOverrides)) {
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
        });
      });

      if (itemOverrides) {
        (menuObj.prilohy?.groups || []).forEach((g) => {
          (g.items || []).forEach((it) => {
            const key = priceKeyFor("prilohy", it, g.name);
            if (typeof itemOverrides[key] === "number" && Number.isFinite(itemOverrides[key]) && itemOverrides[key] >= 0) {
              it.price = Number(itemOverrides[key].toFixed(2));
            }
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
