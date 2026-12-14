/* =====================================================================
   Anonymná štatistika návštevnosti bez cookies (GDPR-čistá)
   - Bez cookies, IP adries, UA stringov a bez trvalých ID naprieč dňami
   - Iba dočasné náhodné ID v sessionStorage počas jednej návštevy
   ===================================================================== */

import { getFirebaseServices } from "./firebase-config.js?v=48";
import {
  onAuthStateChanged,
  signInAnonymously
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  doc,
  setDoc,
  deleteDoc,
  increment,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const SID_KEY = "jacks_sid_v1";
const SESSION_DAY_KEY = "jacks_sv_v1";
const HEARTBEAT_MS = 30000;

const EVENT_FIELD_MAP = {
  tab_burger: "ev_tab_burger",
  tab_pizza: "ev_tab_pizza",
  add_cart: "ev_add_cart",
  call_click: "ev_call_click",
  order_submit: "ev_order_submit"
};

function generateSessionId() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
  } catch {
    // fallback nižšie
  }
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 24; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function getOrCreateSessionId() {
  try {
    const existing = sessionStorage.getItem(SID_KEY);
    if (existing && /^[a-zA-Z0-9_-]{12,64}$/.test(existing)) {
      return existing;
    }
    const created = generateSessionId();
    sessionStorage.setItem(SID_KEY, created);
    return created;
  } catch {
    return generateSessionId();
  }
}

function bratislavaDateAndHour(nowDate = new Date()) {
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Bratislava"
  }).format(nowDate);
  const hourPart = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Bratislava",
    hour: "2-digit",
    hour12: false
  })
    .formatToParts(nowDate)
    .find((p) => p.type === "hour")?.value;
  const hNum = Math.max(0, Math.min(23, Number(hourPart || 0) % 24));
  const hourField = `h_${String(hNum).padStart(2, "0")}`;
  return { ymd, hourField };
}

function classifySource() {
  try {
    const params = new URLSearchParams(window.location.search);
    const utm = (params.get("utm_source") || "").trim().toLowerCase();
    const refHost = document.referrer ? new URL(document.referrer).hostname.toLowerCase() : "";
    const signal = `${utm} ${refHost}`;

    if (/(instagram|ig\.me|l\.instagram)/.test(signal)) return "src_instagram";
    if (/(facebook|fb\.com|fb\.me|l\.facebook|m\.facebook|lm\.facebook)/.test(signal)) return "src_facebook";
    if (/(^|\s|\.)google\./.test(signal) || /\bgoogle\b/.test(utm)) return "src_google";
  } catch {
    // neplatný referrer -> priamy vstup
  }
  return "src_direct";
}

function classifyDevice() {
  const narrow = typeof window !== "undefined" && window.innerWidth <= 860;
  const touchUa = typeof navigator !== "undefined" && /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
  return narrow || touchUa ? "mobile" : "desktop";
}

const { configured, auth, db } = getFirebaseServices();

if (configured && auth && db) {
  const sid = getOrCreateSessionId();
  const device = classifyDevice();
  const pendingEvents = [];
  const lastEventAt = new Map();

  let currentUid = null;
  let isStaffOrAdmin = false;
  let pageviewSent = false;
  let heartbeatTimer = null;
  let lastHeartbeatSentAt = 0;

  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const writePresence = () => {
    if (!currentUid || isStaffOrAdmin || document.visibilityState === "hidden") return;
    lastHeartbeatSentAt = Date.now();
    setDoc(doc(db, "stats_live", sid), {
      uid: currentUid,
      lastActive: serverTimestamp(),
      device
    }).catch(() => {});
  };

  const deletePresence = () => {
    if (!currentUid || isStaffOrAdmin) return;
    deleteDoc(doc(db, "stats_live", sid)).catch(() => {});
  };

  const startHeartbeat = () => {
    if (heartbeatTimer || !currentUid || isStaffOrAdmin) return;
    heartbeatTimer = setInterval(writePresence, HEARTBEAT_MS);
  };

  const trackPageviewAndSession = () => {
    if (pageviewSent || !currentUid || isStaffOrAdmin) return;
    pageviewSent = true;

    const { ymd, hourField } = bratislavaDateAndHour();
    let isNewDailySession = false;
    try {
      isNewDailySession = sessionStorage.getItem(SESSION_DAY_KEY) !== ymd;
      if (isNewDailySession) sessionStorage.setItem(SESSION_DAY_KEY, ymd);
    } catch {
      isNewDailySession = true;
    }

    const payload = {
      date: ymd,
      pageviews: increment(1),
      updatedAt: serverTimestamp()
    };

    if (isNewDailySession) {
      payload.sessions = increment(1);
      payload[classifySource()] = increment(1);
      payload[device === "mobile" ? "dev_mobile" : "dev_desktop"] = increment(1);
      payload[hourField] = increment(1);
    }

    setDoc(doc(db, "stats_daily", ymd), payload, { merge: true }).catch(() => {});
  };

  const sendEventField = (field) => {
    if (!currentUid || isStaffOrAdmin || !field) return;
    const { ymd } = bratislavaDateAndHour();
    setDoc(
      doc(db, "stats_daily", ymd),
      {
        date: ymd,
        [field]: increment(1),
        updatedAt: serverTimestamp()
      },
      { merge: true }
    ).catch(() => {});
  };

  const trackEvent = (eventKey) => {
    if (isStaffOrAdmin) return;
    const field = EVENT_FIELD_MAP[eventKey];
    if (!field) return;

    const now = Date.now();
    const prev = lastEventAt.get(eventKey) || 0;
    const minGap = eventKey === "tab_burger" || eventKey === "tab_pizza" ? 600 : 250;
    if (now - prev < minGap) return;
    lastEventAt.set(eventKey, now);

    if (!currentUid) {
      if (pendingEvents.length < 20) pendingEvents.push(field);
      return;
    }
    sendEventField(field);
  };

  window.addEventListener("jacks:analytics", (e) => {
    const ev = e?.detail?.event;
    if (ev) trackEvent(ev);
  });

  document.addEventListener("click", (e) => {
    const telLink = e.target.closest('a[href^="tel:"]');
    if (telLink) trackEvent("call_click");
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      stopHeartbeat();
      return;
    }
    if (currentUid && !isStaffOrAdmin) {
      if (Date.now() - lastHeartbeatSentAt >= 5000) {
        writePresence();
      }
      startHeartbeat();
    }
  });

  window.addEventListener("pagehide", () => {
    stopHeartbeat();
    deletePresence();
  });

  onAuthStateChanged(auth, (user) => {
    if (!user) {
      // Mierny fallback ak by sa order.js ešte neprihlásil anonymne
      setTimeout(() => {
        if (!auth.currentUser) {
          signInAnonymously(auth).catch(() => {});
        }
      }, 400);
      return;
    }
    if (!user.isAnonymous) {
      // Prihláseného admina / kuchyňu nezapočítavame do návštevnosti zákazníkov
      isStaffOrAdmin = true;
      stopHeartbeat();
      return;
    }

    isStaffOrAdmin = false;
    currentUid = user.uid;
    trackPageviewAndSession();
    writePresence();
    startHeartbeat();

    while (pendingEvents.length > 0) {
      const f = pendingEvents.shift();
      sendEventField(f);
    }
  });
}
