/* =====================================================================
   Admin Dashboard – živý príjem objednávok (Firebase Auth + Firestore)
   ===================================================================== */

import { getFirebaseServices, resolveServerRole } from "./firebase-config.js?v=48";
import { subscribePriceOverrides, buildPriceCatalog, ensurePriceCatalogSynced } from "./prices-sync.js?v=41";
import {
  getDefaultScheduleSnapshot,
  normalizeScheduleData,
  subscribeScheduleOverrides
} from "./schedule-sync.js?v=56";
import {
  isWebBluetoothSupported,
  isPrinterConnected,
  getPrinterName,
  onPrinterStateChange,
  tryAutoReconnectPrinter,
  connectPrinter,
  disconnectPrinter,
  printOrderReceipt,
  printTestReceipt
} from "./printer.js?v=53";
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  collection,
  doc,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  onSnapshot,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const $ = (s, r = document) => r.querySelector(s);
const eur = (n) => Number(n).toFixed(2).replace(".", ",") + " €";
const esc = (s) =>
  String(s).replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const { configured, auth, db } = getFirebaseServices();

const ALARM_INTERVAL_MS = 7300;
const LIVE_VISITOR_TTL_MS = 75000;
const MAX_ADDON_QTY = 3;
const DEFAULT_PAUSED_MESSAGE =
  "Online objednávky sú momentálne pozastavené. Objednajte prosím telefonicky na 0951 473 213.";

let allOrders = [];
let unsubOrders = null;
let unsubSettings = null;
let unsubLiveVisitors = null;
let liveVisitorDocs = [];
let liveVisitorsTick = null;
let reconnectTimer = null;
let orderingMode = "auto";
let orderingBusy = false;
let remoteScheduleData = null;
let scheduleDraft = null;
let scheduleSaving = false;
let userRole = null; // "admin" | "staff" | null
let pricesLoaded = false;
let lastBeepAt = 0;
const resolvingIds = new Set();
const busyOrderIds = new Set();
let initialLoaded = false;
let knownPendingIds = new Set();
let expiringIds = new Set();
let activeQueryDayYMD = "";
let hiddenAt = 0;
let soundEnabled = true;
let audioCtx = null;
let chimeAudio = null;
let chimeUrl = null;
let audioUnlocked = false;
let historyFilter = "all";
let historyDateFilter = "today";
let historyPaymentFilter = "all";
let historyDeliveryFilter = "all";
let pendingConfirmAction = null;
let editState = null;

/* ---------- Registrácia Service Workera (pre iPhone PWA & notifikácie) ---------- */
if ("serviceWorker" in navigator) {
  const hadSwController = !!navigator.serviceWorker.controller;
  let reloadedForSw = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadSwController || reloadedForSw) return;
    reloadedForSw = true;
    window.location.reload();
  });
  navigator.serviceWorker.register("./sw.js").catch((err) => {
    console.warn("SW registrácia zlyhala:", err);
  });
}

/* ---------- Zvukový signál (čistý zvonivý tón + HTML5 WAV fallback pre iOS) ---------- */
const CHIME_SEQUENCE = [
  { freq: 987.77, start: 0.0, dur: 0.18 },   // B5
  { freq: 1318.51, start: 0.11, dur: 0.2 },  // E6
  { freq: 1661.22, start: 0.22, dur: 0.48 }, // G#6
  { freq: 987.77, start: 0.78, dur: 0.18 },  // B5
  { freq: 1318.51, start: 0.89, dur: 0.2 },  // E6
  { freq: 1661.22, start: 1.0, dur: 0.48 },  // G#6
  { freq: 987.77, start: 1.56, dur: 0.18 },  // B5
  { freq: 1318.51, start: 1.67, dur: 0.2 },  // E6
  { freq: 1661.22, start: 1.78, dur: 0.5 }   // G#6
];

function buildChimeWavUrl() {
  if (chimeUrl) return chimeUrl;
  const sampleRate = 44100;
  const totalSec = Math.max(...CHIME_SEQUENCE.map((n) => n.start + n.dur)) + 0.06;
  const totalSamples = Math.ceil(sampleRate * totalSec);
  const buf = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, totalSamples * 2, true);

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    let sum = 0;
    for (let j = 0; j < CHIME_SEQUENCE.length; j += 1) {
      const note = CHIME_SEQUENCE[j];
      const lt = t - note.start;
      if (lt < 0 || lt >= note.dur) continue;
      const att = lt < 0.006 ? lt / 0.006 : 1;
      const e1 = Math.exp(-lt / (note.dur * 0.55));
      const e2 = Math.exp(-lt / (note.dur * 0.3));
      const e3 = lt < 0.065 ? 1 - lt / 0.065 : 0;
      const tone =
        1.0 * Math.sin(2 * Math.PI * note.freq * lt) * e1 +
        0.52 * Math.sin(4 * Math.PI * note.freq * lt) * e2 +
        0.2 * Math.sin(6 * Math.PI * note.freq * lt) * e3;
      sum += tone * att;
    }
    const sample = Math.tanh(sum * 2.1) * 0.99;
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, clamped * 32767, true);
  }
  chimeUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  return chimeUrl;
}

function ensureChimeAudio() {
  if (chimeAudio) return chimeAudio;
  try {
    const el = new Audio(buildChimeWavUrl());
    el.preload = "auto";
    el.playsInline = true;
    el.volume = 1.0;
    chimeAudio = el;
    return chimeAudio;
  } catch {
    return null;
  }
}

function isAudioLocked() {
  if (!audioUnlocked) return true;
  if (audioCtx && audioCtx.state !== "running") return true;
  return false;
}

function unlockAudio() {
  let ctx = audioCtx;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) {
      if (!ctx) {
        ctx = new Ctx();
        audioCtx = ctx;
        ctx.onstatechange = () => {
          if (ctx.state === "running") audioUnlocked = true;
          updateSoundBtn();
        };
      }
      if (ctx.state !== "running") {
        ctx.resume()
          .then(() => {
            if (ctx.state === "running") {
              audioUnlocked = true;
              updateSoundBtn();
            }
          })
          .catch(() => {});
      } else {
        audioUnlocked = true;
      }
      try {
        const silent = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = silent;
        src.connect(ctx.destination);
        src.start(0);
      } catch {
        // ignoruj chybu tichého odomknutia
      }
    }
  } catch {
    ctx = null;
  }

  const el = ensureChimeAudio();
  if (el && !audioUnlocked) {
    try {
      el.muted = true;
      const p = el.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          el.pause();
          el.currentTime = 0;
          el.muted = false;
          audioUnlocked = true;
          updateSoundBtn();
          if (soundEnabled && hasActivePending()) checkAlarmTick(true);
        }).catch(() => {
          el.muted = false;
        });
      }
    } catch {
      el.muted = false;
    }
  }

  updateSoundBtn();
  return ctx;
}

async function playBeep() {
  if (!soundEnabled) return false;
  let played = false;
  try {
    const ctx = audioCtx || unlockAudio();
    if (ctx) {
      if (ctx.state !== "running") {
        try {
          await ctx.resume();
        } catch {
          // bez používateľského gesta môže iOS odmietnuť resume
        }
      }
      if (ctx.state === "running") {
        const startAt = ctx.currentTime + 0.02;
        let outNode = ctx.destination;

        if (typeof ctx.createWaveShaper === "function") {
          const shaper = ctx.createWaveShaper();
          const curve = new Float32Array(1024);
          for (let i = 0; i < curve.length; i += 1) {
            const x = (i * 2) / (curve.length - 1) - 1;
            curve[i] = Math.tanh(x * 2.2);
          }
          shaper.curve = curve;
          shaper.oversample = "2x";
          shaper.connect(ctx.destination);
          outNode = shaper;
        }

        const preBoost = ctx.createGain();
        preBoost.gain.setValueAtTime(2.2, startAt);
        preBoost.connect(outNode);

        const comp = typeof ctx.createDynamicsCompressor === "function" ? ctx.createDynamicsCompressor() : null;
        if (comp) {
          comp.threshold.setValueAtTime(-16, startAt);
          comp.knee.setValueAtTime(8, startAt);
          comp.ratio.setValueAtTime(16, startAt);
          comp.attack.setValueAtTime(0.002, startAt);
          comp.release.setValueAtTime(0.1, startAt);
          comp.connect(preBoost);
        }
        const dest = comp || preBoost;

        const playSineLayer = (freq, start, dur, peak) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(freq, start);
          gain.gain.setValueAtTime(0.001, start);
          gain.gain.linearRampToValueAtTime(peak, start + 0.006);
          gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
          osc.connect(gain);
          gain.connect(dest);
          osc.start(start);
          osc.stop(start + dur + 0.015);
        };

        CHIME_SEQUENCE.forEach((note) => {
          const t = startAt + note.start;
          playSineLayer(note.freq, t, note.dur, 1.0);
          playSineLayer(note.freq * 2, t, note.dur * 0.65, 0.52);
          playSineLayer(note.freq * 3, t, 0.065, 0.2);
        });
        audioUnlocked = true;
        played = true;
      }
    }
  } catch (err) {
    console.warn("Web Audio zvuk zlyhal:", err);
  }

  if (!played) {
    try {
      const el = ensureChimeAudio();
      if (el) {
        el.muted = false;
        el.currentTime = 0;
        await el.play();
        audioUnlocked = true;
        played = true;
      }
    } catch (err) {
      console.warn("HTML5 zvuk blokovaný:", err);
      audioUnlocked = false;
    }
  }

  updateSoundBtn();
  return played;
}

function hasActivePending() {
  const now = Date.now();
  return allOrders.some(
    (o) => o.status === "pending" && !resolvingIds.has(o.id) && (!o.expiresAt || o.expiresAt > now)
  );
}

function updateSoundBtn() {
  const btn = $("#soundBtn");
  if (!btn) return;
  btn.setAttribute("aria-pressed", String(soundEnabled));

  if (!soundEnabled) {
    btn.textContent = "Zvuk vypnutý";
    btn.classList.remove("btn--ringing");
    return;
  }

  const active = hasActivePending();
  if (isAudioLocked()) {
    btn.textContent = "Aktivovať zvuk";
    btn.classList.toggle("btn--ringing", active);
  } else if (active) {
    btn.textContent = "Zvoní… (stlmiť)";
    btn.classList.add("btn--ringing");
  } else {
    btn.textContent = "Zvuk zapnutý";
    btn.classList.remove("btn--ringing");
  }
}

function checkAlarmTick(force = false) {
  updateSoundBtn();
  if (!soundEnabled || $("#adminView").hidden || !hasActivePending()) return;
  const now = Date.now();
  if (force || now - lastBeepAt >= ALARM_INTERVAL_MS) {
    lastBeepAt = now;
    playBeep();
  }
}

const handleUserGesture = (e) => {
  if (!soundEnabled) return;
  if (e?.target?.closest && e.target.closest("#soundBtn")) return;
  if (isAudioLocked()) {
    unlockAudio();
    if (hasActivePending()) checkAlarmTick(true);
  } else {
    updateSoundBtn();
  }
};
document.addEventListener("pointerdown", handleUserGesture);
document.addEventListener("touchend", handleUserGesture, { passive: true });
document.addEventListener("click", handleUserGesture);
document.addEventListener("keydown", handleUserGesture);

/* ---------- Lokálne notifikácie ---------- */
function updateNotifBtn() {
  const btn = $("#notifBtn");
  if (!btn) return;
  if (!("Notification" in window)) {
    btn.hidden = false;
    btn.textContent = "Notifikácie nedostupné";
    btn.disabled = true;
    const tip = $("#iosTip");
    if (tip && /iPhone|iPad|iPod/i.test(navigator.userAgent)) tip.hidden = false;
    return;
  }
  btn.disabled = false;
  if (Notification.permission === "granted") {
    btn.hidden = true;
    btn.textContent = "Notifikácie zapnuté";
    btn.classList.add("btn--ok");
  } else if (Notification.permission === "denied") {
    btn.hidden = false;
    btn.textContent = "Notifikácie blokované";
    btn.classList.remove("btn--ok");
  } else {
    btn.hidden = false;
    btn.textContent = "Povoliť notifikácie";
    btn.classList.remove("btn--ok");
  }
}

async function sendLocalNotification(order) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const title = `Nová objednávka · ${eur(order.total || 0)}`;
  const body = `${order.name || "Zákazník"} (${order.address || ""})`;
  const options = {
    body,
    icon: "./assets/icon-192.png",
    badge: "./assets/icon-192.png",
    tag: "order-" + order.id,
    renotify: true
  };

  try {
    if ("serviceWorker" in navigator) {
      const reg = await navigator.serviceWorker.ready;
      if (reg && reg.showNotification) {
        await reg.showNotification(title, options);
        return;
      }
    }
    new Notification(title, options);
  } catch (err) {
    console.warn("Notifikácia sa nezobrazila:", err);
  }
}

/* ---------- Formátovanie ---------- */
function fmtMMSS(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const ETA_DEFAULT = 60;
const ETA_MIN = 30;
const ETA_MAX = 240;
const ETA_STEP = 15;
const selectedEtas = new Map();

function getOrderEta(id) {
  return selectedEtas.get(id) ?? ETA_DEFAULT;
}

function paymentBadgeHTML(payment, compact = false) {
  const isCard = /kart|termin/i.test(payment || "");
  const cls = `pay-badge ${isCard ? "pay-badge--card" : "pay-badge--cash"}${compact ? " pay-badge--sm" : ""}`;
  return `<span class="${cls}">${isCard ? "Karta (terminál)" : "Hotovosť"}</span>`;
}

function normAddonQty(q) {
  const n = Math.round(Number(q));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_ADDON_QTY, n);
}

function addonNames(it) {
  if (!Array.isArray(it?.addons) || !it.addons.length) return [];
  return it.addons
    .map((a) => {
      if (typeof a === "string") return String(a).trim();
      const name = String(a?.name || "").trim();
      if (!name) return "";
      const q = Math.max(1, Math.round(Number(a?.qty || 1)) || 1);
      return q > 1 ? `${q}× ${name}` : name;
    })
    .filter(Boolean);
}

function sauceGroups(it) {
  if (Array.isArray(it?.sauces) && it.sauces.length) {
    const clean = it.sauces.map((s) => String(s || "").trim()).filter(Boolean);
    if (!clean.length) return [];
    if (clean.length === 1) return [clean[0]];
    const counts = new Map();
    clean.forEach((s) => counts.set(s, (counts.get(s) || 0) + 1));
    return [...counts.entries()].map(([name, cnt]) => `${cnt}× ${name}`);
  }
  return it?.sauce ? [String(it.sauce)] : [];
}

function fmtAddress(o) {
  const addr = String(o?.address || "").trim();
  const city = String(o?.city || "").trim();
  if (!addr) return city;
  if (city && addr !== "Osobný odber" && !addr.toLowerCase().includes(city.toLowerCase())) {
    return `${addr}, ${city}`;
  }
  return addr;
}
function fmtClock(ms) {
  return new Intl.DateTimeFormat("sk-SK", {
    timeZone: "Europe/Bratislava",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(ms));
}

function fmtDateTime(order) {
  const ms = order.createdAt?.toMillis?.() ?? (order.expiresAt ? order.expiresAt - 300000 : Date.now());
  return new Intl.DateTimeFormat("sk-SK", {
    timeZone: "Europe/Bratislava",
    day: "numeric",
    month: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(ms));
}

/* ---------- Auto-expirácia a zmena statusu ---------- */
async function updateOrderStatus(id, status, triggerBtn, eta) {
  if (!db || busyOrderIds.has(id)) return;
  const orderSnapshot = allOrders.find((o) => o.id === id);
  if (!orderSnapshot || orderSnapshot.status !== "pending") return;

  busyOrderIds.add(id);
  if (triggerBtn) triggerBtn.disabled = true;
  resolvingIds.add(id);
  updateSoundBtn();
  try {
    const payload = {
      status,
      resolvedAt: serverTimestamp()
    };
    if (status === "accepted" && typeof eta === "number") {
      payload.estimatedMinutes = eta;
      payload.estimatedAt = Date.now() + eta * 60000;
    }
    await updateDoc(doc(db, "orders", id), payload);
    selectedEtas.delete(id);

    if (status === "accepted" && isPrinterConnected()) {
      const updatedOrder = {
        ...orderSnapshot,
        status: "accepted",
        ...(payload.estimatedMinutes ? { estimatedMinutes: payload.estimatedMinutes } : {}),
        ...(payload.estimatedAt ? { estimatedAt: payload.estimatedAt } : {})
      };
      printOrderReceipt(updatedOrder).catch((err) => {
        console.warn("Automatická tlač po prijatí zlyhala:", err);
      });
    }
  } catch (err) {
    console.error("Chyba aktualizácie objednávky:", err);
    resolvingIds.delete(id);
    updateSoundBtn();
    if (triggerBtn) triggerBtn.disabled = false;
    alert("Nepodarilo sa uložiť zmenu stavu. Skontrolujte pripojenie a Firestore pravidlá.");
  } finally {
    busyOrderIds.delete(id);
  }
}

async function completeOrder(id, triggerBtn) {
  if (!db || busyOrderIds.has(id)) return;
  const current = allOrders.find((o) => o.id === id);
  if (!current || current.status !== "accepted") return;

  busyOrderIds.add(id);
  const origText = triggerBtn ? triggerBtn.textContent : "";
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = "Dokončujem…";
  }
  try {
    await updateDoc(doc(db, "orders", id), {
      status: "completed",
      completedAt: serverTimestamp()
    });
  } catch (err) {
    console.error("Chyba dokončenia objednávky:", err);
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origText || "Dokončiť";
    }
    alert("Nepodarilo sa označiť objednávku ako dokončenú. Skontrolujte Firestore pravidlá.");
  } finally {
    busyOrderIds.delete(id);
  }
}

async function reprintOrder(id, triggerBtn) {
  const order = allOrders.find((o) => o.id === id);
  if (!order) return;
  const origText = triggerBtn ? triggerBtn.textContent : "";
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = "Tlačím…";
  }
  try {
    if (isWebBluetoothSupported() && !isPrinterConnected()) {
      await connectPrinter();
    }
    await printOrderReceipt(order, { allowBrowserFallback: !isWebBluetoothSupported() });
    if (triggerBtn) {
      triggerBtn.textContent = "Vytlačené";
      setTimeout(() => {
        if (triggerBtn.isConnected) triggerBtn.textContent = origText || "Vytlačiť";
      }, 1500);
    }
  } catch (err) {
    if (err?.name !== "NotFoundError") {
      console.error("Tlač objednávky zlyhala:", err);
      alert(err?.message || "Nepodarilo sa vytlačiť objednávku. Skontrolujte Bluetooth tlačiareň.");
    }
    if (triggerBtn && triggerBtn.isConnected) {
      triggerBtn.textContent = origText || "Vytlačiť";
    }
  } finally {
    if (triggerBtn && triggerBtn.isConnected) {
      triggerBtn.disabled = false;
    }
  }
}

function closeConfirmModal() {
  const modal = $("#adminConfirmModal");
  if (!modal) return;
  if (modal.open) modal.close();
  pendingConfirmAction = null;
}

function openOrderConfirm({ order, title, desc, confirmLabel, onConfirm }) {
  const modal = $("#adminConfirmModal");
  if (!modal || !order) return;
  const itemsHtml = (order.items || [])
    .map((it) => {
      const sGroups = sauceGroups(it);
      const sauceLbl = Array.isArray(it.sauces) && it.sauces.length > 1 ? "Omáčky" : "Omáčka";
      const extras = [
        sGroups.length ? `${sauceLbl}: ${sGroups.join(", ")}` : "",
        ...addonNames(it).map((n) => `+ ${n}`),
        Number(it.deposit) > 0 ? `záloha ${eur(Number(it.deposit) * Number(it.qty || 1))}` : ""
      ].filter(Boolean);
      return `<li><b>${it.qty}×</b> ${esc(it.name)}${extras.length ? ` <span style="color:var(--muted)">(${esc(extras.join(", "))})</span>` : ""}</li>`;
    })
    .join("");

  $("#confirmTitle").textContent = title;
  $("#confirmDesc").textContent = desc;
  $("#confirmSummary").innerHTML = `
    <div class="cmodal__row">
      <strong>${esc(order.name || "Zákazník")}</strong>
      <span class="cmodal__price">${eur(order.total || 0)}</span>
    </div>
    <div class="cmodal__row">
      <span>${esc(fmtDateTime(order))}</span>
      <span>${esc(order.phone || "")}</span>
    </div>
    <div>${esc(fmtAddress(order))} · ${esc(order.payment || "Hotovosť")}</div>
    ${itemsHtml ? `<ul class="cmodal__items">${itemsHtml}</ul>` : ""}`;

  const okBtn = $("#confirmOkBtn");
  okBtn.disabled = false;
  okBtn.textContent = confirmLabel;
  pendingConfirmAction = onConfirm;
  if (!modal.open) modal.showModal();
}

function cancelOrder(id, triggerBtn) {
  if (!db) return;
  const order = allOrders.find((o) => o.id === id);
  if (!order) return;
  openOrderConfirm({
    order,
    title: "Zrušiť prijatú objednávku",
    desc: "Objednávka sa presunie medzi zrušené a zákazníkovi sa aktualizuje jej stav.",
    confirmLabel: "Áno, zrušiť",
    onConfirm: async () => {
      const origText = triggerBtn ? triggerBtn.textContent : "";
      if (triggerBtn) {
        triggerBtn.disabled = true;
        triggerBtn.textContent = "Ruším…";
      }
      try {
        await updateDoc(doc(db, "orders", id), {
          status: "cancelled",
          cancelledAt: serverTimestamp()
        });
      } catch (err) {
        console.error("Chyba zrušenia objednávky:", err);
        if (triggerBtn) {
          triggerBtn.disabled = false;
          triggerBtn.textContent = origText || "Zrušiť";
        }
        alert("Nepodarilo sa zrušiť objednávku. Skontrolujte Firestore pravidlá.");
      }
    }
  });
}

function deleteOrder(id, triggerBtn) {
  if (!db || userRole !== "admin") return;
  const order = allOrders.find((o) => o.id === id);
  if (!order) return;
  openOrderConfirm({
    order,
    title: "Odstrániť objednávku",
    desc: "Skontrolujte prosím údaje nižšie. Táto objednávka sa natrvalo vymaže z databázy a akcia sa nedá vrátiť.",
    confirmLabel: "Natrvalo odstrániť",
    onConfirm: async () => {
      const origText = triggerBtn ? triggerBtn.textContent : "";
      if (triggerBtn) {
        triggerBtn.disabled = true;
        triggerBtn.textContent = "Odstraňujem…";
      }
      try {
        if (busyOrderIds.has(id)) return;
        busyOrderIds.add(id);
        const revsSnap = await getDocs(collection(db, "orders", id, "revisions"));
        if (!revsSnap.empty) {
          const batch = writeBatch(db);
          revsSnap.forEach((revDoc) => batch.delete(revDoc.ref));
          batch.delete(doc(db, "orders", id));
          await batch.commit();
        } else {
          await deleteDoc(doc(db, "orders", id));
        }
      } catch (err) {
        console.error("Chyba odstránenia objednávky:", err);
        if (triggerBtn) {
          triggerBtn.disabled = false;
          triggerBtn.textContent = origText || "Odstrániť z histórie";
        }
        alert("Nepodarilo sa odstrániť objednávku. Skontrolujte Firestore pravidlá.");
      } finally {
        busyOrderIds.delete(id);
      }
    }
  });
}

/* ---------- Editácia prijatej objednávky (len vlastník) ---------- */
function detectMenuCat(name) {
  if (typeof MENU === "undefined") return "";
  const clean = String(name || "").replace(/\s*\(Menu\)$/, "");
  if (MENU.burger?.items?.some((x) => x.name === clean)) return "burger";
  if (MENU.pizza?.items?.some((x) => x.name === clean)) return "pizza";
  if (MENU.minutky?.items?.some((x) => x.name === clean)) return "minutky";
  if (MENU.napoje?.items?.some((x) => x.name === clean)) return "napoje";
  if (MENU.prilohy?.groups?.some((g) => g.items?.some((x) => x.name === clean))) return "prilohy";
  return "";
}

function detectMenuDeposit(name) {
  if (typeof MENU === "undefined") return 0;
  const item = MENU.napoje?.items?.find((x) => x.name === name);
  return Number(item?.deposit || 0);
}

function isMenuBurgerItem(it) {
  return it.cat === "burger" && (it.variant === "menu" || /\(Menu\)$/.test(it.name || ""));
}

function isCustomizableItem(it) {
  return it.cat === "burger" || it.cat === "pizza";
}

function isMealItem(it) {
  return it.cat === "burger" || it.cat === "pizza" || it.cat === "minutky";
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
        : (g.items || [])
    }))
    .filter((g) => g.items.length > 0);
}

function getDeliveryZones() {
  if (typeof DELIVERY === "undefined" || !Array.isArray(DELIVERY)) return [];
  return DELIVERY.map((z) => ({
    fee: Number(z.fee || 0),
    freeFromMeals: Number(z.freeFromMeals || 1),
    label: String(z.label || ""),
    cond: String(z.cond || ""),
    places: String(z.places || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean)
  }));
}

function calcEditDeliveryFee(deliveryType, city, items) {
  if (deliveryType === "pickup") return 0;
  const target = String(city || "").trim().toLowerCase();
  const zone = getDeliveryZones().find((z) => z.places.some((p) => p.toLowerCase() === target));
  if (!zone) return 0;
  const meals = (items || []).reduce((sum, it) => sum + (isMealItem(it) ? Number(it.qty || 1) : 0), 0);
  if (zone.fee === 0 || meals >= zone.freeFromMeals) return 0;
  return zone.fee;
}

function buildAddItemCatalog() {
  if (typeof MENU === "undefined") return [];
  const groups = [];
  if (MENU.burger?.items) {
    groups.push({
      label: "Burgre",
      items: MENU.burger.items.map((x) => ({
        name: x.name,
        price: Number(x.price),
        variant: "",
        cat: "burger",
        deposit: 0
      }))
    });
    const extra = Number(MENU.burger.menuExtra || 0);
    groups.push({
      label: `Burger Menu (+${eur(extra)})`,
      items: MENU.burger.items.map((x) => ({
        name: `${x.name} (Menu)`,
        price: Number((Number(x.price) + extra).toFixed(2)),
        variant: "menu",
        cat: "burger",
        deposit: 0
      }))
    });
  }
  if (MENU.pizza?.items) {
    groups.push({
      label: "Pizza",
      items: MENU.pizza.items.map((x) => ({
        name: x.name,
        price: Number(x.price),
        variant: "",
        cat: "pizza",
        deposit: 0
      }))
    });
  }
  if (MENU.minutky?.items) {
    groups.push({
      label: "Minútky",
      items: MENU.minutky.items.map((x) => ({
        name: x.name,
        price: Number(x.price),
        variant: "",
        cat: "minutky",
        deposit: 0
      }))
    });
  }
  if (MENU.napoje?.items) {
    groups.push({
      label: "Nápoje",
      items: MENU.napoje.items.map((x) => ({
        name: x.name,
        price: Number(x.price),
        variant: "",
        cat: "napoje",
        deposit: Number(x.deposit || 0)
      }))
    });
  }
  if (MENU.prilohy?.groups) {
    const sideItems = [];
    MENU.prilohy.groups.forEach((g) => {
      if (g.addon) return;
      (g.items || []).forEach((x) => {
        sideItems.push({
          name: x.name,
          price: Number(x.price),
          variant: "",
          cat: "prilohy",
          deposit: 0
        });
      });
    });
    if (sideItems.length) groups.push({ label: "Prílohy a omáčky", items: sideItems });
  }
  return groups;
}

function calcEditItemUnitPrice(it) {
  const addonsSum = (it.addons || []).reduce((s, a) => s + Number(a.price || 0) * normAddonQty(a?.qty), 0);
  return Number((Number(it.basePrice || 0) + Number(it.deposit || 0) + addonsSum).toFixed(2));
}

function parseEditItemSauces(it, qty) {
  const count = Math.max(1, Number(qty || 1));
  let src = [];
  if (Array.isArray(it.sauces) && it.sauces.length) {
    src = it.sauces.map((s) => String(s || "").trim());
  } else if (it.sauce) {
    String(it.sauce)
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .forEach((part) => {
        const m = part.match(/^(\d+)\s*[×x]\s*(.+)$/);
        if (m) {
          const n = Math.min(20, Math.max(1, Number(m[1])));
          for (let i = 0; i < n; i += 1) src.push(m[2].trim());
        } else {
          src.push(part);
        }
      });
  }
  const out = src.slice(0, count);
  while (out.length < count) out.push("");
  return out;
}

function syncEditItemSauces(it) {
  if (!isMenuBurgerItem(it)) {
    it.sauces = [];
    return;
  }
  const count = Math.max(1, Number(it.qty || 1));
  const cur = Array.isArray(it.sauces) ? it.sauces.slice(0, count) : [];
  while (cur.length < count) cur.push("");
  it.sauces = cur;
}

function populateEditSelects(selectedCity) {
  const addSel = $("#editAddItemSelect");
  if (addSel) {
    const groups = buildAddItemCatalog();
    addSel.innerHTML = groups
      .map(
        (g) =>
          `<optgroup label="${esc(g.label)}">${g.items
            .map((it) => {
              const totalUnit = Number((it.price + it.deposit).toFixed(2));
              const val = JSON.stringify(it);
              return `<option value="${esc(val)}">${esc(it.name)} (${eur(totalUnit)})</option>`;
            })
            .join("")}</optgroup>`
      )
      .join("");
  }

  const citySel = $("#editCity");
  if (citySel) {
    const zones = getDeliveryZones();
    const known = new Set();
    let html = `<option value="">— Vyberte obec —</option>` +
      zones
        .map((z) => {
          const grpLabel = z.fee === 0 ? "Zadarmo" : `${z.label} (${z.cond})`;
          const opts = z.places
            .map((p) => {
              known.add(p.toLowerCase());
              return `<option value="${esc(p)}">${esc(p)}</option>`;
            })
            .join("");
          return `<optgroup label="${esc(grpLabel)}">${opts}</optgroup>`;
        })
        .join("");
    if (selectedCity && !known.has(selectedCity.toLowerCase())) {
      html += `<option value="${esc(selectedCity)}">${esc(selectedCity)}</option>`;
    }
    citySel.innerHTML = html;
    citySel.value = selectedCity || "";
  }
}

function updateEditSummary(recalcDelivery = false) {
  if (!editState) return;
  const sub = Number(
    editState.items.reduce((sum, it) => sum + calcEditItemUnitPrice(it) * Number(it.qty || 1), 0).toFixed(2)
  );
  const delivInput = $("#editDeliveryFee");
  if (recalcDelivery && delivInput) {
    const type = $("#editDeliveryType")?.value || "delivery";
    const city = $("#editCity")?.value || "";
    delivInput.value = String(calcEditDeliveryFee(type, city, editState.items));
  }
  const delivFee = Math.max(0, Number(delivInput?.value || 0) || 0);
  const total = Number((sub + delivFee).toFixed(2));
  const subEl = $("#editSubtotalVal");
  const totEl = $("#editTotalVal");
  if (subEl) subEl.textContent = eur(sub);
  if (totEl) totEl.textContent = eur(total);
}

function syncEditAddressVisibility() {
  const isPickup = $("#editDeliveryType")?.value === "pickup";
  const wrap = $("#editAddressWrap");
  if (wrap) wrap.hidden = isPickup;
}

function editAddonPickerHTML(it, idx) {
  const groups = getAddonGroups(it.cat);
  if (!groups.length) return "";
  const qtyMap = new Map((it.addons || []).map((a) => [a.name, normAddonQty(a.qty)]));
  return `<div class="epicker">
    ${groups
      .map(
        (g) => `<div>
          <div class="epicker__grp-lbl">${esc(g.name)}</div>
          <div class="epicker__chips">
            ${g.items
              .map((a) => {
                const q = qtyMap.get(a.name) || 0;
                if (q === 0) {
                  return `<button type="button" class="epicker__chip" aria-pressed="false" data-epick-idx="${idx}" data-epick-name="${esc(a.name)}" data-epick-price="${a.price}" data-epick-delta="1">${esc(a.name)} (+${eur(a.price)})</button>`;
                }
                return `<span class="epicker__chip epicker__chip--qty">
                  <span>${esc(a.name)} (+${eur(a.price)})</span>
                  <button type="button" class="epicker__step" data-epick-idx="${idx}" data-epick-name="${esc(a.name)}" data-epick-price="${a.price}" data-epick-delta="-1" aria-label="Odobrať ${esc(a.name)}">−</button>
                  <span class="epicker__qty">${q}×</span>
                  <button type="button" class="epicker__step" data-epick-idx="${idx}" data-epick-name="${esc(a.name)}" data-epick-price="${a.price}" data-epick-delta="1" aria-label="Pridať ${esc(a.name)}" ${q >= MAX_ADDON_QTY ? "disabled" : ""}>+</button>
                </span>`;
              })
              .join("")}
          </div>
        </div>`
      )
      .join("")}
  </div>`;
}

function renderEditItems() {
  const listEl = $("#editItemsList");
  if (!listEl || !editState) return;
  if (!editState.items.length) {
    listEl.innerHTML = `<div class="empty-box" style="padding:14px">Objednávka nemá žiadne položky. Pridajte aspoň jednu z ponuky nižšie.</div>`;
    return;
  }

  const menuSauces = getMenuSauces();
  listEl.innerHTML = editState.items
    .map((it, idx) => {
      const unitPrice = calcEditItemUnitPrice(it);
      const lineTotal = Number((unitPrice * it.qty).toFixed(2));
      const saucesHTML = isMenuBurgerItem(it)
        ? `<div class="eitem__sauces">
             ${(it.sauces || [])
               .map(
                 (val, sIdx) => `<label class="eitem__sauce-row">
                   <span>${it.qty > 1 ? `${sIdx + 1}. omáčka` : "Omáčka"} *</span>
                   <select data-esauce-idx="${idx}" data-esauce-slot="${sIdx}">
                     <option value="">— Vyberte —</option>
                     ${menuSauces
                       .map((s) => `<option value="${esc(s)}"${val === s ? " selected" : ""}>${esc(s)}</option>`)
                       .join("")}
                   </select>
                 </label>`
               )
               .join("")}
           </div>`
        : "";

      const addonsHTML = isCustomizableItem(it)
        ? `<div class="eitem__addons">
             ${(it.addons || [])
               .map((a) => {
                 const q = normAddonQty(a.qty);
                 return `<span class="epill epill--qty">
                   <button type="button" class="epill__step" data-epick-idx="${idx}" data-epick-name="${esc(a.name)}" data-epick-price="${a.price}" data-epick-delta="-1" aria-label="Odobrať ${esc(a.name)}">−</button>
                   <span>${q > 1 ? `<b>${q}×</b> ` : "+ "}${esc(a.name)} (+${eur(Number(a.price) * q)})</span>
                   <button type="button" class="epill__step" data-epick-idx="${idx}" data-epick-name="${esc(a.name)}" data-epick-price="${a.price}" data-epick-delta="1" aria-label="Pridať ${esc(a.name)}" ${q >= MAX_ADDON_QTY ? "disabled" : ""}>+</button>
                 </span>`;
               })
               .join("")}
             <button type="button" class="epill-toggle" data-etoggle-picker="${idx}" aria-expanded="${editState.openPickerIdx === idx}">+ Prílohy</button>
           </div>
           ${editState.openPickerIdx === idx ? editAddonPickerHTML(it, idx) : ""}`
        : "";

      const subText =
        Number(it.deposit) > 0
          ? `${eur(it.basePrice)} + záloha ${eur(it.deposit)} / ks`
          : `${eur(unitPrice)} / ks`;

      return `<div class="eitem">
        <div class="eitem__top">
          <div class="eitem__info">
            <div class="eitem__name">${esc(it.name)}</div>
            <div class="eitem__sub">${subText}</div>
          </div>
          <div class="eitem__ctrl">
            <button type="button" class="eqty-btn" data-eqty-idx="${idx}" data-eqty-d="-1" aria-label="Odobrať kus">−</button>
            <span class="eqty-val">${it.qty}</span>
            <button type="button" class="eqty-btn" data-eqty-idx="${idx}" data-eqty-d="1" aria-label="Pridať kus">+</button>
            <span class="eitem__price">${eur(lineTotal)}</span>
            <button type="button" class="eitem__del" data-edel-idx="${idx}" aria-label="Odstrániť položku">×</button>
          </div>
        </div>
        ${saucesHTML}
        ${addonsHTML}
      </div>`;
    })
    .join("");
}

function closeEditModal() {
  const modal = $("#adminEditModal");
  if (!modal) return;
  if (modal.open) modal.close();
  editState = null;
}

function isOperatorRole() {
  return userRole === "admin" || userRole === "staff";
}

function canEditOrder(order) {
  if (!order) return false;
  if (order.status === "accepted") return isOperatorRole();
  if (order.status === "completed") return userRole === "admin";
  return false;
}

function buildPreEditRevision(orig) {
  const rev = {
    name: String(orig?.name || ""),
    phone: String(orig?.phone || ""),
    address: String(orig?.address || ""),
    payment: String(orig?.payment || "Hotovosť"),
    items: Array.isArray(orig?.items) ? orig.items : [],
    total: Number(orig?.total || 0),
    savedAt: serverTimestamp(),
    editedBy: auth?.currentUser?.email || "",
    editedByRole: userRole === "admin" ? "admin" : "staff"
  };
  const optionalKeys = [
    "firstName", "lastName", "email", "deliveryType", "city",
    "street", "houseNo", "floor", "note", "subtotal", "deliveryFee",
    "estimatedMinutes", "estimatedAt"
  ];
  optionalKeys.forEach((k) => {
    if (orig && orig[k] !== undefined) rev[k] = orig[k];
  });
  return rev;
}

function closeRevisionsModal() {
  const modal = $("#adminRevisionsModal");
  if (!modal || !modal.open) return;
  modal.close();
}

async function openRevisionsModal(orderId) {
  if (!db || userRole !== "admin") return;
  const order = allOrders.find((o) => o.id === orderId);
  const modal = $("#adminRevisionsModal");
  const metaEl = $("#revisionsOrderMeta");
  const bodyEl = $("#revisionsBody");
  if (!modal || !metaEl || !bodyEl) return;

  metaEl.textContent = order
    ? `${order.name || "Zákazník"} · ${fmtDateTime(order)}`
    : `Objednávka #${orderId}`;
  bodyEl.innerHTML = `<div class="empty-box" style="padding:18px">Načítavam pôvodnú objednávku…</div>`;
  if (!modal.open) modal.showModal();

  try {
    const snap = await getDocs(collection(db, "orders", orderId, "revisions"));
    const revs = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.savedAt?.toMillis?.() ?? 0) - (b.savedAt?.toMillis?.() ?? 0));

    if (!revs.length) {
      bodyEl.innerHTML = `<div class="empty-box" style="padding:18px">Pre túto objednávku sa nenašla uložená história pred úpravou.</div>`;
      return;
    }

    const firstTotal = Number(revs[0].total || 0);
    const currTotal = Number(order?.total ?? firstTotal);
    const delta = Number((currTotal - firstTotal).toFixed(2));
    const deltaSign = delta > 0 ? `+${eur(delta)}` : delta < 0 ? `−${eur(Math.abs(delta))}` : "bez zmeny ceny";
    const diffHtml = order
      ? `<div class="rev-diff">
           <span>Pôvodná suma: <strong>${eur(firstTotal)}</strong> → Aktuálna suma: <strong>${eur(currTotal)}</strong></span>
           <span class="rev-diff__delta">${esc(deltaSign)}</span>
         </div>`
      : "";

    const cardsHtml = revs
      .map((r, idx) => {
        const savedMs = r.savedAt?.toMillis?.();
        const roleLabel = r.editedByRole === "staff" ? "Kuchyňa" : "Majiteľ";
        const whoText = `Upravil: ${roleLabel}${r.editedBy ? ` (${r.editedBy})` : ""}${savedMs ? ` · ${fmtClock(savedMs)}` : ""}`;
        const tagLabel = idx === 0 ? "Pôvodná objednávka zákazníka" : `Stav pred ${idx + 1}. úpravou`;
        const isPickup = r.deliveryType === "pickup" || fmtAddress(r) === "Osobný odber";
        const itemsHtml = (r.items || [])
          .map((it) => {
            const qty = Number(it.qty || 1);
            const sGroups = sauceGroups(it);
            const names = addonNames(it);
            return `<li>
              <div>
                <span><b>${qty}×</b> ${esc(it.name || "")}</span>
                ${sGroups.length ? `<div class="rev-card__sub">Omáčka: ${esc(sGroups.join(", "))}</div>` : ""}
                ${names.length ? `<div class="rev-card__sub">+ ${names.map((n) => esc(n)).join(", + ")}</div>` : ""}
              </div>
              <span>${eur(Number(it.price || 0) * qty)}</span>
            </li>`;
          })
          .join("");
        return `
          <article class="rev-card">
            <div class="rev-card__head">
              <span class="rev-card__tag">${esc(tagLabel)}</span>
              <span class="rev-card__meta">${esc(whoText)}</span>
            </div>
            <div class="rev-card__info">
              <div><strong>${esc(r.name || "")}</strong> · ${esc(r.phone || "")}</div>
              <div>${isPickup ? "Osobný odber" : esc(fmtAddress(r))} · ${esc(r.payment || "Hotovosť")}</div>
              ${r.note ? `<div>Poznámka: ${esc(r.note)}</div>` : ""}
            </div>
            <ul class="rev-card__items">${itemsHtml}</ul>
            <div class="rev-card__tot">
              <span>${typeof r.deliveryFee === "number" && !isPickup ? `Donáška ${r.deliveryFee === 0 ? "Zdarma" : eur(r.deliveryFee)} · Spolu` : "Spolu"}</span>
              <strong>${eur(r.total || 0)}</strong>
            </div>
          </article>`;
      })
      .join("");

    bodyEl.innerHTML = `${diffHtml}${cardsHtml}`;
  } catch (err) {
    console.error("Načítanie histórie úprav zlyhalo:", err);
    bodyEl.innerHTML = `<div class="awarn" style="margin:0">Nepodarilo sa načítať pôvodnú objednávku. Skontrolujte Firestore pravidlá.</div>`;
  }
}

function openEditModal(orderId) {
  if (!db || !isOperatorRole()) return;
  const order = allOrders.find((o) => o.id === orderId && canEditOrder(o));
  if (!order) return;

  const items = (order.items || []).map((it) => {
    const qty = Math.max(1, Number(it.qty || 1));
    const cat = detectMenuCat(it.name);
    const variant = it.variant || (/\(Menu\)$/.test(it.name || "") ? "menu" : "");
    const addons = Array.isArray(it.addons)
      ? it.addons
          .map((a) =>
            typeof a === "string"
              ? { name: a, price: 0, qty: 1 }
              : { name: String(a.name || ""), price: Number(a.price || 0), qty: normAddonQty(a.qty) }
          )
          .filter((a) => a.name)
      : [];
    const deposit = Number(it.deposit !== undefined ? it.deposit : detectMenuDeposit(it.name)) || 0;
    const addonsSum = addons.reduce((s, a) => s + a.price * a.qty, 0);
    const basePrice = Math.max(0, Number((Number(it.price || 0) - addonsSum - deposit).toFixed(2)));
    const item = {
      name: String(it.name || ""),
      qty,
      cat,
      variant,
      basePrice,
      deposit,
      addons,
      sauces: []
    };
    if (isMenuBurgerItem(item)) {
      item.sauces = parseEditItemSauces(it, qty);
    }
    return item;
  });

  editState = { orderId: order.id, order, items, openPickerIdx: null };
  populateEditSelects(order.city || "");

  const fullNameParts = String(order.name || "").trim().split(/\s+/);
  const firstName = order.firstName || fullNameParts[0] || "";
  const lastName = order.lastName || (fullNameParts.length > 1 ? fullNameParts.slice(1).join(" ") : "");
  const isPickup = order.deliveryType === "pickup" || order.address === "Osobný odber";

  $("#editFirstName").value = firstName;
  $("#editLastName").value = lastName;
  $("#editPhone").value = order.phone || "";
  $("#editNote").value = order.note || "";
  $("#editDeliveryType").value = isPickup ? "pickup" : "delivery";
  $("#editPayment").value = /kart|termin/i.test(order.payment || "") ? "Platobný terminál" : "Hotovosť";
  $("#editEta").value = String(order.estimatedMinutes || 45);
  $("#editStreet").value = order.street || (!isPickup ? order.address || "" : "");
  $("#editHouseNo").value = order.houseNo || "";
  $("#editFloor").value = order.floor || "";
  $("#editDeliveryFee").value = String(Number(order.deliveryFee || 0));

  const errEl = $("#editOrderError");
  if (errEl) errEl.hidden = true;
  const saveBtn = $("#editSaveBtn");
  if (saveBtn) {
    saveBtn.disabled = false;
    saveBtn.textContent = "Uložiť zmeny";
  }

  syncEditAddressVisibility();
  renderEditItems();
  updateEditSummary(false);

  const modal = $("#adminEditModal");
  if (!modal.open) modal.showModal();
}

function serializeSauceGroups(sauces) {
  const clean = (Array.isArray(sauces) ? sauces : []).map((s) => String(s || "").trim()).filter(Boolean);
  if (!clean.length) return "";
  if (clean.length === 1) return clean[0];
  const counts = new Map();
  clean.forEach((s) => counts.set(s, (counts.get(s) || 0) + 1));
  return [...counts.entries()].map(([name, cnt]) => `${cnt}× ${name}`).join(", ");
}

async function saveEditedOrder(e) {
  e.preventDefault();
  if (!db || !editState || !canEditOrder(editState.order)) return;

  const errEl = $("#editOrderError");
  errEl.hidden = true;
  const showErr = (msg) => {
    errEl.textContent = msg;
    errEl.hidden = false;
  };

  if (!editState.items.length) {
    showErr("Objednávka musí obsahovať aspoň 1 položku.");
    return;
  }
  if (editState.items.length > 50) {
    showErr("Objednávka môže mať maximálne 50 riadkov položiek.");
    return;
  }
  for (let i = 0; i < editState.items.length; i += 1) {
    const it = editState.items[i];
    if (isMenuBurgerItem(it) && (it.sauces || []).some((s) => !s)) {
      showErr(`Vyberte prosím omáčku pre ${it.name}.`);
      return;
    }
  }

  const firstName = $("#editFirstName").value.trim();
  const lastName = $("#editLastName").value.trim();
  const phone = $("#editPhone").value.trim();
  const note = $("#editNote").value.trim();
  const deliveryType = $("#editDeliveryType").value;
  const payment = $("#editPayment").value;
  const city = $("#editCity").value.trim();
  const street = $("#editStreet").value.trim();
  const houseNo = $("#editHouseNo").value.trim();
  const floor = $("#editFloor").value.trim();
  const eta = Math.round(Number($("#editEta").value));
  const deliveryFee = Number(Number($("#editDeliveryFee").value || 0).toFixed(2));

  if (firstName.length < 2) {
    showErr("Zadajte prosím meno zákazníka (aspoň 2 znaky).");
    return;
  }
  if (lastName.length < 1) {
    showErr("Zadajte prosím priezvisko zákazníka.");
    return;
  }
  if (phone.length < 6) {
    showErr("Zadajte prosím platné telefónne číslo.");
    return;
  }
  if (Number.isNaN(eta) || eta < 30 || eta > 240) {
    showErr("Odhadovaný čas musí byť v rozsahu 30 až 240 minút.");
    return;
  }
  if (Number.isNaN(deliveryFee) || deliveryFee < 0 || deliveryFee > 50) {
    showErr("Cena donášky musí byť v rozsahu 0 až 50 €.");
    return;
  }

  let address = "Osobný odber";
  if (deliveryType === "delivery") {
    const line = [street, houseNo].filter(Boolean).join(" ").trim();
    if (!city || !line) {
      showErr("Pri donáške vyberte obec a zadajte adresu.");
      return;
    }
    address = [line, floor ? `posch. ${floor}` : "", city].filter(Boolean).join(", ");
  }

  const serializedItems = editState.items.map((it) => {
    const unitPrice = calcEditItemUnitPrice(it);
    const saucesList = isMenuBurgerItem(it) ? (it.sauces || []).filter(Boolean) : [];
    const sauceSummary = serializeSauceGroups(saucesList);
    return {
      name: it.name,
      price: unitPrice,
      qty: Number(it.qty),
      ...(Number(it.deposit) > 0 ? { deposit: Number(it.deposit) } : {}),
      ...(it.variant ? { variant: it.variant } : {}),
      ...(sauceSummary ? { sauce: sauceSummary } : {}),
      ...(saucesList.length ? { sauces: saucesList } : {}),
      ...(Array.isArray(it.addons) && it.addons.length
        ? {
            addons: it.addons.map((a) => {
              const q = normAddonQty(a.qty);
              return { name: a.name, price: Number(a.price), ...(q > 1 ? { qty: q } : {}) };
            })
          }
        : {})
    };
  });

  const subtotal = Number(
    serializedItems.reduce((sum, it) => sum + Number(it.price) * Number(it.qty), 0).toFixed(2)
  );
  const total = Number((subtotal + deliveryFee).toFixed(2));
  if (subtotal <= 0 || subtotal > 2000 || total <= 0 || total > 2050) {
    showErr("Celková suma objednávky je mimo povoleného rozsahu.");
    return;
  }

  const origOrder = editState.order;
  const origEta = Number(origOrder.estimatedMinutes || 0);
  const baseMs = origOrder.resolvedAt?.toMillis?.() ?? origOrder.createdAt?.toMillis?.() ?? Date.now();
  const estimatedAt =
    eta !== origEta || !origOrder.estimatedAt ? baseMs + eta * 60000 : Number(origOrder.estimatedAt);

  const saveBtn = $("#editSaveBtn");
  saveBtn.disabled = true;
  saveBtn.textContent = "Ukladám…";

  try {
    const orderRef = doc(db, "orders", editState.orderId);
    const revRef = doc(collection(db, "orders", editState.orderId, "revisions"));
    const batch = writeBatch(db);
    batch.set(revRef, buildPreEditRevision(origOrder));
    batch.update(orderRef, {
      name: `${firstName} ${lastName}`.slice(0, 80),
      firstName,
      lastName,
      phone,
      deliveryType,
      address,
      city: deliveryType === "pickup" ? "" : city,
      street: deliveryType === "pickup" ? "" : street,
      houseNo: deliveryType === "pickup" ? "" : houseNo,
      floor: deliveryType === "pickup" ? "" : floor,
      note,
      payment,
      items: serializedItems,
      subtotal,
      deliveryFee,
      total,
      estimatedMinutes: eta,
      estimatedAt,
      editedAt: serverTimestamp(),
      editedByRole: userRole === "admin" ? "admin" : "staff",
      lastRevisionId: revRef.id
    });
    await batch.commit();
    closeEditModal();
  } catch (err) {
    console.error("Chyba uloženia úprav objednávky:", err);
    showErr("Nepodarilo sa uložiť zmeny. Skontrolujte pripojenie a Firestore pravidlá.");
    saveBtn.disabled = false;
    saveBtn.textContent = "Uložiť zmeny";
  }
}

function checkExpirations() {
  if (!db) return;
  const now = Date.now();
  allOrders.forEach((o) => {
    if (
      o.status === "pending" &&
      o.expiresAt &&
      now >= o.expiresAt &&
      !expiringIds.has(o.id) &&
      !resolvingIds.has(o.id) &&
      !busyOrderIds.has(o.id)
    ) {
      expiringIds.add(o.id);
      updateDoc(doc(db, "orders", o.id), {
        status: "expired",
        resolvedAt: serverTimestamp()
      }).catch((err) => {
        console.error("Auto-expirácia zlyhala:", err);
        expiringIds.delete(o.id);
      });
    }
  });
}

/* ---------- Vykreslenie Dashboardu ---------- */
function fmtRemainingEta(estimatedAt, now = Date.now()) {
  if (!estimatedAt) return { text: "", late: false };
  const diffMin = Math.round((estimatedAt - now) / 60000);
  if (diffMin > 0) return { text: `zostáva ${diffMin} min`, late: false };
  if (diffMin === 0) return { text: "teraz", late: false };
  return { text: `po termíne ${Math.abs(diffMin)} min`, late: true };
}

function verifyOrderPricing(o) {
  if (!o || o.editedAt || typeof MENU === "undefined") {
    return { ok: true, expectedTotal: Number(o?.total || 0), actualTotal: Number(o?.total || 0), reasons: [] };
  }
  const cat = buildPriceCatalog();
  const delivLookup = new Map(
    Object.entries(cat.delivery).map(([k, v]) => [k.trim().toLowerCase(), v])
  );
  const reasons = [];
  let expectedSubtotal = 0;
  let meals = 0;

  (o.items || []).forEach((it) => {
    const qty = Math.max(1, Number(it?.qty || 1));
    const name = String(it?.name || "");
    const hasKnownItem = Object.prototype.hasOwnProperty.call(cat.items, name);
    const baseUnit = hasKnownItem ? Number(cat.items[name]) : Number(it?.price || 0);
    if (!hasKnownItem) {
      reasons.push(`${name || "Položka"}: neznáma položka v cenníku`);
    }

    let addonsSum = 0;
    const rawAddons = Array.isArray(it?.addons) ? it.addons : [];
    if (rawAddons.length) {
      const customType = cat.customizable[name];
      const amap = customType === "burger" ? cat.burgerAddons : customType === "pizza" ? cat.pizzaAddons : null;
      if (!amap) {
        reasons.push(`${name}: prílohy pre túto položku nie sú v ponuke`);
      } else {
        rawAddons.forEach((a) => {
          const aName = String(a?.name || "");
          const rawQty = a?.qty === undefined ? 1 : Number(a.qty);
          const q = Number.isInteger(rawQty) && rawQty >= 1 ? rawQty : 1;
          if (!Object.prototype.hasOwnProperty.call(amap, aName)) {
            reasons.push(`${name}: neznáma príloha (${aName})`);
          } else {
            if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > MAX_ADDON_QTY) {
              reasons.push(`${name} (${aName}): nepovolený počet prílohy (${a?.qty})`);
            }
            const expectedA = Number(amap[aName]);
            addonsSum += expectedA * q;
            if (Math.abs(Number(a?.price || 0) - expectedA) > 0.01) {
              reasons.push(`${name} (+ ${aName}): zmenená cena prílohy`);
            }
          }
        });
      }
    }

    if (hasKnownItem && Object.prototype.hasOwnProperty.call(cat.deposits, name)) {
      const expectedDep = Number(cat.deposits[name]);
      if (Math.abs(Number(it?.deposit || 0) - expectedDep) > 0.01) {
        reasons.push(`${name}: nesedí záloha za obal`);
      }
    }

    const expectedUnit = Number((baseUnit + addonsSum).toFixed(2));
    const actualUnit = Number(it?.price || 0);
    if (hasKnownItem && Math.abs(actualUnit - expectedUnit) > 0.01) {
      reasons.push(`${qty}× ${name}: odoslané ${eur(actualUnit)} namiesto ${eur(expectedUnit)}`);
    }

    expectedSubtotal += expectedUnit * qty;
    if (cat.meals[name]) meals += qty;
  });

  expectedSubtotal = Number(expectedSubtotal.toFixed(2));

  const addrText = fmtAddress(o);
  const isPickup = o.deliveryType === "pickup" || addrText === "Osobný odber";
  let expectedDeliveryFee = 0;
  if (!isPickup) {
    const cityKey = String(o.city || "").trim().toLowerCase();
    const zone = delivLookup.get(cityKey);
    if (!zone) {
      reasons.push(`Neznáma obec doručenia (${o.city || "neuvedená"})`);
      expectedDeliveryFee = Number(o.deliveryFee || 0);
    } else if (meals < 1) {
      reasons.push("Donáška bez hlavného jedla");
      expectedDeliveryFee = Number(zone.fee);
    } else {
      expectedDeliveryFee = meals >= zone.freeFrom ? 0 : Number(zone.fee);
    }
    if (typeof o.deliveryFee === "number" && Math.abs(Number(o.deliveryFee) - expectedDeliveryFee) > 0.01) {
      reasons.push(`Donáška: odoslané ${eur(o.deliveryFee)} namiesto ${eur(expectedDeliveryFee)}`);
    }
  } else if (typeof o.deliveryFee === "number" && Math.abs(Number(o.deliveryFee)) > 0.01) {
    reasons.push(`Osobný odber má nesprávny poplatok za donášku (${eur(o.deliveryFee)})`);
  }

  const expectedTotal = Number((expectedSubtotal + expectedDeliveryFee).toFixed(2));
  const actualTotal = Number(o.total || 0);
  if (typeof o.subtotal === "number" && Math.abs(Number(o.subtotal) - expectedSubtotal) > 0.02 && !reasons.length) {
    reasons.push(`Medzisúčet: odoslané ${eur(o.subtotal)} namiesto ${eur(expectedSubtotal)}`);
  }
  if (Math.abs(actualTotal - expectedTotal) > 0.02 && !reasons.length) {
    reasons.push(`Súčet objednávky nesedí s položkami`);
  }

  return {
    ok: reasons.length === 0 && Math.abs(actualTotal - expectedTotal) <= 0.02,
    expectedSubtotal,
    expectedDeliveryFee,
    expectedTotal,
    actualTotal,
    reasons
  };
}

function orderBodyHTML(o) {
  const itemsHtml = (o.items || [])
    .map((it) => {
      const sGroups = sauceGroups(it);
      const sauceLbl = Array.isArray(it.sauces) && it.sauces.length > 1 ? "Omáčky:" : "Omáčka:";
      const sauceHtml = sGroups.length
        ? `<div class="aorder__item-sauce"><span class="aorder__addon-lbl">${sauceLbl}</span> ${sGroups
            .map((s) => `<span class="aorder__sauce-tag">${esc(s)}</span>`)
            .join(" ")}</div>`
        : "";
      const names = addonNames(it);
      const addonsHtml = names.length
        ? `<div class="aorder__item-addons"><span class="aorder__addon-lbl">Prílohy:</span> ${names
            .map((n) => `<span class="aorder__addon-tag">+ ${esc(n)}</span>`)
            .join(" ")}</div>`
        : "";
      const depositHtml =
        Number(it.deposit) > 0
          ? `<div class="aorder__item-deposit">vrátane zálohy ${eur(Number(it.deposit) * Number(it.qty || 1))}</div>`
          : "";
      return `<li><div class="aorder__item-main"><span><b>${it.qty}×</b> ${esc(it.name)}</span>${sauceHtml}${addonsHtml}${depositHtml}</div><span>${eur(it.price * it.qty)}</span></li>`;
    })
    .join("");

  const noteHtml = o.note ? `<div class="aorder__note">Poznámka: ${esc(o.note)}</div>` : "";
  const emailHtml = o.email
    ? `<div class="aorder__detail-row"><span class="aorder__detail-lbl">E-mail</span><a href="mailto:${esc(o.email)}">${esc(o.email)}</a></div>`
    : "";
  const addrText = fmtAddress(o);
  const telHref = String(o.phone || "").replace(/[^\d+]/g, "");
  const isPickup = o.deliveryType === "pickup" || addrText === "Osobný odber";

  const hasDeliveryFee = typeof o.deliveryFee === "number";
  const subtotalVal = typeof o.subtotal === "number" ? o.subtotal : Math.max(0, (o.total || 0) - (o.deliveryFee || 0));
  const totalsHtml = hasDeliveryFee
    ? `<div class="aorder__totals">
         <div class="aorder__subrow"><span>Položky</span><span>${eur(subtotalVal)}</span></div>
         <div class="aorder__subrow">
           <span>${isPickup ? "Prevzatie" : `Donáška${o.city ? ` (${esc(o.city)})` : ""}`}</span>
           <span class="${isPickup || o.deliveryFee === 0 ? "aorder__deliv-free" : "aorder__deliv-fee"}">${
             isPickup ? "Osobný odber" : o.deliveryFee === 0 ? "Zdarma" : eur(o.deliveryFee)
           }</span>
         </div>
         <div class="aorder__total">
           <span>Spolu na úhradu</span>
           <strong>${eur(o.total || 0)}</strong>
         </div>
       </div>`
    : `<div class="aorder__total">
         <span>Spolu (položky)</span>
         <strong>${eur(o.total || 0)}</strong>
       </div>`;

  const priceCheck =
    o.status === "pending" || (o.status === "accepted" && !o.editedAt)
      ? verifyOrderPricing(o)
      : { ok: true, reasons: [] };
  const tamperHtml = !priceCheck.ok
    ? `<div class="aorder__tamper" role="alert">
         <div class="aorder__tamper-title">POZOR: Nesúlad ceny s aktuálnym cenníkom</div>
         <div class="aorder__tamper-diff">Odoslané: <strong>${eur(priceCheck.actualTotal)}</strong> · Podľa cenníka: <strong>${eur(priceCheck.expectedTotal)}</strong></div>
         <ul class="aorder__tamper-list">${priceCheck.reasons
           .slice(0, 4)
           .map((r) => `<li>${esc(r)}</li>`)
           .join("")}</ul>
       </div>`
    : "";

  return `
    <div class="aorder__details">
      <div class="aorder__detail-row"><span class="aorder__detail-lbl">Telefón</span><a href="tel:${esc(telHref)}">${esc(o.phone || "")}</a></div>
      ${emailHtml}
      <div class="aorder__detail-row"><span class="aorder__detail-lbl">Adresa</span><span>${esc(addrText)}</span></div>
      ${noteHtml}
    </div>
    <ul class="aorder__items">${itemsHtml}</ul>
    ${tamperHtml}
    ${totalsHtml}`;
}

function renderOrders() {
  const now = Date.now();
  const pending = allOrders
    .filter((o) => o.status === "pending")
    .sort((a, b) => (a.expiresAt || 0) - (b.expiresAt || 0));

  const accepted = allOrders
    .filter((o) => o.status === "accepted")
    .sort((a, b) => (a.estimatedAt || 0) - (b.estimatedAt || 0));

  const history = allOrders
    .filter((o) => o.status !== "pending" && o.status !== "accepted")
    .filter((o) => historyFilter === "all" || o.status === historyFilter)
    .filter((o) => userRole === "staff" || matchesDateFilter(o, historyDateFilter))
    .filter((o) =>
      historyPaymentFilter === "all" ||
      (/kart|termin/i.test(o.payment || "") ? historyPaymentFilter === "card" : historyPaymentFilter === "cash")
    )
    .filter((o) =>
      historyDeliveryFilter === "all" ||
      ((o.deliveryType === "pickup" || fmtAddress(o) === "Osobný odber")
        ? historyDeliveryFilter === "pickup"
        : historyDeliveryFilter === "delivery")
    );

  const countEl = $("#pendingCount");
  countEl.textContent = String(pending.length);
  countEl.classList.toggle("has-active", pending.length > 0);

  const pendingEl = $("#pendingList");
  if (!pending.length) {
    pendingEl.innerHTML = `<div class="empty-box"><strong>Žiadne nové objednávky</strong>Nové online objednávky sa tu zobrazia okamžite so zvukovým signálom.</div>`;
  } else {
    pendingEl.innerHTML = pending
      .map((o) => {
        const rem = (o.expiresAt || 0) - now;
        const urgent = rem <= 60000;
        const addrText = fmtAddress(o);
        const eta = getOrderEta(o.id);
        const isPickup = o.deliveryType === "pickup" || addrText === "Osobný odber";
        const etaLabel = isPickup ? "Čas prípravy" : "Doba doručenia";

        return `
          <article class="aorder ${urgent ? "aorder--urgent" : ""}" data-order-id="${esc(o.id)}">
            <div class="aorder__top">
              <div>
                <div class="aorder__customer">${esc(o.name || "Zákazník")}</div>
                <div class="aorder__meta">${esc(fmtDateTime(o))}</div>
                <div class="aorder__pay">${paymentBadgeHTML(o.payment)}</div>
              </div>
              <div class="aorder__timer" aria-label="Zostávajúci čas">${fmtMMSS(rem)}</div>
            </div>

            ${orderBodyHTML(o)}

            <div class="aorder__eta">
              <div class="aorder__eta-info">
                <span class="aorder__eta-label">${etaLabel}</span>
                <span class="aorder__eta-clock">cca ${fmtClock(now + eta * 60000)}</span>
              </div>
              <div class="aorder__eta-ctrl">
                <button type="button" class="eta-btn" data-eta-id="${esc(o.id)}" data-eta-d="-${ETA_STEP}" aria-label="Skrátiť o ${ETA_STEP} minút" ${eta <= ETA_MIN ? "disabled" : ""}>−</button>
                <span class="aorder__eta-val">${eta} min</span>
                <button type="button" class="eta-btn" data-eta-id="${esc(o.id)}" data-eta-d="${ETA_STEP}" aria-label="Predĺžiť o ${ETA_STEP} minút" ${eta >= ETA_MAX ? "disabled" : ""}>+</button>
              </div>
            </div>

            <div class="aorder__btns">
              <button type="button" class="abtn abtn--accept" data-act="accepted" data-id="${esc(o.id)}">Prijať</button>
              <button type="button" class="abtn abtn--reject" data-act="rejected" data-id="${esc(o.id)}">Zamietnuť</button>
            </div>
          </article>`;
      })
      .join("");
  }

  const accCountEl = $("#acceptedCount");
  if (accCountEl) {
    accCountEl.textContent = String(accepted.length);
    accCountEl.classList.toggle("has-active", accepted.length > 0);
  }
  const acceptedEl = $("#acceptedList");
  if (acceptedEl) {
    if (!accepted.length) {
      acceptedEl.innerHTML = `<div class="empty-box"><strong>Žiadne rozpracované objednávky</strong>Po prijatí objednávky sa presunie sem, kým ju neoznačíte ako dokončenú.</div>`;
    } else {
      acceptedEl.innerHTML = accepted
        .map((o) => {
          const etaClock = o.estimatedAt ? `Do ${fmtClock(o.estimatedAt)}` : o.estimatedMinutes ? `${o.estimatedMinutes} min` : "Prijatá";
          const etaRem = fmtRemainingEta(o.estimatedAt, now);
          const editedAtMs = o.editedAt?.toMillis?.();
          const metaLine = `${fmtDateTime(o)}${editedAtMs ? ` · upravené ${fmtClock(editedAtMs)}` : ""}`;
          const revBtnHtml =
            userRole === "admin" && (o.editedAt || o.lastRevisionId)
              ? `<div class="aorder__rev-row"><button type="button" class="horder__rev-btn" data-revisions-id="${esc(o.id)}">Pôvodná objednávka</button></div>`
              : "";
          const btnsHtml = `<div class="aorder__btns aorder__btns--admin-3">
                   <button type="button" class="abtn abtn--accept" data-complete-id="${esc(o.id)}">Dokončiť</button>
                   <button type="button" class="abtn abtn--edit" data-edit-id="${esc(o.id)}">Upraviť</button>
                   <button type="button" class="abtn abtn--print" data-print-id="${esc(o.id)}">Vytlačiť</button>
                   <button type="button" class="abtn abtn--reject" data-cancel-id="${esc(o.id)}">Zrušiť</button>
                 </div>`;
          return `
            <article class="aorder aorder--accepted" data-accepted-id="${esc(o.id)}">
              <div class="aorder__top">
                <div>
                  <div class="aorder__customer">${esc(o.name || "Zákazník")}</div>
                  <div class="aorder__meta">${esc(metaLine)}</div>
                  <div class="aorder__pay">${paymentBadgeHTML(o.payment)}</div>
                </div>
                <div class="aorder__eta-badge${etaRem.late ? " is-late" : ""}">
                  <span class="aorder__eta-time">${esc(etaClock)}</span>
                  ${etaRem.text ? `<span class="aorder__eta-rem">${esc(etaRem.text)}</span>` : ""}
                </div>
              </div>

              ${orderBodyHTML(o)}
              ${revBtnHtml}

              ${btnsHtml}
            </article>`;
        })
        .join("");
    }
  }

  const historySummaryEl = $("#historySummary");
  if (historySummaryEl) {
    const totalCompletedSum = history
      .filter((o) => o.status === "completed")
      .reduce((sum, o) => sum + Number(o.total || 0), 0);
    historySummaryEl.textContent = `${fmtOrderCount(history.length)}${
      totalCompletedSum > 0 ? ` · dokončené ${eur(totalCompletedSum)}` : ""
    }`;
  }
  const resetFiltersBtn = $("#historyResetFilters");
  if (resetFiltersBtn) {
    const hasCustomFilter =
      historyFilter !== "all" ||
      (userRole === "admin" && historyDateFilter !== "today") ||
      historyPaymentFilter !== "all" ||
      historyDeliveryFilter !== "all";
    resetFiltersBtn.hidden = !hasCustomFilter;
  }

  const historyEl = $("#historyList");
  const statusLabels = {
    completed: "Dokončená",
    cancelled: "Zrušená",
    rejected: "Zamietnutá",
    expired: "Vypršaná"
  };
  if (!history.length) {
    historyEl.innerHTML = `<div class="empty-box"><strong>${
      userRole === "staff" ? "Dnes zatiaľ žiadne vybavené objednávky" : "História pre tento výber je prázdna"
    }</strong>Dokončené, zrušené, zamietnuté a vypršané objednávky sa zobrazia tu.</div>`;
  } else {
    const todayYMD = bratislavaTodayYMD();
    const dayGroups = new Map();
    history.forEach((o) => {
      const ymd = bratislavaTodayYMD(new Date(orderTimestampMs(o)));
      if (!dayGroups.has(ymd)) dayGroups.set(ymd, []);
      dayGroups.get(ymd).push(o);
    });

    const renderHistoryCard = (o) => {
      const st = o.status || "expired";
      const addrText = fmtAddress(o);
      const completedAtMs = o.completedAt?.toMillis?.();
      const cancelledAtMs = o.cancelledAt?.toMillis?.();
      const editedAtMs = o.editedAt?.toMillis?.();
      const timeInfo = `${fmtDateTime(o)}${
        completedAtMs
          ? ` · dokončené ${fmtClock(completedAtMs)}`
          : cancelledAtMs
            ? ` · zrušené ${fmtClock(cancelledAtMs)}`
            : ""
      }${editedAtMs ? ` · upravené ${fmtClock(editedAtMs)}` : ""}`;
      const itemsHtml = (o.items || [])
        .map((it) => {
          const sGroups = sauceGroups(it);
          const sauceLbl =
            Array.isArray(it.sauces) && it.sauces.length > 1 ? "Omáčky k hranolkám" : "Omáčka k hranolkám";
          const sauceHtml = sGroups.length
            ? `<div class="horder__item-sauce">${sauceLbl}: ${esc(sGroups.join(", "))}</div>`
            : "";
          const names = addonNames(it);
          const addonsHtml = names.length
            ? `<div class="horder__item-addons">Prílohy: ${names.map((n) => `+ ${esc(n)}`).join(", ")}</div>`
            : "";
          const depositHtml =
            Number(it.deposit) > 0
              ? `<div class="horder__item-deposit">vrátane zálohy ${eur(Number(it.deposit) * Number(it.qty || 1))}</div>`
              : "";
          return `<li><div class="horder__item-main"><span><b>${it.qty}×</b> ${esc(it.name)}</span>${sauceHtml}${addonsHtml}${depositHtml}</div><span class="horder__item-price">${eur(it.price * it.qty)}</span></li>`;
        })
        .join("");

      const telHref = String(o.phone || "").replace(/[^\d+]/g, "");
      const isPickup = o.deliveryType === "pickup" || addrText === "Osobný odber";
      const metaParts = [
        `<div class="horder__meta-item"><span class="horder__meta-lbl">Telefón</span><span class="horder__meta-val"><a href="tel:${esc(telHref)}">${esc(o.phone || "")}</a></span></div>`,
        `<div class="horder__meta-item"><span class="horder__meta-lbl">Adresa</span><span class="horder__meta-val">${esc(addrText)}</span></div>`
      ];
      if (o.email) {
        metaParts.push(`<div class="horder__meta-item"><span class="horder__meta-lbl">E-mail</span><span class="horder__meta-val"><a href="mailto:${esc(o.email)}">${esc(o.email)}</a></span></div>`);
      }
      if (o.estimatedMinutes) {
        metaParts.push(`<div class="horder__meta-item"><span class="horder__meta-lbl">${isPickup ? "Príprava" : "Doručenie"}</span><span class="horder__meta-val">${o.estimatedMinutes} min</span></div>`);
      }

      const delivSub =
        typeof o.deliveryFee === "number" && o.deliveryFee > 0
          ? `<span class="horder__price-sub">vrátane donášky ${eur(o.deliveryFee)}</span>`
          : "";

      const hasRevisions = Boolean(o.editedAt || o.lastRevisionId);
      const editedBadgeHtml = hasRevisions ? `<span class="hbadge hbadge--edited">Upravené</span>` : "";
      const footBtns = [];
      if (userRole === "admin" && st === "completed") {
        footBtns.push(`<button type="button" class="horder__edit-btn" data-edit-id="${esc(o.id)}">Upraviť objednávku</button>`);
      }
      if (userRole === "admin" && hasRevisions) {
        footBtns.push(`<button type="button" class="horder__rev-btn" data-revisions-id="${esc(o.id)}">Pôvodná objednávka</button>`);
      }
      if (userRole === "admin") {
        footBtns.push(`<button type="button" class="horder__del" data-delete-id="${esc(o.id)}">Odstrániť z histórie</button>`);
      }
      const deleteBtnHtml = footBtns.length ? `<div class="horder__foot">${footBtns.join("")}</div>` : "";

      return `
        <article class="horder horder--${esc(st)}">
          <div class="horder__head">
            <div class="horder__head-main">
              <strong class="horder__name">${esc(o.name || "Zákazník")}</strong>
              <span class="hbadge hbadge--${esc(st)}">${esc(statusLabels[st] || st)}</span>
              ${paymentBadgeHTML(o.payment, true)}
              ${editedBadgeHtml}
            </div>
            <div class="horder__head-right">
              <span class="horder__time">${esc(timeInfo)}</span>
              <div class="horder__price-wrap">
                <span class="horder__price">${eur(o.total || 0)}</span>
                ${delivSub}
              </div>
            </div>
          </div>
          <div class="horder__meta">${metaParts.join("")}</div>
          <ul class="horder__items-list">${itemsHtml}</ul>
          ${o.note ? `<div class="horder__note">Poznámka: ${esc(o.note)}</div>` : ""}
          ${deleteBtnHtml}
        </article>`;
    };

    historyEl.innerHTML = Array.from(dayGroups.entries())
      .map(([ymd, dayOrders]) => {
        const completedSum = dayOrders
          .filter((o) => o.status === "completed")
          .reduce((sum, o) => sum + Number(o.total || 0), 0);
        const dayMeta = `${fmtOrderCount(dayOrders.length)}${
          completedSum > 0 ? ` · dokončené ${eur(completedSum)}` : ""
        }`;
        return `
          <div class="history-day" data-day="${esc(ymd)}">
            <div class="history-day__head">
              <span class="history-day__label">${esc(fmtDateHeading(ymd, todayYMD))}</span>
              <span class="history-day__meta">${esc(dayMeta)}</span>
            </div>
            <div class="history-day__cards">
              ${dayOrders.map(renderHistoryCard).join("")}
            </div>
          </div>`;
      })
      .join("");
  }
}

/* ---------- Live odber Firestore ---------- */
function sortIncomingOrders(docs) {
  return docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => {
      const ta = a.createdAt?.toMillis?.() ?? (a.expiresAt ? a.expiresAt - 300000 : 0);
      const tb = b.createdAt?.toMillis?.() ?? (b.expiresAt ? b.expiresAt - 300000 : 0);
      return tb - ta;
    });
}

function applyOrdersSnapshot(incoming) {
  const visible =
    userRole === "staff"
      ? incoming.filter((o) => o.status === "pending" || o.status === "accepted" || isOrderFromToday(o))
      : incoming;

  for (const id of resolvingIds) {
    const found = visible.find((o) => o.id === id);
    if (!found || found.status !== "pending") resolvingIds.delete(id);
  }
  for (const id of expiringIds) {
    const found = visible.find((o) => o.id === id);
    if (!found || found.status !== "pending") expiringIds.delete(id);
  }

  const currentPending = visible.filter((o) => o.status === "pending");
  const newPending = initialLoaded
    ? currentPending.filter((o) => !knownPendingIds.has(o.id))
    : [];

  knownPendingIds = new Set(currentPending.map((o) => o.id));
  initialLoaded = true;
  allOrders = visible;

  checkExpirations();
  renderOrders();

  if (newPending.length) {
    checkAlarmTick(true);
    try {
      newPending.forEach((o) => {
        sendLocalNotification(o);
      });
    } catch (err) {
      console.warn("Upozornenie na novú objednávku zlyhalo:", err);
    }
  } else {
    checkAlarmTick(false);
  }
}

function ordersQuery() {
  if (userRole === "staff") {
    activeQueryDayYMD = bratislavaTodayYMD();
    return query(
      collection(db, "orders"),
      where("expiresAt", ">=", bratislavaStartOfTodayMs()),
      orderBy("expiresAt", "desc"),
      limit(150)
    );
  }
  activeQueryDayYMD = "";
  return query(collection(db, "orders"), orderBy("expiresAt", "desc"), limit(300));
}

async function syncOrdersOnce() {
  if (!db || $("#adminView").hidden) return;
  try {
    const snap = await getDocs(ordersQuery());
    applyOrdersSnapshot(sortIncomingOrders(snap.docs));
  } catch (err) {
    console.warn("Synchronizácia objednávok zlyhala:", err);
  }
}

function subscribeOrders() {
  if (!db) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (unsubOrders) {
    unsubOrders();
    unsubOrders = null;
  }
  const liveEl = $("#liveIndicator");
  const liveTxt = $("#liveText");
  liveEl.className = "admin-live";
  liveTxt.textContent = "Pripájam sa…";

  unsubOrders = onSnapshot(
    ordersQuery(),
    (snap) => {
      liveEl.className = "admin-live is-live";
      liveTxt.textContent = "Online · živé sledovanie";
      applyOrdersSnapshot(sortIncomingOrders(snap.docs));
    },
    (err) => {
      console.error("Chyba Firestore streamu:", err);
      if (unsubOrders) {
        unsubOrders();
        unsubOrders = null;
      }
      liveEl.className = "admin-live is-err";
      liveTxt.textContent = "Chyba pripojenia – skúšam znova…";
      reconnectTimer = setTimeout(() => {
        if (!$("#adminView").hidden && auth?.currentUser && !auth.currentUser.isAnonymous) {
          subscribeOrders();
        }
      }, 5000);
    }
  );
}

function updateTabletClock(nowDate = new Date()) {
  const el = $("#tabletClock");
  if (!el) return;
  el.textContent = fmtClock(nowDate.getTime());
}

function tickTimers() {
  const now = Date.now();
  const nowDate = new Date(now);
  updateTabletClock(nowDate);
  if (userRole === "staff" && activeQueryDayYMD && bratislavaTodayYMD(nowDate) !== activeQueryDayYMD) {
    subscribeOrders();
  }
  checkExpirations();
  allOrders.forEach((o) => {
    if (o.status === "pending") {
      const card = document.querySelector(`.aorder[data-order-id="${CSS.escape(o.id)}"]`);
      if (!card) return;
      const rem = (o.expiresAt || 0) - now;
      const timerEl = card.querySelector(".aorder__timer");
      if (timerEl) timerEl.textContent = fmtMMSS(rem);
      const clockEl = card.querySelector(".aorder__eta-clock");
      if (clockEl) clockEl.textContent = `cca ${fmtClock(now + getOrderEta(o.id) * 60000)}`;
      card.classList.toggle("aorder--urgent", rem <= 60000);
      return;
    }

    if (o.status === "accepted" && o.estimatedAt) {
      const card = document.querySelector(`.aorder[data-accepted-id="${CSS.escape(o.id)}"]`);
      if (!card) return;
      const badge = card.querySelector(".aorder__eta-badge");
      const remEl = card.querySelector(".aorder__eta-rem");
      const etaRem = fmtRemainingEta(o.estimatedAt, now);
      if (remEl && etaRem.text) remEl.textContent = etaRem.text;
      if (badge) badge.classList.toggle("is-late", etaRem.late);
    }
  });
  updateOrderingToggleUI(nowDate);
  checkAlarmTick(false);
}

/* ---------- Auth & UI udalosti ---------- */
function showView(isAdmin) {
  $("#loginView").hidden = isAdmin;
  $("#adminView").hidden = !isAdmin;
  if (!isAdmin) {
    const passInp = $("#loginPass");
    if (passInp) passInp.value = "";
    if (window.location.hash === "#dashboard") {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
  }
}

if (!configured) {
  $("#adminConfigWarn").hidden = false;
  $("#loginSubmitBtn").disabled = true;
}

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("#loginError");
  errEl.hidden = true;
  if (!configured || !auth) return;

  const email = $("#loginEmail").value.trim();
  const pass = $("#loginPass").value;
  const btn = $("#loginSubmitBtn");
  btn.disabled = true;
  btn.textContent = "Prihlasujem…";
  unlockAudio();

  try {
    await signInWithEmailAndPassword(auth, email, pass);
    if (window.location.hash !== "#dashboard") {
      window.history.pushState({ view: "admin" }, "", `${window.location.pathname}${window.location.search}#dashboard`);
    }
  } catch (err) {
    console.error("Prihlásenie zlyhalo:", err);
    errEl.textContent = "Nesprávny e-mail alebo heslo.";
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Prihlásiť sa";
  }
});

$("#logoutBtn").addEventListener("click", async () => {
  resolvingIds.clear();
  lastBeepAt = 0;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (unsubOrders) {
    unsubOrders();
    unsubOrders = null;
  }
  if (unsubSettings) {
    unsubSettings();
    unsubSettings = null;
  }
  cleanupLiveVisitors();
  initialLoaded = false;
  knownPendingIds.clear();
  userRole = null;
  applyRoleUI();
  updateSoundBtn();
  if (auth) await signOut(auth);
});

function bratislavaStartOfTodayMs(nowDate = new Date()) {
  const ymd = bratislavaTodayYMD(nowDate);
  const [y, m, d] = ymd.split("-").map(Number);
  // Prejdi možné UTC posuny (CET UTC+1 / CEST UTC+2) a nájdi presnú polnoc v Bratislave
  for (let offsetH = 1; offsetH <= 2; offsetH++) {
    const utcMs = Date.UTC(y, m - 1, d, 0, 0, 0) - offsetH * 3600000;
    const probe = new Date(utcMs);
    const { min } = bratislavaNow(probe);
    if (bratislavaTodayYMD(probe) === ymd && min === 0) return utcMs;
  }
  return Date.UTC(y, m - 1, d) - 3600000;
}

function orderTimestampMs(order) {
  return order.createdAt?.toMillis?.() ?? (order.expiresAt ? order.expiresAt - 300000 : Date.now());
}

function isOrderFromToday(order, nowDate = new Date()) {
  const ms = orderTimestampMs(order);
  return bratislavaTodayYMD(new Date(ms)) === bratislavaTodayYMD(nowDate);
}

function matchesDateFilter(order, filter, nowDate = new Date()) {
  if (!filter || filter === "all") return true;
  const orderYMD = bratislavaTodayYMD(new Date(orderTimestampMs(order)));
  const todayYMD = bratislavaTodayYMD(nowDate);
  if (filter === "today") return orderYMD === todayYMD;
  if (filter === "yesterday") return orderYMD === addDaysYMD(todayYMD, -1);
  if (filter === "7d") return orderYMD >= addDaysYMD(todayYMD, -6);
  if (filter === "30d") return orderYMD >= addDaysYMD(todayYMD, -29);
  return true;
}

function fmtDateHeading(ymd, todayYMD) {
  const [y, m, d] = ymd.split("-").map(Number);
  const shortDate = `${d}. ${m}. ${y}`;
  if (ymd === todayYMD) return `Dnes · ${shortDate}`;
  if (ymd === addDaysYMD(todayYMD, -1)) return `Včera · ${shortDate}`;
  const weekday = new Intl.DateTimeFormat("sk-SK", { weekday: "long", timeZone: "UTC" }).format(
    new Date(Date.UTC(y, m - 1, d))
  );
  const capWeekday = weekday ? weekday.charAt(0).toUpperCase() + weekday.slice(1) : "";
  return capWeekday ? `${capWeekday} · ${shortDate}` : shortDate;
}

function fmtOrderCount(n) {
  if (n === 1) return "1 objednávka";
  if (n >= 2 && n <= 4) return `${n} objednávky`;
  return `${n} objednávok`;
}

function applyRoleUI() {
  const ctrl = $("#orderingModeCtrl");
  const schedCard = $("#adminScheduleCard");
  const pricesCard = $("#adminPricesCard");
  const statsCard = $("#adminStatsCard");
  const roleBadge = $("#roleBadge");
  const histTitle = $("#historyTitle");
  const dateFilters = $("#historyDateGroup");
  if (ctrl) ctrl.hidden = userRole !== "admin";
  if (schedCard) schedCard.hidden = userRole !== "admin";
  if (userRole !== "admin") closeScheduleModal();
  if (pricesCard) pricesCard.hidden = userRole !== "admin";
  if (statsCard) statsCard.hidden = userRole !== "admin";
  if (dateFilters) dateFilters.hidden = userRole !== "admin";
  if (roleBadge) {
    if (userRole === "staff") {
      roleBadge.textContent = "Kuchyňa · len dnešné objednávky";
      roleBadge.hidden = false;
    } else {
      roleBadge.hidden = true;
    }
  }
  if (histTitle) {
    histTitle.textContent = userRole === "staff" ? "Dnešné vybavené objednávky" : "História objednávok";
  }
  updateScheduleCardSummary();
}

const WEEK_DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

function updateScheduleCardSummary() {
  const el = $("#adminScheduleSummary");
  if (!el) return;
  const current = normalizeScheduleData(remoteScheduleData, getDefaultScheduleSnapshot());
  const hasNotice = Boolean(current.announcement?.enabled && current.announcement?.text);
  let noticePart = null;
  if (hasNotice) {
    if (current.announcement.type === "closed") {
      noticePart = "Oznam: Zatvorené";
    } else if (current.announcement.type === "warning") {
      noticePart = "Aktívne upozornenie na webe";
    } else {
      noticePart = "Aktívny oznam na webe";
    }
  }
  const spCount = current.specialHours.length;
  const spPart =
    spCount === 0
      ? null
      : spCount === 1
        ? "1 plánovaná výnimka"
        : spCount < 5
          ? `${spCount} plánované výnimky`
          : `${spCount} plánovaných výnimiek`;

  if (!noticePart && !spPart) {
    el.textContent = "Štandardné otváracie hodiny · bez aktívneho oznamu";
  } else if (noticePart && !spPart) {
    el.textContent = `${noticePart} · bez výnimiek`;
  } else if (!noticePart && spPart) {
    el.textContent = `Oznam vypnutý · ${spPart}`;
  } else {
    el.textContent = `${noticePart} · ${spPart}`;
  }
}

function renderScheduleSpecialList() {
  const listEl = $("#schedSpecialList");
  if (!listEl || !scheduleDraft) return;
  const rows = scheduleDraft.specialHours;
  if (!rows.length) {
    listEl.innerHTML = `<p class="sched-special-empty">Žiadne plánované voľno ani mimoriadne zmeny otváracích hodín.</p>`;
    return;
  }
  listEl.innerHTML = rows
    .map((sp, idx) => {
      const isCustom = Boolean(sp.open && sp.close);
      return `<div class="sched-sp-row" data-sp-idx="${idx}">
        <div class="sched-sp-row__head">
          <span class="sched-sp-row__num">Výnimka ${idx + 1}</span>
          <button type="button" class="sched-sp-row__del" data-sp-del="${idx}" aria-label="Odstrániť výnimku">×</button>
        </div>
        <div class="sched-sp-row__dates">
          <label class="efield">
            <span>Od *</span>
            <input type="date" data-sp-field="from" value="${esc(sp.from || "")}">
          </label>
          <label class="efield">
            <span>Do</span>
            <input type="date" data-sp-field="to" value="${esc(sp.to || sp.from || "")}">
          </label>
        </div>
        <label class="efield">
          <span>Režim</span>
          <select data-sp-mode="${idx}">
            <option value="closed"${!isCustom ? " selected" : ""}>Zatvorené / Voľno</option>
            <option value="custom"${isCustom ? " selected" : ""}>Zmenená otváracia doba</option>
          </select>
        </label>
        <div class="sched-sp-row__times"${!isCustom ? " hidden" : ""}>
          <label class="efield">
            <span>Otvorenie *</span>
            <input type="time" data-sp-field="open" value="${esc(sp.open || "11:00")}">
          </label>
          <label class="efield">
            <span>Zatvorenie *</span>
            <input type="time" data-sp-field="close" value="${esc(sp.close || "20:00")}">
          </label>
        </div>
        <label class="efield">
          <span>Poznámka (voliteľné)</span>
          <input type="text" data-sp-field="note" maxlength="80" value="${esc(sp.note || "")}" placeholder="Napr. Sviatok / Dovolenka">
        </label>
      </div>`;
    })
    .join("");
}

function renderScheduleHoursList() {
  const listEl = $("#schedHoursList");
  if (!listEl || !scheduleDraft) return;
  listEl.innerHTML = WEEK_DISPLAY_ORDER.map((dayIdx) => {
    const h = scheduleDraft.hours[dayIdx] || { day: "", open: null, close: null, orderClose: null };
    const isOpen = Boolean(h.open && h.close);
    const openVal = h.open || "11:00";
    const closeVal = h.close || "20:45";
    const orderCloseVal = h.orderClose || closeVal;
    return `<div class="sched-day${!isOpen ? " is-closed" : ""}" data-day-idx="${dayIdx}">
      <div class="sched-day__head">
        <span class="sched-day__name">${esc(h.day)}</span>
        <label class="sched-day__toggle">
          <input type="checkbox" data-day-open="${dayIdx}"${isOpen ? " checked" : ""}>
          <span>${isOpen ? "Otvorené" : "Zatvorené"}</span>
        </label>
      </div>
      <div class="sched-day__times">
        <label class="sched-day__field">
          <span>Otvorenie</span>
          <input type="time" data-day-time="open" data-day-target="${dayIdx}" value="${esc(openVal)}"${!isOpen ? " disabled" : ""} aria-label="Otvorenie ${esc(h.day)}">
        </label>
        <label class="sched-day__field">
          <span>Zatvorenie</span>
          <input type="time" data-day-time="close" data-day-target="${dayIdx}" value="${esc(closeVal)}"${!isOpen ? " disabled" : ""} aria-label="Zatvorenie ${esc(h.day)}">
        </label>
        <label class="sched-day__field sched-day__field--cutoff">
          <span>Online do</span>
          <input type="time" data-day-time="orderClose" data-day-target="${dayIdx}" value="${esc(orderCloseVal)}"${!isOpen ? " disabled" : ""} aria-label="Online objednávky do ${esc(h.day)}">
        </label>
      </div>
    </div>`;
  }).join("");
}

function showScheduleError(msg) {
  const errEl = $("#scheduleModalError");
  if (!errEl) return;
  if (!msg) {
    errEl.hidden = true;
    errEl.textContent = "";
    return;
  }
  errEl.textContent = msg;
  errEl.hidden = false;
  errEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function openScheduleModal() {
  if (!db || userRole !== "admin") return;
  scheduleDraft = normalizeScheduleData(remoteScheduleData, getDefaultScheduleSnapshot());
  const a = scheduleDraft.announcement;
  $("#schedNoticeEnabled").checked = Boolean(a.enabled);
  $("#schedNoticeType").value = a.type || "info";
  $("#schedNoticeTitle").value = a.title || "";
  $("#schedNoticeText").value = a.text || "";
  $("#schedNoticeFrom").value = a.from || "";
  $("#schedNoticeTo").value = a.to || "";
  $("#schedNoticeClosable").checked = Boolean(a.closable);
  showScheduleError("");
  renderScheduleSpecialList();
  renderScheduleHoursList();
  const schedModal = $("#adminScheduleModal");
  if (schedModal && !schedModal.open) schedModal.showModal();
}

function closeScheduleModal() {
  const modal = $("#adminScheduleModal");
  if (!modal) return;
  if (modal.open) modal.close();
  scheduleDraft = null;
}

function readScheduleSpecialFromDOM() {
  const listEl = $("#schedSpecialList");
  if (!listEl) return [];
  return Array.from(listEl.querySelectorAll("[data-sp-idx]")).map((row) => {
    const mode = row.querySelector("[data-sp-mode]")?.value || "closed";
    return {
      from: String(row.querySelector('[data-sp-field="from"]')?.value || "").trim(),
      to: String(row.querySelector('[data-sp-field="to"]')?.value || "").trim(),
      mode,
      open: String(row.querySelector('[data-sp-field="open"]')?.value || "").trim(),
      close: String(row.querySelector('[data-sp-field="close"]')?.value || "").trim(),
      note: String(row.querySelector('[data-sp-field="note"]')?.value || "").trim()
    };
  });
}

async function saveSchedule(e) {
  e.preventDefault();
  if (!db || userRole !== "admin" || scheduleSaving) return;
  showScheduleError("");

  const noticeEnabled = Boolean($("#schedNoticeEnabled").checked);
  const noticeType = ["info", "warning", "closed"].includes($("#schedNoticeType").value)
    ? $("#schedNoticeType").value
    : "info";
  const noticeTitle = String($("#schedNoticeTitle").value || "").trim().slice(0, 80);
  const noticeText = String($("#schedNoticeText").value || "").trim().slice(0, 300);
  const noticeFrom = String($("#schedNoticeFrom").value || "").trim();
  const noticeTo = String($("#schedNoticeTo").value || "").trim();
  const noticeClosable = Boolean($("#schedNoticeClosable").checked);

  if (noticeEnabled && !noticeText) {
    showScheduleError("Ak chcete zobraziť oznam na vrchu stránky, vyplňte text oznamu.");
    return;
  }
  if (noticeFrom && noticeTo && noticeTo < noticeFrom) {
    showScheduleError("Pri ozname nemôže byť dátum „Do“ skôr ako dátum „Od“.");
    return;
  }

  const rawSpecial = readScheduleSpecialFromDOM();
  if (rawSpecial.length > 40) {
    showScheduleError("Môžete uložiť maximálne 40 výnimiek alebo termínov voľna.");
    return;
  }

  const cleanSpecial = [];
  for (let i = 0; i < rawSpecial.length; i += 1) {
    const row = rawSpecial[i];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.from)) {
      showScheduleError(`Vo výnimke č. ${i + 1} zadajte platný začiatočný dátum „Od“.`);
      return;
    }
    const resolvedTo = row.to || row.from;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(resolvedTo) || resolvedTo < row.from) {
      showScheduleError(`Vo výnimke od ${row.from} nemôže byť dátum „Do“ skôr ako „Od“.`);
      return;
    }
    if (row.mode === "custom") {
      if (!row.open || !row.close || row.open >= row.close) {
        showScheduleError(`Vo výnimke od ${row.from} zadajte platný čas otvorenia a zatvorenia.`);
        return;
      }
      cleanSpecial.push({
        from: row.from,
        to: resolvedTo,
        open: row.open,
        close: row.close,
        note: row.note.slice(0, 80)
      });
    } else {
      cleanSpecial.push({
        from: row.from,
        to: resolvedTo,
        open: null,
        close: null,
        note: row.note.slice(0, 80) || "Zatvorené"
      });
    }
  }

  const defaults = getDefaultScheduleSnapshot();
  const cleanHours = Array.from({ length: 7 }, (_, dayIdx) => {
    const row = $(`#schedHoursList [data-day-idx="${dayIdx}"]`);
    const dayName = defaults.hours[dayIdx]?.day || "";
    const isOpen = Boolean(row?.querySelector(`[data-day-open="${dayIdx}"]`)?.checked);
    if (!isOpen) return { day: dayName, open: null, close: null, orderClose: null };
    const open = String(row?.querySelector('[data-day-time="open"]')?.value || "").trim();
    const close = String(row?.querySelector('[data-day-time="close"]')?.value || "").trim();
    const orderClose = String(row?.querySelector('[data-day-time="orderClose"]')?.value || "").trim() || close;
    return { day: dayName, open, close, orderClose };
  });

  for (const h of cleanHours) {
    if (h.open !== null && (!h.open || !h.close || h.open >= h.close)) {
      showScheduleError(`Zadajte platný čas otvorenia a zatvorenia pre ${h.day} (otvorenie musí byť skôr ako zatvorenie).`);
      return;
    }
    if (h.open !== null && (!h.orderClose || h.orderClose <= h.open || h.orderClose > h.close)) {
      showScheduleError(`Čas „Online do“ pre ${h.day} musí byť medzi otvorením (${h.open}) a zatvorením (${h.close}).`);
      return;
    }
  }

  const saveBtn = $("#schedSaveBtn");
  const resetBtn = $("#schedResetBtn");
  scheduleSaving = true;
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = "Ukladám…";
  }
  if (resetBtn) resetBtn.disabled = true;

  try {
    await setDoc(doc(db, "settings", "schedule"), {
      hours: cleanHours,
      specialHours: cleanSpecial,
      announcement: {
        enabled: noticeEnabled,
        type: noticeType,
        title: noticeTitle,
        text: noticeText,
        from: noticeFrom,
        to: noticeTo,
        closable: noticeClosable
      },
      updatedAt: serverTimestamp()
    });
    closeScheduleModal();
  } catch (err) {
    console.error("Uloženie rozvrhu zlyhalo:", err);
    showScheduleError("Rozvrh sa nepodarilo uložiť. Skontrolujte oprávnenia a Firestore pravidlá.");
  } finally {
    scheduleSaving = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Uložiť zmeny";
    }
    if (resetBtn) resetBtn.disabled = false;
  }
}

async function resetScheduleToDefaults() {
  if (!db || userRole !== "admin" || scheduleSaving) return;
  if (!window.confirm("Naozaj obnoviť pracovnú dobu, výnimky a oznam na pôvodné hodnoty?")) return;
  showScheduleError("");
  const saveBtn = $("#schedSaveBtn");
  const resetBtn = $("#schedResetBtn");
  scheduleSaving = true;
  if (saveBtn) saveBtn.disabled = true;
  if (resetBtn) resetBtn.disabled = true;
  try {
    await deleteDoc(doc(db, "settings", "schedule"));
    closeScheduleModal();
  } catch (err) {
    console.error("Obnovenie rozvrhu zlyhalo:", err);
    showScheduleError("Nepodarilo sa obnoviť predvolený rozvrh. Skontrolujte oprávnenia.");
  } finally {
    scheduleSaving = false;
    if (saveBtn) saveBtn.disabled = false;
    if (resetBtn) resetBtn.disabled = false;
  }
}

function bratislavaNow(nowDate = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Bratislava",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(nowDate);
  const get = (t) => parts.find((p) => p.type === t).value;
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { day, min: (+get("hour") % 24) * 60 + +get("minute") };
}

function bratislavaTodayYMD(nowDate = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bratislava" }).format(nowDate);
}

function addDaysYMD(ymd, add) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + add)).toISOString().slice(0, 10);
}

const toMin = (t) => {
  const [h, m] = t.split(":");
  return +h * 60 + +m;
};
const fromMin = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function effectiveHoursForDate(ymd, dayIdx, todayYMD) {
  const base = typeof HOURS !== "undefined" && Array.isArray(HOURS) ? HOURS[dayIdx] : null;
  if (!base) return { day: "", open: null, close: null, orderClose: null };
  const list = typeof SPECIAL_HOURS !== "undefined" && Array.isArray(SPECIAL_HOURS) ? SPECIAL_HOURS : [];
  for (const s of list) {
    if (!s) continue;
    const match = s.date ? s.date === ymd : (s.from || s.to) && (!s.from || ymd >= s.from) && (!s.to || ymd <= s.to);
    if (match) return { day: base.day, open: s.open || null, close: s.close || null, orderClose: null };
  }
  const a = typeof ANNOUNCEMENT !== "undefined" ? ANNOUNCEMENT : null;
  if (a && a.enabled && a.type === "closed") {
    const noticeMatch = !a.from && !a.to
      ? ymd === todayYMD
      : (!a.from || ymd >= a.from) && (!a.to || ymd <= a.to);
    if (noticeMatch) return { day: base.day, open: null, close: null, orderClose: null };
  }
  return { day: base.day, open: base.open, close: base.close, orderClose: base.orderClose || null };
}

function getScheduleOrderState(nowDate = new Date()) {
  if (typeof HOURS === "undefined") {
    return { open: true, reason: "open", cutoffTime: "", cutoffMinutes: 15, nextLabel: "" };
  }
  const { day, min } = bratislavaNow(nowDate);
  const todayYMD = bratislavaTodayYMD(nowDate);
  const effToday = effectiveHoursForDate(todayYMD, day, todayYMD);
  const cutoff = typeof ORDER_CUTOFF_MIN === "number" ? ORDER_CUTOFF_MIN : 15;

  if (effToday.open && effToday.close) {
    const openMin = toMin(effToday.open);
    const closeMin = toMin(effToday.close);
    const rawCutoffMin = effToday.orderClose
      ? Math.min(closeMin, toMin(effToday.orderClose))
      : closeMin - cutoff;
    const cutoffMin = Math.max(openMin, rawCutoffMin);
    const cutoffTime = fromMin(cutoffMin);
    const effectiveCutoff = Math.max(0, closeMin - cutoffMin);

    if (min >= openMin && min < cutoffMin) {
      return { open: true, reason: "open", cutoffTime, cutoffMinutes: effectiveCutoff, nextLabel: "" };
    }
    if (min >= cutoffMin && min < closeMin) {
      return { open: false, reason: "cutoff", cutoffTime, cutoffMinutes: effectiveCutoff, nextLabel: "" };
    }
  }

  let nextLabel = "";
  for (let add = 0; add < 14; add++) {
    const eff = effectiveHoursForDate(addDaysYMD(todayYMD, add), (day + add) % 7, todayYMD);
    if (!eff.open) continue;
    if (add === 0 && min >= toMin(eff.open)) continue;
    const when = add === 0 ? "dnes" : add === 1 ? "zajtra" : eff.day.toLowerCase();
    nextLabel = `${when} o ${eff.open}`;
    break;
  }
  return { open: false, reason: "closed", cutoffTime: "", cutoffMinutes: cutoff, nextLabel };
}

function updateOrderingToggleUI(nowDate = new Date()) {
  const ctrl = $("#orderingModeCtrl");
  const warn = $("#orderingPausedAdminWarn");
  const sched = getScheduleOrderState(nowDate);

  if (ctrl) {
    ctrl.querySelectorAll("[data-order-mode]").forEach((btn) => {
      const m = btn.dataset.orderMode;
      const active = orderingMode === m;
      btn.setAttribute("aria-pressed", String(active));
      btn.disabled = orderingBusy;
      btn.classList.toggle("is-auto", active && m === "auto");
      btn.classList.toggle("is-closed-auto", active && m === "auto" && !sched.open);
      btn.classList.toggle("is-on", active && m === "on");
      btn.classList.toggle("is-off", active && m === "off");
    });
  }

  if (warn) {
    if (orderingMode === "off") {
      warn.hidden = false;
      warn.className = "awarn awarn--paused";
      warn.innerHTML =
        "Online objednávky sú <strong>RUČNE VYPNUTÉ</strong>. Na hlavnej stránke sa zobrazuje oznam o pozastavení a zákazníci nemôžu odosielať objednávky.";
    } else if (orderingMode === "on" && !sched.open) {
      warn.hidden = false;
      warn.className = "awarn awarn--force-on";
      warn.innerHTML =
        "Online objednávky sú <strong>RUČNE ZAPNUTÉ mimo otváracej doby</strong> (napr. na testovanie). Po skončení prepnite späť na <strong>Auto</strong>.";
    } else if (orderingMode === "auto" && !sched.open) {
      warn.hidden = false;
      warn.className = "awarn awarn--paused";
      const hint = userRole === "admin" ? " Pre testovanie prepnite hore na <strong>Zapnuté</strong>." : "";
      warn.innerHTML =
        sched.reason === "cutoff"
          ? `Online objednávky sú automaticky <strong>VYPNUTÉ</strong> (${sched.cutoffMinutes} minút pred záverečnou, od ${esc(sched.cutoffTime)}).${hint}`
          : `Online objednávky sú automaticky <strong>VYPNUTÉ</strong> (mimo otváracej doby${sched.nextLabel ? ` · najbližšie sa zapnú ${esc(sched.nextLabel)}` : ""}).${hint}`;
    } else {
      warn.hidden = true;
    }
  }
}

function subscribeOrderingSettings() {
  if (!db || unsubSettings) return;
  unsubSettings = onSnapshot(
    doc(db, "settings", "ordering"),
    (snap) => {
      const data = snap.exists() ? snap.data() : {};
      orderingMode = ["auto", "on", "off"].includes(data?.mode)
        ? data.mode
        : data?.enabled === false
          ? "off"
          : "auto";
      updateOrderingToggleUI();
    },
    (err) => {
      console.warn("Načítanie stavu objednávok zlyhalo:", err);
    }
  );
}

async function setOrderingMode(nextMode) {
  if (!db || orderingBusy || !["auto", "on", "off"].includes(nextMode) || nextMode === orderingMode) return;
  orderingBusy = true;
  updateOrderingToggleUI();
  try {
    await setDoc(doc(db, "settings", "ordering"), {
      mode: nextMode,
      enabled: nextMode !== "off",
      message: DEFAULT_PAUSED_MESSAGE,
      updatedAt: serverTimestamp()
    });
    orderingMode = nextMode;
  } catch (err) {
    console.error("Zmena stavu online objednávok zlyhala:", err);
    alert("Nepodarilo sa uložiť režim online objednávok. Skontrolujte Firestore pravidlá.");
  } finally {
    orderingBusy = false;
    updateOrderingToggleUI();
  }
}

$("#orderingModeCtrl").addEventListener("click", (e) => {
  if (userRole !== "admin") return;
  const btn = e.target.closest("[data-order-mode]");
  if (!btn) return;
  setOrderingMode(btn.dataset.orderMode);
});

$("#notifBtn").addEventListener("click", async () => {
  unlockAudio();
  if (!("Notification" in window)) return;
  try {
    await Notification.requestPermission();
  } catch {
    // staršie Safari callback
  }
  updateNotifBtn();
});

$("#soundBtn").addEventListener("click", () => {
  if (soundEnabled && isAudioLocked()) {
    soundEnabled = true;
    unlockAudio();
    lastBeepAt = Date.now();
    playBeep();
    updateSoundBtn();
    return;
  }
  soundEnabled = !soundEnabled;
  if (soundEnabled) {
    unlockAudio();
    lastBeepAt = Date.now();
    playBeep();
  }
  updateSoundBtn();
});

$("#pendingList").addEventListener("click", (e) => {
  const etaBtn = e.target.closest("[data-eta-id]");
  if (etaBtn) {
    const id = etaBtn.dataset.etaId;
    const delta = Number(etaBtn.dataset.etaD);
    const next = Math.max(ETA_MIN, Math.min(ETA_MAX, getOrderEta(id) + delta));
    selectedEtas.set(id, next);

    const card = etaBtn.closest(".aorder");
    if (card) {
      const valEl = card.querySelector(".aorder__eta-val");
      const clockEl = card.querySelector(".aorder__eta-clock");
      if (valEl) valEl.textContent = `${next} min`;
      if (clockEl) clockEl.textContent = `cca ${fmtClock(Date.now() + next * 60000)}`;
      const minusBtn = card.querySelector(`[data-eta-d="-${ETA_STEP}"]`);
      const plusBtn = card.querySelector(`[data-eta-d="${ETA_STEP}"]`);
      if (minusBtn) minusBtn.disabled = next <= ETA_MIN;
      if (plusBtn) plusBtn.disabled = next >= ETA_MAX;
    }
    return;
  }

  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  unlockAudio();
  const act = btn.dataset.act;
  const eta = act === "accepted" ? getOrderEta(btn.dataset.id) : undefined;
  updateOrderStatus(btn.dataset.id, act, btn, eta);
});

function updatePrinterBtn() {
  const btn = $("#printerBtn");
  if (!btn) return;
  if (!isWebBluetoothSupported()) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  if (isPrinterConnected()) {
    btn.textContent = `Tlačiareň: ${getPrinterName()}`;
    btn.classList.add("btn--printer-ok");
  } else {
    btn.textContent = "Pripojiť tlačiareň";
    btn.classList.remove("btn--printer-ok");
  }
}

onPrinterStateChange(updatePrinterBtn);
updatePrinterBtn();

function openPrinterManageModal() {
  const modal = $("#adminConfirmModal");
  if (!modal) return;
  $("#confirmTitle").textContent = "Bluetooth tlačiareň";
  $("#confirmDesc").textContent = `Pripojená tlačiareň: ${getPrinterName()}. Prijaté objednávky sa tlačia automaticky.`;
  $("#confirmSummary").innerHTML = `
    <div class="cmodal__row">
      <span>Stav spojenia</span>
      <strong style="color:#86EFAC">Pripojená</strong>
    </div>
    <button type="button" class="btn btn--ghost btn--sm" id="printerTestBtn" style="align-self:flex-start;margin-top:4px">Vytlačiť skúšobný lístok</button>`;
  const testBtn = $("#printerTestBtn");
  if (testBtn) {
    testBtn.addEventListener("click", async () => {
      testBtn.disabled = true;
      testBtn.textContent = "Tlačím…";
      try {
        await printTestReceipt();
        testBtn.textContent = "Odoslané na tlačiareň";
      } catch (err) {
        testBtn.textContent = "Vytlačiť skúšobný lístok";
        alert(err?.message || "Skúšobná tlač zlyhala.");
      } finally {
        testBtn.disabled = false;
      }
    });
  }
  const okBtn = $("#confirmOkBtn");
  okBtn.disabled = false;
  okBtn.textContent = "Odpojiť tlačiareň";
  pendingConfirmAction = () => {
    disconnectPrinter();
    updatePrinterBtn();
  };
  if (!modal.open) modal.showModal();
}

$("#printerBtn")?.addEventListener("click", async () => {
  if (!isWebBluetoothSupported()) return;
  if (isPrinterConnected()) {
    openPrinterManageModal();
    return;
  }
  const btn = $("#printerBtn");
  btn.disabled = true;
  btn.textContent = "Pripájam…";
  try {
    await connectPrinter();
  } catch (err) {
    if (err?.name !== "NotFoundError") {
      console.error("Pripojenie tlačiarne zlyhalo:", err);
      alert(err?.message || "Tlačiareň sa nepodarilo pripojiť. Skontrolujte, či je zapnutý Bluetooth a tlačiareň.");
    }
  } finally {
    btn.disabled = false;
    updatePrinterBtn();
  }
});

async function initBatteryStatus() {
  const badge = $("#batteryBadge");
  const pctEl = $("#batteryPct");
  const fillEl = $("#batteryFill");
  const boltEl = $("#batteryBolt");
  if (!badge || !pctEl || typeof navigator.getBattery !== "function") return;
  try {
    const battery = await navigator.getBattery();
    const render = () => {
      const pct = Math.max(0, Math.min(100, Math.round(Number(battery.level || 0) * 100)));
      const charging = Boolean(battery.charging);
      pctEl.textContent = `${pct}%`;
      if (fillEl) {
        const w = Math.max(1.6, (14.4 * pct) / 100);
        fillEl.setAttribute("width", w.toFixed(1));
      }
      if (boltEl) boltEl.hidden = !charging;
      badge.classList.toggle("is-charging", charging);
      badge.classList.toggle("is-low", !charging && pct <= 20);
      badge.classList.toggle("is-mid", !charging && pct > 20 && pct <= 40);
      badge.hidden = false;
    };
    render();
    battery.addEventListener("levelchange", render);
    battery.addEventListener("chargingchange", render);
  } catch {
    // Battery API zablokované alebo nedostupné
  }
}

updateTabletClock();
initBatteryStatus();

$("#acceptedList").addEventListener("click", (e) => {
  const doneBtn = e.target.closest("[data-complete-id]");
  if (doneBtn) {
    completeOrder(doneBtn.dataset.completeId, doneBtn);
    return;
  }
  const editBtn = e.target.closest("[data-edit-id]");
  if (editBtn) {
    openEditModal(editBtn.dataset.editId);
    return;
  }
  const revBtn = e.target.closest("[data-revisions-id]");
  if (revBtn) {
    openRevisionsModal(revBtn.dataset.revisionsId);
    return;
  }
  const printBtn = e.target.closest("[data-print-id]");
  if (printBtn) {
    reprintOrder(printBtn.dataset.printId, printBtn);
    return;
  }
  const cancelBtn = e.target.closest("[data-cancel-id]");
  if (cancelBtn) {
    cancelOrder(cancelBtn.dataset.cancelId, cancelBtn);
  }
});

$("#adminEditModal").addEventListener("click", (e) => {
  if (e.target.closest("[data-edit-close]")) {
    closeEditModal();
    return;
  }
  if (!editState) return;

  const qtyBtn = e.target.closest("[data-eqty-idx]");
  if (qtyBtn) {
    const idx = Number(qtyBtn.dataset.eqtyIdx);
    const delta = Number(qtyBtn.dataset.eqtyD);
    const it = editState.items[idx];
    if (!it) return;
    it.qty += delta;
    if (it.qty <= 0) {
      editState.items.splice(idx, 1);
      if (editState.openPickerIdx === idx) editState.openPickerIdx = null;
      else if (editState.openPickerIdx !== null && editState.openPickerIdx > idx) editState.openPickerIdx -= 1;
    } else {
      syncEditItemSauces(it);
    }
    renderEditItems();
    updateEditSummary(true);
    return;
  }

  const delBtn = e.target.closest("[data-edel-idx]");
  if (delBtn) {
    const idx = Number(delBtn.dataset.edelIdx);
    editState.items.splice(idx, 1);
    if (editState.openPickerIdx === idx) editState.openPickerIdx = null;
    else if (editState.openPickerIdx !== null && editState.openPickerIdx > idx) editState.openPickerIdx -= 1;
    renderEditItems();
    updateEditSummary(true);
    return;
  }

  const togglePickerBtn = e.target.closest("[data-etoggle-picker]");
  if (togglePickerBtn) {
    const idx = Number(togglePickerBtn.dataset.etogglePicker);
    editState.openPickerIdx = editState.openPickerIdx === idx ? null : idx;
    renderEditItems();
    return;
  }

  const pickBtn = e.target.closest("[data-epick-idx]");
  if (pickBtn) {
    const idx = Number(pickBtn.dataset.epickIdx);
    const it = editState.items[idx];
    if (!it) return;
    const name = pickBtn.dataset.epickName;
    const price = Number(pickBtn.dataset.epickPrice);
    const delta = Number(pickBtn.dataset.epickDelta || 1);
    if (!Array.isArray(it.addons)) it.addons = [];
    const existsIdx = it.addons.findIndex((a) => a.name === name);
    if (existsIdx >= 0) {
      const nextQty = normAddonQty(it.addons[existsIdx].qty) + delta;
      if (nextQty <= 0) {
        it.addons.splice(existsIdx, 1);
      } else {
        it.addons[existsIdx].qty = Math.min(MAX_ADDON_QTY, nextQty);
      }
    } else if (delta > 0) {
      it.addons.push({ name, price, qty: 1 });
    }
    renderEditItems();
    updateEditSummary(false);
    return;
  }

  const rmAddonBtn = e.target.closest("[data-erm-addon-idx]");
  if (rmAddonBtn) {
    const idx = Number(rmAddonBtn.dataset.ermAddonIdx);
    const it = editState.items[idx];
    if (!it) return;
    it.addons = (it.addons || []).filter((a) => a.name !== rmAddonBtn.dataset.ermAddonName);
    renderEditItems();
    updateEditSummary(false);
    return;
  }

  if (e.target.closest("#editAddItemBtn")) {
    const sel = $("#editAddItemSelect");
    if (!sel || !sel.value) return;
    try {
      const picked = JSON.parse(sel.value);
      const newItem = {
        name: String(picked.name || ""),
        qty: 1,
        cat: String(picked.cat || detectMenuCat(picked.name)),
        variant: String(picked.variant || ""),
        basePrice: Number(picked.price || 0),
        deposit: Number(picked.deposit || 0),
        addons: [],
        sauces: []
      };
      syncEditItemSauces(newItem);
      editState.items.push(newItem);
      renderEditItems();
      updateEditSummary(true);
    } catch {
      // ignoruj neplatnú hodnotu
    }
  }
});

$("#adminEditModal").addEventListener("change", (e) => {
  if (!editState) return;
  const sauceSel = e.target.closest("[data-esauce-idx]");
  if (sauceSel) {
    const idx = Number(sauceSel.dataset.esauceIdx);
    const slot = Number(sauceSel.dataset.esauceSlot);
    const it = editState.items[idx];
    if (it) {
      syncEditItemSauces(it);
      it.sauces[slot] = sauceSel.value;
    }
    return;
  }
  if (e.target.id === "editDeliveryType") {
    syncEditAddressVisibility();
    updateEditSummary(true);
  } else if (e.target.id === "editCity") {
    updateEditSummary(true);
  } else if (e.target.id === "editDeliveryFee") {
    updateEditSummary(false);
  }
});

$("#editOrderForm").addEventListener("submit", saveEditedOrder);

$("#historyList").addEventListener("click", (e) => {
  const editBtn = e.target.closest("[data-edit-id]");
  if (editBtn) {
    openEditModal(editBtn.dataset.editId);
    return;
  }
  const revBtn = e.target.closest("[data-revisions-id]");
  if (revBtn) {
    openRevisionsModal(revBtn.dataset.revisionsId);
    return;
  }
  const delBtn = e.target.closest("[data-delete-id]");
  if (delBtn) deleteOrder(delBtn.dataset.deleteId, delBtn);
});

$("#historyFilters").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-filter]");
  if (!pill) return;
  historyFilter = pill.dataset.filter;
  $("#historyFilters").querySelectorAll(".filter-pill").forEach((el) => {
    el.setAttribute("aria-pressed", String(el === pill));
  });
  renderOrders();
});

$("#historyDateFilters").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-date-filter]");
  if (!pill) return;
  historyDateFilter = pill.dataset.dateFilter;
  $("#historyDateFilters").querySelectorAll(".filter-pill").forEach((el) => {
    el.setAttribute("aria-pressed", String(el === pill));
  });
  renderOrders();
});

$("#historyPaymentFilters").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-payment-filter]");
  if (!pill) return;
  historyPaymentFilter = pill.dataset.paymentFilter;
  $("#historyPaymentFilters").querySelectorAll(".filter-pill").forEach((el) => {
    el.setAttribute("aria-pressed", String(el === pill));
  });
  renderOrders();
});

$("#historyDeliveryFilters").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-delivery-filter]");
  if (!pill) return;
  historyDeliveryFilter = pill.dataset.deliveryFilter;
  $("#historyDeliveryFilters").querySelectorAll(".filter-pill").forEach((el) => {
    el.setAttribute("aria-pressed", String(el === pill));
  });
  renderOrders();
});

$("#historyResetFilters").addEventListener("click", () => {
  historyFilter = "all";
  historyDateFilter = "today";
  historyPaymentFilter = "all";
  historyDeliveryFilter = "all";
  [
    ["#historyFilters", "[data-filter]", "all"],
    ["#historyDateFilters", "[data-date-filter]", "today"],
    ["#historyPaymentFilters", "[data-payment-filter]", "all"],
    ["#historyDeliveryFilters", "[data-delivery-filter]", "all"]
  ].forEach(([groupSel, attrSel, defVal]) => {
    const group = $(groupSel);
    if (!group) return;
    group.querySelectorAll(attrSel).forEach((el) => {
      const val = el.dataset.filter ?? el.dataset.dateFilter ?? el.dataset.paymentFilter ?? el.dataset.deliveryFilter;
      el.setAttribute("aria-pressed", String(val === defVal));
    });
  });
  renderOrders();
});

$("#adminRevisionsModal").addEventListener("click", (e) => {
  if (e.target.closest("[data-rev-close]")) closeRevisionsModal();
});

$("#adminConfirmModal").addEventListener("click", (e) => {
  if (e.target.closest("[data-confirm-close]")) closeConfirmModal();
});

$("#openScheduleBtn").addEventListener("click", openScheduleModal);

$("#adminScheduleModal").addEventListener("click", (e) => {
  if (e.target.closest("[data-sched-close]")) {
    closeScheduleModal();
    return;
  }
  const delBtn = e.target.closest("[data-sp-del]");
  if (delBtn && scheduleDraft) {
    const idx = Number(delBtn.dataset.spDel);
    const synced = readScheduleSpecialFromDOM().map((r) => ({
      from: r.from,
      to: r.to || r.from,
      open: r.mode === "custom" ? (r.open || "11:00") : null,
      close: r.mode === "custom" ? (r.close || "20:00") : null,
      note: r.note
    }));
    synced.splice(idx, 1);
    scheduleDraft.specialHours = synced;
    renderScheduleSpecialList();
    return;
  }
  if (e.target.closest("#schedAddSpecialBtn") && scheduleDraft) {
    const synced = readScheduleSpecialFromDOM().map((r) => ({
      from: r.from,
      to: r.to || r.from,
      open: r.mode === "custom" ? (r.open || "11:00") : null,
      close: r.mode === "custom" ? (r.close || "20:00") : null,
      note: r.note
    }));
    if (synced.length >= 40) {
      showScheduleError("Môžete pridať maximálne 40 výnimiek.");
      return;
    }
    const todayYMD = bratislavaTodayYMD();
    synced.push({ from: todayYMD, to: todayYMD, open: null, close: null, note: "Zatvorené" });
    scheduleDraft.specialHours = synced;
    renderScheduleSpecialList();
  }
});

$("#adminScheduleModal").addEventListener("change", (e) => {
  if (!scheduleDraft) return;
  const spMode = e.target.closest("[data-sp-mode]");
  if (spMode) {
    const row = spMode.closest("[data-sp-idx]");
    const timesBox = row?.querySelector(".sched-sp-row__times");
    if (timesBox) timesBox.hidden = spMode.value !== "custom";
    return;
  }
  const dayCheck = e.target.closest("[data-day-open]");
  if (dayCheck) {
    const dayIdx = Number(dayCheck.dataset.dayOpen);
    const row = dayCheck.closest("[data-day-idx]");
    const isOpen = dayCheck.checked;
    if (row) {
      row.classList.toggle("is-closed", !isOpen);
      const lbl = row.querySelector(".sched-day__toggle span");
      if (lbl) lbl.textContent = isOpen ? "Otvorené" : "Zatvorené";
      row.querySelectorAll('input[type="time"]').forEach((inp) => {
        inp.disabled = !isOpen;
      });
    }
    if (scheduleDraft.hours[dayIdx]) {
      scheduleDraft.hours[dayIdx].open = isOpen
        ? row?.querySelector('[data-day-time="open"]')?.value || "11:00"
        : null;
      scheduleDraft.hours[dayIdx].close = isOpen
        ? row?.querySelector('[data-day-time="close"]')?.value || "20:45"
        : null;
      scheduleDraft.hours[dayIdx].orderClose = isOpen
        ? row?.querySelector('[data-day-time="orderClose"]')?.value || scheduleDraft.hours[dayIdx].close
        : null;
    }
  }
});

$("#scheduleForm").addEventListener("submit", saveSchedule);
$("#schedResetBtn").addEventListener("click", resetScheduleToDefaults);

$("#confirmOkBtn").addEventListener("click", async () => {
  const act = pendingConfirmAction;
  closeConfirmModal();
  if (typeof act === "function") await act();
});

$("#adminConfirmModal").addEventListener("close", () => {
  pendingConfirmAction = null;
});

$("#adminEditModal").addEventListener("close", () => {
  editState = null;
});

$("#adminScheduleModal").addEventListener("close", () => {
  scheduleDraft = null;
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

function fmtPeopleWord(n) {
  if (n === 1) return "človek";
  if (n >= 2 && n <= 4) return "ľudia";
  return "ľudí";
}

function renderLiveVisitors() {
  const badge = $("#onlineVisitorsBadge");
  const txt = $("#onlineVisitorsText");
  if (!badge || !txt) return;

  const now = Date.now();
  let count = 0;
  for (const item of liveVisitorDocs) {
    const ts = item.lastActive?.toMillis ? item.lastActive.toMillis() : now;
    if (now - ts <= LIVE_VISITOR_TTL_MS) count += 1;
  }

  txt.textContent = `Na webe: ${count} ${fmtPeopleWord(count)}`;
  badge.classList.toggle("has-visitors", count > 0);
}

function cleanupLiveVisitors() {
  if (unsubLiveVisitors) {
    unsubLiveVisitors();
    unsubLiveVisitors = null;
  }
  if (liveVisitorsTick) {
    clearInterval(liveVisitorsTick);
    liveVisitorsTick = null;
  }
  liveVisitorDocs = [];
  renderLiveVisitors();
}

function subscribeLiveVisitors() {
  if (!db) return;
  if (unsubLiveVisitors) {
    unsubLiveVisitors();
    unsubLiveVisitors = null;
  }
  if (liveVisitorsTick) {
    clearInterval(liveVisitorsTick);
    liveVisitorsTick = null;
  }
  unsubLiveVisitors = onSnapshot(
    collection(db, "stats_live"),
    (snap) => {
      liveVisitorDocs = snap.docs.map((d) => d.data());
      renderLiveVisitors();
    },
    (err) => {
      console.warn("Načítanie aktuálnych návštevníkov zlyhalo:", err);
    }
  );
  liveVisitorsTick = setInterval(renderLiveVisitors, 10000);
}

if (configured && auth) {
  onAuthStateChanged(auth, async (user) => {
    const errEl = $("#loginError");
    if (!user || user.isAnonymous) {
      resolvingIds.clear();
      lastBeepAt = 0;
      userRole = null;
      if (unsubOrders) {
        unsubOrders();
        unsubOrders = null;
      }
      if (unsubSettings) {
        unsubSettings();
        unsubSettings = null;
      }
      cleanupLiveVisitors();
      applyRoleUI();
      updateSoundBtn();
      showView(false);
      return;
    }

    let role = null;
    try {
      role = await resolveServerRole(db);
    } catch (err) {
      console.error("Overenie oprávnenia zlyhalo:", err);
      errEl.textContent = "Nepodarilo sa overiť oprávnenie. Skontrolujte pripojenie a Firestore pravidlá.";
      errEl.hidden = false;
      showView(false);
      return;
    }

    if (!role) {
      resolvingIds.clear();
      lastBeepAt = 0;
      userRole = null;
      cleanupLiveVisitors();
      applyRoleUI();
      updateSoundBtn();
      errEl.textContent = "Tento účet nemá oprávnenie do správy objednávok.";
      errEl.hidden = false;
      await signOut(auth);
      showView(false);
      return;
    }

    userRole = role;
    errEl.hidden = true;
    applyRoleUI();
    showView(true);
    updateNotifBtn();
    updateSoundBtn();
    updateOrderingToggleUI();
    subscribeOrderingSettings();
    subscribeOrders();
    subscribeLiveVisitors();
    if (userRole === "admin" && pricesLoaded) {
      ensurePriceCatalogSynced(db);
    }
    tryAutoReconnectPrinter().catch(() => {});
  });
}

if (configured && db) {
  subscribePriceOverrides(db, () => {
    pricesLoaded = true;
    if (userRole === "admin") ensurePriceCatalogSynced(db);
    if (!$("#adminView").hidden) renderOrders();
  });
  subscribeScheduleOverrides(db, (data) => {
    remoteScheduleData = data;
    updateOrderingToggleUI();
    updateScheduleCardSummary();
  });
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  if ($("#adminView").hidden) return;
  updateTabletClock();
  updateSoundBtn();
  updateOrderingToggleUI();
  updateNotifBtn();
  if (!auth?.currentUser || auth.currentUser.isAnonymous) return;
  const elapsed = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  syncOrdersOnce();
  if (!unsubOrders || elapsed > 10000) subscribeOrders();
  if (!unsubSettings || elapsed > 10000) {
    if (unsubSettings) {
      unsubSettings();
      unsubSettings = null;
    }
    subscribeOrderingSettings();
  }
  if (!unsubLiveVisitors || elapsed > 10000) subscribeLiveVisitors();
  if (!isPrinterConnected()) {
    tryAutoReconnectPrinter().catch(() => {});
  }
});

window.addEventListener("online", () => {
  if ($("#adminView").hidden) return;
  if (auth?.currentUser && !auth.currentUser.isAnonymous) {
    subscribeOrders();
    if (!unsubSettings) subscribeOrderingSettings();
    if (!unsubLiveVisitors) subscribeLiveVisitors();
  }
});

// Každú sekundu aktualizuj živý odpočet (bez prepisovania celého DOM) a skontroluj expiráciu
setInterval(() => {
  if ($("#adminView").hidden) return;
  tickTimers();
}, 1000);
