/* =====================================================================
   Synchronizácia pracovnej doby, voľna a oznamu (Firestore `settings/schedule`)
   ===================================================================== */

import {
  doc,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const DAY_NAMES = ["Nedeľa", "Pondelok", "Utorok", "Streda", "Štvrtok", "Piatok", "Sobota"];
let defaultSnapshot = null;

function isValidTime(val) {
  if (typeof val !== "string" || !/^\d{2}:\d{2}$/.test(val)) return false;
  const [h, m] = val.split(":").map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function isValidYMD(val) {
  if (typeof val !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const [y, m, d] = val.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function cloneHours(arr, fallbackArr = null) {
  return Array.from({ length: 7 }, (_, i) => {
    const src = Array.isArray(arr) ? arr[i] : null;
    const fb = Array.isArray(fallbackArr) ? fallbackArr[i] : null;
    const open = isValidTime(src?.open) ? src.open : null;
    const close = isValidTime(src?.close) ? src.close : null;
    const validPair = open && close && open < close;
    let orderClose = null;
    if (validPair) {
      if (isValidTime(src?.orderClose) && src.orderClose > open && src.orderClose <= close) {
        orderClose = src.orderClose;
      } else if (src?.orderClose === undefined && isValidTime(fb?.orderClose) && fb.orderClose > open) {
        orderClose = fb.orderClose <= close ? fb.orderClose : close;
      }
    }
    return {
      day: typeof src?.day === "string" && src.day ? src.day : DAY_NAMES[i],
      open: validPair ? open : null,
      close: validPair ? close : null,
      orderClose
    };
  });
}

function cloneSpecialHours(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const s of arr) {
    if (!s || typeof s !== "object") continue;
    const rawFrom = s.date || s.from || "";
    const rawTo = s.date || s.to || rawFrom;
    if (!isValidYMD(rawFrom)) continue;
    const to = isValidYMD(rawTo) && rawTo >= rawFrom ? rawTo : rawFrom;
    const open = isValidTime(s.open) ? s.open : null;
    const close = isValidTime(s.close) ? s.close : null;
    const validPair = open && close && open < close;
    out.push({
      from: rawFrom,
      to,
      open: validPair ? open : null,
      close: validPair ? close : null,
      note: String(s.note || "").trim().slice(0, 80)
    });
    if (out.length >= 40) break;
  }
  return out;
}

function cloneAnnouncement(a) {
  const src = a && typeof a === "object" ? a : {};
  const type = ["info", "warning", "closed"].includes(src.type) ? src.type : "info";
  const from = isValidYMD(src.from) ? src.from : "";
  const to = isValidYMD(src.to) && (!from || src.to >= from) ? src.to : "";
  return {
    enabled: Boolean(src.enabled),
    type,
    title: String(src.title || "").trim().slice(0, 80),
    text: String(src.text || "").trim().slice(0, 300),
    from,
    to,
    closable: Boolean(src.closable)
  };
}

export function getDefaultScheduleSnapshot() {
  if (defaultSnapshot) {
    return {
      hours: cloneHours(defaultSnapshot.hours),
      specialHours: cloneSpecialHours(defaultSnapshot.specialHours),
      announcement: cloneAnnouncement(defaultSnapshot.announcement)
    };
  }
  const h = typeof HOURS !== "undefined" ? HOURS : [];
  const sp = typeof SPECIAL_HOURS !== "undefined" ? SPECIAL_HOURS : [];
  const ann = typeof ANNOUNCEMENT !== "undefined" ? ANNOUNCEMENT : {};
  defaultSnapshot = {
    hours: cloneHours(h),
    specialHours: cloneSpecialHours(sp),
    announcement: cloneAnnouncement(ann)
  };
  return getDefaultScheduleSnapshot();
}

export function normalizeScheduleData(data, defaults = getDefaultScheduleSnapshot()) {
  const base = defaults || getDefaultScheduleSnapshot();
  if (!data || typeof data !== "object") {
    return {
      hours: cloneHours(base.hours),
      specialHours: cloneSpecialHours(base.specialHours),
      announcement: cloneAnnouncement(base.announcement)
    };
  }

  const hours = Array.isArray(data.hours) && data.hours.length === 7
    ? cloneHours(data.hours, base.hours).map((item, i) => ({
        day: base.hours[i]?.day || DAY_NAMES[i],
        open: item.open,
        close: item.close,
        orderClose: item.orderClose
      }))
    : cloneHours(base.hours);

  const specialHours = Array.isArray(data.specialHours)
    ? cloneSpecialHours(data.specialHours)
    : cloneSpecialHours(base.specialHours);

  const announcement = data.announcement && typeof data.announcement === "object"
    ? cloneAnnouncement(data.announcement)
    : cloneAnnouncement(base.announcement);

  return { hours, specialHours, announcement };
}

export function applyScheduleOverrides(data) {
  const defaults = getDefaultScheduleSnapshot();
  const norm = normalizeScheduleData(data, defaults);

  if (typeof HOURS !== "undefined" && Array.isArray(HOURS)) {
    norm.hours.forEach((entry, idx) => {
      if (!HOURS[idx]) return;
      HOURS[idx].open = entry.open;
      HOURS[idx].close = entry.close;
      HOURS[idx].orderClose = entry.orderClose;
    });
  }

  if (typeof SPECIAL_HOURS !== "undefined" && Array.isArray(SPECIAL_HOURS)) {
    SPECIAL_HOURS.splice(0, SPECIAL_HOURS.length, ...norm.specialHours);
  }

  if (typeof ANNOUNCEMENT !== "undefined" && ANNOUNCEMENT && typeof ANNOUNCEMENT === "object") {
    Object.assign(ANNOUNCEMENT, norm.announcement);
  }

  window.dispatchEvent(new CustomEvent("jacks:schedule-updated", { detail: norm }));
}

export function subscribeScheduleOverrides(db, onApplied) {
  if (!db) return null;
  getDefaultScheduleSnapshot();
  return onSnapshot(
    doc(db, "settings", "schedule"),
    (snap) => {
      const payload = snap.exists() ? snap.data() : null;
      applyScheduleOverrides(payload);
      if (typeof onApplied === "function") onApplied(payload);
    },
    (err) => {
      console.warn("Načítanie rozvrhu zlyhalo:", err);
    }
  );
}
