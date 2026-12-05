/* =====================================================================
   Admin Dashboard – živý príjem objednávok (Firebase Auth + Firestore)
   ===================================================================== */

import { getFirebaseServices, ADMIN_EMAIL, STAFF_EMAILS } from "./firebase-config.js";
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
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const $ = (s, r = document) => r.querySelector(s);
const eur = (n) => Number(n).toFixed(2).replace(".", ",") + " €";
const esc = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const { configured, auth, db } = getFirebaseServices();

const ALARM_INTERVAL_MS = 4000;
const DEFAULT_PAUSED_MESSAGE =
  "Online objednávky sú momentálne pozastavené. Objednajte prosím telefonicky na 0951 473 213.";

let allOrders = [];
let unsubOrders = null;
let unsubSettings = null;
let reconnectTimer = null;
let orderingMode = "auto";
let orderingBusy = false;
let userRole = null; // "admin" | "staff" | null
let lastBeepAt = 0;
const resolvingIds = new Set();
let initialLoaded = false;
let knownPendingIds = new Set();
let expiringIds = new Set();
let soundEnabled = true;
let audioCtx = null;
let chimeAudio = null;
let chimeUrl = null;
let audioUnlocked = false;
let historyFilter = "all";
let historyDateFilter = "all";
let pendingConfirmAction = null;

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

/* ---------- Zvukový signál (Web Audio API + HTML5 WAV fallback pre iOS) ---------- */
function buildChimeWavUrl() {
  if (chimeUrl) return chimeUrl;
  const sampleRate = 22050;
  const tones = [880, 1174.66, 880, 1318.51];
  const stepSec = 0.16;
  const noteSec = 0.14;
  const totalSamples = Math.ceil(sampleRate * (tones.length * stepSec + 0.05));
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
    const idx = Math.floor(t / stepSec);
    let sample = 0;
    if (idx < tones.length) {
      const localT = t - idx * stepSec;
      if (localT < noteSec) {
        const env = localT < 0.015 ? localT / 0.015 : Math.max(0, 1 - (localT - 0.015) / (noteSec - 0.015));
        const freq = tones[idx];
        const s = Math.sin(2 * Math.PI * freq * localT) + 0.35 * Math.sin(4 * Math.PI * freq * localT);
        sample = s * env * 0.45;
      }
    }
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
        const tones = [880, 1174.66, 880, 1318.51];
        tones.forEach((freq, idx) => {
          const t = startAt + idx * 0.16;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "triangle";
          osc.frequency.setValueAtTime(freq, t);
          gain.gain.setValueAtTime(0.001, t);
          gain.gain.exponentialRampToValueAtTime(0.32, t + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(t);
          osc.stop(t + 0.15);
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
    btn.textContent = "Notifikácie nedostupné";
    btn.disabled = true;
    const tip = $("#iosTip");
    if (tip && /iPhone|iPad|iPod/i.test(navigator.userAgent)) tip.hidden = false;
    return;
  }
  btn.disabled = false;
  if (Notification.permission === "granted") {
    btn.textContent = "Notifikácie zapnuté";
    btn.classList.add("btn--ok");
  } else if (Notification.permission === "denied") {
    btn.textContent = "Notifikácie blokované";
    btn.classList.remove("btn--ok");
  } else {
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

function addonNames(it) {
  if (!Array.isArray(it?.addons) || !it.addons.length) return [];
  return it.addons
    .map((a) => (typeof a === "string" ? a : a?.name || ""))
    .map((s) => String(s).trim())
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
  if (!db) return;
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
  } catch (err) {
    console.error("Chyba aktualizácie objednávky:", err);
    resolvingIds.delete(id);
    updateSoundBtn();
    if (triggerBtn) triggerBtn.disabled = false;
    alert("Nepodarilo sa uložiť zmenu stavu. Skontrolujte pripojenie a Firestore pravidlá.");
  }
}

async function completeOrder(id, triggerBtn) {
  if (!db) return;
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
  }
}

function closeConfirmModal() {
  const modal = $("#adminConfirmModal");
  if (!modal) return;
  modal.hidden = true;
  pendingConfirmAction = null;
  document.body.style.overflow = "";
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
  modal.hidden = false;
  document.body.style.overflow = "hidden";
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
        await deleteDoc(doc(db, "orders", id));
      } catch (err) {
        console.error("Chyba odstránenia objednávky:", err);
        if (triggerBtn) {
          triggerBtn.disabled = false;
          triggerBtn.textContent = origText || "Odstrániť z histórie";
        }
        alert("Nepodarilo sa odstrániť objednávku. Skontrolujte Firestore pravidlá.");
      }
    }
  });
}

function checkExpirations() {
  if (!db) return;
  const now = Date.now();
  allOrders.forEach((o) => {
    if (o.status === "pending" && o.expiresAt && now >= o.expiresAt && !expiringIds.has(o.id)) {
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

  return `
    <div class="aorder__details">
      <div class="aorder__detail-row"><span class="aorder__detail-lbl">Telefón</span><a href="tel:${esc(telHref)}">${esc(o.phone || "")}</a></div>
      ${emailHtml}
      <div class="aorder__detail-row"><span class="aorder__detail-lbl">Adresa</span><span>${esc(addrText)}</span></div>
      ${noteHtml}
    </div>
    <ul class="aorder__items">${itemsHtml}</ul>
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
    .filter((o) => userRole === "staff" || matchesDateFilter(o, historyDateFilter));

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
          return `
            <article class="aorder aorder--accepted" data-accepted-id="${esc(o.id)}">
              <div class="aorder__top">
                <div>
                  <div class="aorder__customer">${esc(o.name || "Zákazník")}</div>
                  <div class="aorder__meta">${esc(fmtDateTime(o))}</div>
                  <div class="aorder__pay">${paymentBadgeHTML(o.payment)}</div>
                </div>
                <div class="aorder__eta-badge${etaRem.late ? " is-late" : ""}">
                  <span class="aorder__eta-time">${esc(etaClock)}</span>
                  ${etaRem.text ? `<span class="aorder__eta-rem">${esc(etaRem.text)}</span>` : ""}
                </div>
              </div>

              ${orderBodyHTML(o)}

              <div class="aorder__btns">
                <button type="button" class="abtn abtn--accept" data-complete-id="${esc(o.id)}">Dokončiť</button>
                <button type="button" class="abtn abtn--reject" data-cancel-id="${esc(o.id)}">Zrušiť</button>
              </div>
            </article>`;
        })
        .join("");
    }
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
      const timeInfo = `${fmtDateTime(o)}${
        completedAtMs
          ? ` · dokončené ${fmtClock(completedAtMs)}`
          : cancelledAtMs
            ? ` · zrušené ${fmtClock(cancelledAtMs)}`
            : ""
      }`;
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

      const metaParts = [
        `<span class="horder__meta-item"><span class="horder__meta-lbl">Telefón:</span> ${esc(o.phone || "")}</span>`,
        `<span class="horder__meta-item"><span class="horder__meta-lbl">Adresa:</span> ${esc(addrText)}</span>`
      ];
      if (o.email) {
        metaParts.push(`<span class="horder__meta-item"><span class="horder__meta-lbl">E-mail:</span> ${esc(o.email)}</span>`);
      }
      if (o.estimatedMinutes) {
        metaParts.push(`<span class="horder__meta-item"><span class="horder__meta-lbl">Čas doručenia:</span> ${o.estimatedMinutes} min</span>`);
      }

      const delivSub =
        typeof o.deliveryFee === "number" && o.deliveryFee > 0
          ? `<span class="horder__price-sub">vrátane donášky ${eur(o.deliveryFee)}</span>`
          : "";

      const deleteBtnHtml =
        userRole === "admin"
          ? `<div class="horder__foot"><button type="button" class="horder__del" data-delete-id="${esc(o.id)}">Odstrániť z histórie</button></div>`
          : "";

      return `
        <article class="horder horder--${esc(st)}">
          <div class="horder__head">
            <div class="horder__head-main">
              <strong class="horder__name">${esc(o.name || "Zákazník")}</strong>
              <span class="hbadge hbadge--${esc(st)}">${esc(statusLabels[st] || st)}</span>
              ${paymentBadgeHTML(o.payment, true)}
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
    return query(
      collection(db, "orders"),
      where("expiresAt", ">=", bratislavaStartOfTodayMs()),
      orderBy("expiresAt", "desc"),
      limit(150)
    );
  }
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
  if (unsubSettings) {
    unsubSettings();
    unsubSettings = null;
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
      if (unsubSettings) {
        unsubSettings();
        unsubSettings = null;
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

function tickTimers() {
  const now = Date.now();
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
  updateOrderingToggleUI();
  checkAlarmTick(false);
}

/* ---------- Auth & UI udalosti ---------- */
function showView(isAdmin) {
  $("#loginView").hidden = isAdmin;
  $("#adminView").hidden = !isAdmin;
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
  initialLoaded = false;
  knownPendingIds.clear();
  userRole = null;
  applyRoleUI();
  updateSoundBtn();
  if (auth) await signOut(auth);
});

function resolveRole(email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return null;
  if (e === ADMIN_EMAIL.toLowerCase()) return "admin";
  if (Array.isArray(STAFF_EMAILS) && STAFF_EMAILS.some((s) => String(s).trim().toLowerCase() === e)) {
    return "staff";
  }
  return null;
}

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
  const roleBadge = $("#roleBadge");
  const histTitle = $("#historyTitle");
  const dateFilters = $("#historyDateFilters");
  if (ctrl) ctrl.hidden = userRole !== "admin";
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
  if (!base) return { day: "", open: null, close: null };
  const list = typeof SPECIAL_HOURS !== "undefined" && Array.isArray(SPECIAL_HOURS) ? SPECIAL_HOURS : [];
  for (const s of list) {
    if (!s) continue;
    const match = s.date ? s.date === ymd : (s.from || s.to) && (!s.from || ymd >= s.from) && (!s.to || ymd <= s.to);
    if (match) return { day: base.day, open: s.open || null, close: s.close || null };
  }
  const a = typeof ANNOUNCEMENT !== "undefined" ? ANNOUNCEMENT : null;
  if (a && a.enabled && a.type === "closed") {
    const noticeMatch = !a.from && !a.to
      ? ymd === todayYMD
      : (!a.from || ymd >= a.from) && (!a.to || ymd <= a.to);
    if (noticeMatch) return { day: base.day, open: null, close: null };
  }
  return { day: base.day, open: base.open, close: base.close };
}

function getScheduleOrderState(nowDate = new Date()) {
  if (typeof HOURS === "undefined") {
    return { open: true, reason: "open", cutoffTime: "", cutoffMinutes: 30, nextLabel: "" };
  }
  const { day, min } = bratislavaNow(nowDate);
  const todayYMD = bratislavaTodayYMD(nowDate);
  const effToday = effectiveHoursForDate(todayYMD, day, todayYMD);
  const cutoff = typeof ORDER_CUTOFF_MIN === "number" ? ORDER_CUTOFF_MIN : 30;

  if (effToday.open && effToday.close) {
    const openMin = toMin(effToday.open);
    const closeMin = toMin(effToday.close);
    const cutoffMin = Math.max(openMin, closeMin - cutoff);
    const cutoffTime = fromMin(cutoffMin);

    if (min >= openMin && min < cutoffMin) {
      return { open: true, reason: "open", cutoffTime, cutoffMinutes: cutoff, nextLabel: "" };
    }
    if (min >= cutoffMin && min < closeMin) {
      return { open: false, reason: "cutoff", cutoffTime, cutoffMinutes: cutoff, nextLabel: "" };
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

$("#acceptedList").addEventListener("click", (e) => {
  const doneBtn = e.target.closest("[data-complete-id]");
  if (doneBtn) {
    completeOrder(doneBtn.dataset.completeId, doneBtn);
    return;
  }
  const cancelBtn = e.target.closest("[data-cancel-id]");
  if (cancelBtn) {
    cancelOrder(cancelBtn.dataset.cancelId, cancelBtn);
  }
});

$("#historyList").addEventListener("click", (e) => {
  const delBtn = e.target.closest("[data-delete-id]");
  if (delBtn) deleteOrder(delBtn.dataset.deleteId, delBtn);
});

$("#historyFilters").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-filter]");
  if (!pill) return;
  historyFilter = pill.dataset.filter;
  $("#historyFilters").querySelectorAll(".filter-pill").forEach((el) => {
    el.setAttribute("aria-selected", String(el === pill));
  });
  renderOrders();
});

$("#historyDateFilters").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-date-filter]");
  if (!pill) return;
  historyDateFilter = pill.dataset.dateFilter;
  $("#historyDateFilters").querySelectorAll(".filter-pill").forEach((el) => {
    el.setAttribute("aria-selected", String(el === pill));
  });
  renderOrders();
});

$("#adminConfirmModal").addEventListener("click", (e) => {
  if (e.target.closest("[data-confirm-close]")) closeConfirmModal();
});

$("#confirmOkBtn").addEventListener("click", async () => {
  const act = pendingConfirmAction;
  closeConfirmModal();
  if (typeof act === "function") await act();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#adminConfirmModal").hidden) closeConfirmModal();
});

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
      applyRoleUI();
      updateSoundBtn();
      showView(false);
      return;
    }

    const role = resolveRole(user.email);
    if (!role) {
      resolvingIds.clear();
      lastBeepAt = 0;
      userRole = null;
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
  });
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden || $("#adminView").hidden) return;
  updateSoundBtn();
  updateOrderingToggleUI();
  if (!auth?.currentUser || auth.currentUser.isAnonymous) return;
  syncOrdersOnce();
  if (!unsubOrders) subscribeOrders();
});

window.addEventListener("online", () => {
  if ($("#adminView").hidden) return;
  if (auth?.currentUser && !auth.currentUser.isAnonymous) {
    subscribeOrders();
  }
});

// Každú sekundu aktualizuj živý odpočet (bez prepisovania celého DOM) a skontroluj expiráciu
setInterval(() => {
  if ($("#adminView").hidden) return;
  tickTimers();
}, 1000);
