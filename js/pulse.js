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
  updateDoc,
  deleteDoc,
  increment,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

if (typeof window !== "undefined") {
  window.__jacksPulseReady = true;
}

const SID_KEY = "jacks_sid_v1";
const SESSION_DAY_KEY = "jacks_sv_v1";
const SESSION_STATE_KEY = "jacks_sess_state_v1";
const HEARTBEAT_MS = 30000;
const SYNC_DEBOUNCE_MS = 600;
const VALID_TABS = ["burger", "pizza", "minutky", "prilohy", "napoje"];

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

function classifySourceKey() {
  try {
    const params = new URLSearchParams(window.location.search);
    const utm = (params.get("utm_source") || "").trim().toLowerCase();
    const refHost = document.referrer ? new URL(document.referrer).hostname.toLowerCase() : "";
    const signal = `${utm} ${refHost}`;

    if (/(instagram|ig\.me|l\.instagram)/.test(signal)) return "instagram";
    if (/(facebook|fb\.com|fb\.me|l\.facebook|m\.facebook|lm\.facebook)/.test(signal)) return "facebook";
    if (/(^|\s|\.)google\./.test(signal) || /\bgoogle\b/.test(utm)) return "google";
  } catch {
    // neplatný referrer -> priamy vstup
  }
  return "direct";
}

function initialTabKey() {
  try {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (tab && VALID_TABS.includes(tab)) return tab;
  } catch {
    // predvolená karta
  }
  return "burger";
}

function classifyDevice() {
  const narrow = typeof window !== "undefined" && window.innerWidth <= 860;
  const touchUa = typeof navigator !== "undefined" && /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
  return narrow || touchUa ? "mobile" : "desktop";
}

function createFreshSessionState(ymd, source, device) {
  return {
    date: ymd,
    source,
    device,
    pageviews: 0,
    tabs: [initialTabKey()],
    cartItems: [],
    called: false,
    ordered: false,
    createdOnServer: false
  };
}

function loadOrCreateSessionState(ymd, source, device) {
  const fallback = createFreshSessionState(ymd, source, device);
  try {
    const raw = sessionStorage.getItem(SESSION_STATE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.date !== ymd) return fallback;
    return {
      date: ymd,
      source: ["google", "facebook", "instagram", "direct"].includes(parsed.source) ? parsed.source : source,
      device: parsed.device === "mobile" || parsed.device === "desktop" ? parsed.device : device,
      pageviews: Math.max(0, Math.min(200, Math.round(Number(parsed.pageviews || 0)))),
      tabs: Array.isArray(parsed.tabs) ? parsed.tabs.filter((t) => VALID_TABS.includes(t)).slice(0, 8) : [initialTabKey()],
      cartItems: Array.isArray(parsed.cartItems) ? parsed.cartItems.map((s) => String(s).slice(0, 80)).filter(Boolean).slice(0, 20) : [],
      called: Boolean(parsed.called),
      ordered: Boolean(parsed.ordered),
      createdOnServer: Boolean(parsed.createdOnServer)
    };
  } catch {
    return fallback;
  }
}

function saveSessionState(state) {
  try {
    sessionStorage.setItem(SESSION_STATE_KEY, JSON.stringify(state));
  } catch {
    // sessionStorage nedostupné
  }
}

const { configured, auth, db } = getFirebaseServices();
const sid = getOrCreateSessionId();
const initialSource = classifySourceKey();
const device = classifyDevice();
const { ymd: initYmd } = bratislavaDateAndHour();
let sessionState = loadOrCreateSessionState(initYmd, initialSource, device);
sessionState.pageviews = Math.min(200, sessionState.pageviews + 1);
if (!sessionState.tabs.length) sessionState.tabs.push(initialTabKey());
saveSessionState(sessionState);

const pendingEvents = [];
const lastEventAt = new Map();

let currentUid = null;
let isStaffOrAdmin = false;
let pageviewSent = false;
let heartbeatTimer = null;
let syncTimer = null;
let syncInFlight = false;
let syncQueued = false;
let lastHeartbeatSentAt = 0;

function ensureCurrentSessionDate() {
  const { ymd: todayYmd } = bratislavaDateAndHour();
  if (sessionState.date === todayYmd) return;
  const fresh = createFreshSessionState(todayYmd, sessionState.source || initialSource, sessionState.device || device);
  fresh.pageviews = 1;
  sessionState = fresh;
  saveSessionState(sessionState);
}

function syncAuthFromCurrentUser() {
  if (!currentUid && auth?.currentUser?.isAnonymous) {
    currentUid = auth.currentUser.uid;
    isStaffOrAdmin = false;
  }
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

async function flushSessionSync() {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  syncAuthFromCurrentUser();
  if (!configured || !db || !currentUid || isStaffOrAdmin) return;
  if (syncInFlight) {
    syncQueued = true;
    return;
  }

  ensureCurrentSessionDate();
  syncInFlight = true;
  const docId = `${sessionState.date}_${sid}`;
  const ref = doc(db, "stats_sessions", docId);
  const safeUpdateFields = {
    tabs: sessionState.tabs.slice(0, 8),
    cartItems: sessionState.cartItems.slice(0, 20),
    lastSeenAt: serverTimestamp(),
    ...(sessionState.called ? { called: true } : {}),
    ...(sessionState.ordered ? { ordered: true } : {})
  };
  const updateFields = {
    pageviews: Math.max(1, Math.min(200, sessionState.pageviews)),
    ...safeUpdateFields
  };
  const createPayload = {
    uid: currentUid,
    date: sessionState.date,
    source: sessionState.source,
    device: sessionState.device,
    pageviews: Math.max(1, Math.min(200, sessionState.pageviews)),
    tabs: sessionState.tabs.slice(0, 8),
    cartItems: sessionState.cartItems.slice(0, 20),
    called: Boolean(sessionState.called),
    ordered: Boolean(sessionState.ordered),
    startedAt: serverTimestamp(),
    lastSeenAt: serverTimestamp()
  };

  async function tryUpdateWithFallback() {
    try {
      await updateDoc(ref, updateFields);
    } catch (err) {
      if (err?.code === "permission-denied") {
        await updateDoc(ref, safeUpdateFields);
      } else {
        throw err;
      }
    }
  }

  try {
    if (sessionState.createdOnServer) {
      try {
        await tryUpdateWithFallback();
      } catch (err) {
        if (err?.code === "not-found") {
          sessionState.createdOnServer = false;
          saveSessionState(sessionState);
          await setDoc(ref, createPayload);
          sessionState.createdOnServer = true;
          saveSessionState(sessionState);
        } else {
          throw err;
        }
      }
    } else {
      try {
        await setDoc(ref, createPayload);
        sessionState.createdOnServer = true;
        saveSessionState(sessionState);
      } catch (err) {
        if (err?.code === "permission-denied") {
          await tryUpdateWithFallback();
          sessionState.createdOnServer = true;
          saveSessionState(sessionState);
        } else {
          throw err;
        }
      }
    }
  } catch (err) {
    console.warn("[analytics] stats_sessions:", err?.code || err);
  } finally {
    syncInFlight = false;
    if (syncQueued) {
      syncQueued = false;
      flushSessionSync();
    }
  }
}

function scheduleSessionSync(immediate = false) {
  syncAuthFromCurrentUser();
  if (!configured || !db || !currentUid || isStaffOrAdmin) return;
  if (immediate) {
    flushSessionSync();
    return;
  }
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(flushSessionSync, SYNC_DEBOUNCE_MS);
}

function writePresence() {
  if (!configured || !db || !currentUid || isStaffOrAdmin || document.visibilityState === "hidden") return;
  lastHeartbeatSentAt = Date.now();
  setDoc(doc(db, "stats_live", sid), {
    uid: currentUid,
    lastActive: serverTimestamp(),
    device
  }).catch(() => {});
}

function deletePresence() {
  if (!configured || !db || !currentUid || isStaffOrAdmin) return;
  deleteDoc(doc(db, "stats_live", sid)).catch(() => {});
}

function startHeartbeat() {
  if (heartbeatTimer || !currentUid || isStaffOrAdmin) return;
  heartbeatTimer = setInterval(writePresence, HEARTBEAT_MS);
}

function trackPageviewAndSession() {
  if (!configured || !db || pageviewSent || !currentUid || isStaffOrAdmin) return;
  pageviewSent = true;

  const { ymd, hourField } = bratislavaDateAndHour();
  let isNewDailySession = false;
  try {
    isNewDailySession = sessionStorage.getItem(SESSION_DAY_KEY) !== ymd;
    if (isNewDailySession) sessionStorage.setItem(SESSION_DAY_KEY, ymd);
  } catch {
    isNewDailySession = true;
  }

  const srcField = `src_${sessionState.source}`;
  const payload = {
    date: ymd,
    pageviews: increment(1),
    updatedAt: serverTimestamp()
  };

  if (isNewDailySession) {
    payload.sessions = increment(1);
    payload[srcField] = increment(1);
    payload[device === "mobile" ? "dev_mobile" : "dev_desktop"] = increment(1);
    payload[hourField] = increment(1);
  }

  setDoc(doc(db, "stats_daily", ymd), payload, { merge: true }).catch(() => {});
  flushSessionSync();
}

function sendEventField(field) {
  syncAuthFromCurrentUser();
  if (!configured || !db || !currentUid || isStaffOrAdmin || !field) return;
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
}

function queueOrSendDailyEvent(eventKey) {
  const field = EVENT_FIELD_MAP[eventKey];
  if (!field) return;
  syncAuthFromCurrentUser();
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
}

function handleAnalyticsEvent(detail) {
  syncAuthFromCurrentUser();
  if (isStaffOrAdmin || !detail?.event) return;
  ensureCurrentSessionDate();
  const ev = detail.event;

  if (ev === "tab_view") {
    const tab = String(detail.tab || "");
    if (!VALID_TABS.includes(tab)) return;
    if (!sessionState.tabs.includes(tab) && sessionState.tabs.length < 8) {
      sessionState.tabs.push(tab);
      saveSessionState(sessionState);
      scheduleSessionSync(false);
    }
    if (tab === "burger") queueOrSendDailyEvent("tab_burger");
    else if (tab === "pizza") queueOrSendDailyEvent("tab_pizza");
    return;
  }

  if (ev === "tab_burger" || ev === "tab_pizza") {
    const tab = ev === "tab_pizza" ? "pizza" : "burger";
    if (!sessionState.tabs.includes(tab) && sessionState.tabs.length < 8) {
      sessionState.tabs.push(tab);
      saveSessionState(sessionState);
      scheduleSessionSync(false);
    }
    queueOrSendDailyEvent(ev);
    return;
  }

  if (ev === "add_cart") {
    const itemName = String(detail.itemName || "").trim().slice(0, 80);
    if (itemName && sessionState.cartItems.length < 20) {
      sessionState.cartItems.push(itemName);
      saveSessionState(sessionState);
      scheduleSessionSync(false);
    }
    queueOrSendDailyEvent("add_cart");
    return;
  }

  if (ev === "call_click") {
    if (!sessionState.called) {
      sessionState.called = true;
      saveSessionState(sessionState);
      scheduleSessionSync(true);
    }
    queueOrSendDailyEvent("call_click");
    return;
  }

  if (ev === "order_submit") {
    if (Array.isArray(detail.items) && detail.items.length && sessionState.cartItems.length === 0) {
      sessionState.cartItems = detail.items
        .map((n) => String(n || "").trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 20);
    }
    sessionState.ordered = true;
    saveSessionState(sessionState);
    scheduleSessionSync(true);
    queueOrSendDailyEvent("order_submit");
  }
}

window.addEventListener("jacks:analytics", (e) => {
  handleAnalyticsEvent(e?.detail);
});

document.addEventListener("click", (e) => {
  const telLink = e.target.closest('a[href^="tel:"]');
  if (telLink) handleAnalyticsEvent({ event: "call_click" });
});

if (configured && auth && db) {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      stopHeartbeat();
      if (syncTimer) flushSessionSync();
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
    if (syncTimer) flushSessionSync();
    deletePresence();
  });

  onAuthStateChanged(auth, (user) => {
    if (!user) {
      setTimeout(() => {
        if (!auth.currentUser) {
          signInAnonymously(auth).catch(() => {});
        }
      }, 400);
      return;
    }
    if (!user.isAnonymous) {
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
