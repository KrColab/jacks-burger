/* =====================================================================
   Štatistiky návštevnosti (/stats) – len pre vlastníka (admin)
   ===================================================================== */

import { getFirebaseServices, resolveServerRole } from "./firebase-config.js?v=48";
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
  documentId,
  getDocs,
  onSnapshot,
  deleteDoc,
  Timestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) =>
  String(s).replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const LIVE_TTL_MS = 75000;
const STALE_DELETE_MS = 5 * 60 * 1000;
const MAX_LOGIN_FAILS = 5;
const LOGIN_COOLDOWN_MS = 60000;

const { configured, auth, db } = getFirebaseServices();

let activePeriod = "today";
let activeSessionFilter = "all";
let sessionsLimit = 30;
let isAdmin = false;
let unsubLive = null;
let unsubToday = null;
let unsubTodaySessions = null;
let unsubTodayOrders = null;
let liveTickTimer = null;
let cachedLiveDocs = [];
let cachedDailyDocs = [];
let cachedSessions = [];
let cachedOrders = [];
let failedAttempts = 0;
let lockUntil = 0;
let isPausedByVisibility = false;
let periodLoadSeq = 0;

function bratislavaTodayYMD(nowDate = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Bratislava"
  }).format(nowDate);
}

function addDaysYMD(ymd, delta) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function fmtShortDate(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${d}. ${m}. ${y}`;
}

function bratislavaStartOfDayMs(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  for (let offsetH = 1; offsetH <= 2; offsetH += 1) {
    const utcMs = Date.UTC(y, m - 1, d, 0, 0, 0) - offsetH * 3600000;
    const probe = new Date(utcMs);
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Bratislava",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).formatToParts(probe);
    const hh = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
    const mm = Number(parts.find((p) => p.type === "minute")?.value || 0);
    if (bratislavaTodayYMD(probe) === ymd && hh === 0 && mm === 0) return utcMs;
  }
  return Date.UTC(y, m - 1, d) - 3600000;
}

function extractOrderItemNames(items) {
  if (!Array.isArray(items)) return [];
  return items
    .flatMap((it) =>
      Array.from({ length: Math.min(5, Math.max(1, Number(it?.qty || 1))) }, () =>
        String(it?.name || "").trim().slice(0, 80)
      )
    )
    .filter(Boolean)
    .slice(0, 20);
}

function mapOrderDoc(docSnap) {
  const d = docSnap.data() || {};
  const ts = d.createdAt?.toMillis ? d.createdAt.toMillis() : d.expiresAt ? Number(d.expiresAt) - 300000 : 0;
  const date = ts > 0 ? bratislavaTodayYMD(new Date(ts)) : "";
  return {
    id: docSnap.id,
    date,
    ts,
    createdAt: d.createdAt || null,
    customerUid: String(d.customerUid || ""),
    items: extractOrderItemNames(d.items)
  };
}

function pctNum(part, total) {
  if (!total || total <= 0) return 0;
  return Math.max(0, Math.min(100, (part / total) * 100));
}

function peopleWord(n) {
  if (n === 1) return "človek";
  if (n >= 2 && n <= 4) return "ľudia";
  return "ľudí";
}

function showViewMode(mode) {
  $("#loginView").hidden = mode !== "login";
  $("#forbiddenView").hidden = mode !== "forbidden";
  $("#statsView").hidden = mode !== "stats";
}

function setConnState(state, text) {
  const el = $("#statsConnState");
  const txt = $("#statsConnText");
  if (!el || !txt) return;
  const isLive = state === true || state === "live";
  const isErr = state === false || state === "err";
  el.classList.toggle("is-live", isLive);
  el.classList.toggle("is-err", isErr);
  txt.textContent = text;
}

function showStatsError(msg) {
  const el = $("#statsError");
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.hidden = false;
}

function getPeriodBounds(period) {
  const today = bratislavaTodayYMD();
  if (period === "yesterday") {
    const y = addDaysYMD(today, -1);
    return { start: y, end: y, label: `Včera (${fmtShortDate(y)})`, includesToday: false };
  }
  if (period === "7d") {
    const start = addDaysYMD(today, -6);
    return { start, end: today, label: `${fmtShortDate(start)} – ${fmtShortDate(today)}`, includesToday: true };
  }
  if (period === "month") {
    const start = `${today.slice(0, 8)}01`;
    return { start, end: today, label: `${fmtShortDate(start)} – ${fmtShortDate(today)}`, includesToday: true };
  }
  return { start: today, end: today, label: `Dnes (${fmtShortDate(today)})`, includesToday: true };
}

function aggregateDaily(docs) {
  const sum = {
    pageviews: 0,
    sessions: 0,
    src_google: 0,
    src_facebook: 0,
    src_instagram: 0,
    src_direct: 0,
    dev_mobile: 0,
    dev_desktop: 0,
    ev_tab_burger: 0,
    ev_tab_pizza: 0,
    ev_add_cart: 0,
    ev_call_click: 0,
    ev_order_submit: 0,
    hours: new Array(24).fill(0)
  };

  for (const d of docs) {
    if (!d) continue;
    sum.pageviews += Number(d.pageviews || 0);
    sum.sessions += Number(d.sessions || 0);
    sum.src_google += Number(d.src_google || 0);
    sum.src_facebook += Number(d.src_facebook || 0);
    sum.src_instagram += Number(d.src_instagram || 0);
    sum.src_direct += Number(d.src_direct || 0);
    sum.dev_mobile += Number(d.dev_mobile || 0);
    sum.dev_desktop += Number(d.dev_desktop || 0);
    sum.ev_tab_burger += Number(d.ev_tab_burger || 0);
    sum.ev_tab_pizza += Number(d.ev_tab_pizza || 0);
    sum.ev_add_cart += Number(d.ev_add_cart || 0);
    sum.ev_call_click += Number(d.ev_call_click || 0);
    sum.ev_order_submit += Number(d.ev_order_submit || 0);

    for (let h = 0; h < 24; h += 1) {
      const key = `h_${String(h).padStart(2, "0")}`;
      sum.hours[h] += Number(d[key] || 0);
    }
  }
  return sum;
}

function renderLive() {
  const now = Date.now();
  let activeTotal = 0;
  let mobile = 0;
  let desktop = 0;

  for (const item of cachedLiveDocs) {
    const ts = item.lastActive?.toMillis ? item.lastActive.toMillis() : now;
    const age = now - ts;
    if (age <= LIVE_TTL_MS) {
      activeTotal += 1;
      if (item.device === "mobile") mobile += 1;
      else desktop += 1;
    } else if (age > STALE_DELETE_MS && item.id) {
      // Čistenie starých relácií (napr. ak klient zatvoril prehliadač bez dokončenia pagehide)
      deleteDoc(doc(db, "stats_live", item.id)).catch(() => {});
    }
  }

  $("#liveCount").textContent = String(activeTotal);
  $("#liveUnit").textContent = peopleWord(activeTotal);
  $("#liveDevices").textContent = `Mobil: ${mobile} · Počítač: ${desktop}`;
  $("#statsUpdatedAt").textContent = `Aktualizované ${new Intl.DateTimeFormat("sk-SK", {
    timeZone: "Europe/Bratislava",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(new Date())}`;
}

function renderDashboard() {
  const bounds = getPeriodBounds(activePeriod);
  $("#statsRangeLabel").textContent = bounds.label;

  const ordersByDate = new Map();
  for (const ord of cachedOrders) {
    if (!ord.date || ord.date < bounds.start || ord.date > bounds.end) continue;
    ordersByDate.set(ord.date, (ordersByDate.get(ord.date) || 0) + 1);
  }

  const dailyByDate = new Map();
  for (const d of cachedDailyDocs) {
    if (!d || d.date < bounds.start || d.date > bounds.end) continue;
    dailyByDate.set(d.date, { ...d });
  }
  for (const [ymd, ordCount] of ordersByDate.entries()) {
    const prev = dailyByDate.get(ymd) || { date: ymd };
    prev.ev_order_submit = Math.max(Number(prev.ev_order_submit || 0), ordCount);
    dailyByDate.set(ymd, prev);
  }

  const docsInBounds = Array.from(dailyByDate.values()).sort((a, b) => (a.date < b.date ? 1 : -1));
  const agg = aggregateDaily(docsInBounds);

  // KPI
  $("#kpiSessions").textContent = String(agg.sessions);
  $("#kpiPageviews").textContent = String(agg.pageviews);
  const pvPerSess = agg.sessions > 0 ? (agg.pageviews / agg.sessions).toFixed(1).replace(".", ",") : "0,0";
  $("#kpiPageviewsSub").textContent = `${pvPerSess} zobrazenia / návšteva`;

  $("#kpiOrders").textContent = String(agg.ev_order_submit);

  $("#kpiCalls").textContent = String(agg.ev_call_click);

  // Hodinová špička (00–23)
  const maxH = Math.max(0, ...agg.hours);
  const peakHours = [];
  if (maxH > 0) {
    agg.hours.forEach((val, h) => {
      if (val === maxH) peakHours.push(h);
    });
  }

  $("#hourlyPeakText").textContent =
    maxH > 0
      ? `Špička návštevnosti: ${peakHours.map((h) => `${String(h).padStart(2, "0")}:00`).join(", ")} (${maxH} návštev)`
      : "Zatiaľ bez zaznamenaných návštev v zvolenom období (00:00 – 23:59)";

  $("#hourlyChart").innerHTML = agg.hours
    .map((val, h) => {
      const pct = maxH > 0 ? Math.max(val > 0 ? 8 : 0, Math.round((val / maxH) * 100)) : 0;
      const isPeak = maxH > 0 && val === maxH;
      const hh = String(h).padStart(2, "0");
      return `
        <div class="stats-hour${val === 0 ? " is-zero" : ""}${isPeak ? " is-peak" : ""}" title="${hh}:00 – ${hh}:59: ${val}">
          <span class="stats-hour__val">${val > 0 ? val : ""}</span>
          <div class="stats-hour__track"><div class="stats-hour__bar" style="height:${pct}%"></div></div>
          <span class="stats-hour__lbl">${hh}</span>
        </div>`;
    })
    .join("");

  // Zdroje návštevnosti
  const srcTotal = agg.src_google + agg.src_facebook + agg.src_instagram + agg.src_direct;
  const sources = [
    { name: "Google (vyhľadávanie)", val: agg.src_google },
    { name: "Facebook", val: agg.src_facebook },
    { name: "Instagram", val: agg.src_instagram },
    { name: "Priamo / Ostatné", val: agg.src_direct }
  ];
  $("#sourcesList").innerHTML = sources
    .map(
      (s) => `
      <div class="stats-bar-row">
        <div class="stats-bar-row__top">
          <span class="stats-bar-row__name">${esc(s.name)}</span>
          <span class="stats-bar-row__val">${s.val}</span>
        </div>
        <div class="stats-track"><div class="stats-fill" style="width:${pctNum(s.val, srcTotal)}%"></div></div>
      </div>`
    )
    .join("");

  // Zariadenia
  const devTotal = agg.dev_mobile + agg.dev_desktop;
  const mobPct = devTotal > 0 ? pctNum(agg.dev_mobile, devTotal) : 50;
  const deskPct = devTotal > 0 ? 100 - mobPct : 50;
  $("#devicesBox").innerHTML = `
    <div class="stats-devices">
      <div class="stats-split" aria-hidden="true">
        <div class="stats-split__mob" style="width:${devTotal > 0 ? mobPct : 0}%"></div>
        <div class="stats-split__desk" style="width:${devTotal > 0 ? deskPct : 0}%"></div>
      </div>
      <div class="stats-dev-cards">
        <div class="stats-dev-card">
          <div class="stats-dev-card__top"><span class="stats-dev-dot stats-dev-dot--mob"></span>Mobil</div>
          <div class="stats-dev-card__val">${agg.dev_mobile}</div>
        </div>
        <div class="stats-dev-card">
          <div class="stats-dev-card__top"><span class="stats-dev-dot stats-dev-dot--desk"></span>Počítač</div>
          <div class="stats-dev-card__val">${agg.dev_desktop}</div>
        </div>
      </div>
    </div>`;

  // Konverzný lievik
  const menuClicks = agg.ev_tab_burger + agg.ev_tab_pizza;
  const baseSessions = agg.sessions;
  const funnelSteps = [
    {
      title: "1. Návštevy webu (relácie)",
      detail: `${agg.pageviews} zobrazení stránky`,
      val: agg.sessions,
      bar: baseSessions > 0 ? 100 : 0,
      isCall: false
    },
    {
      title: "2. Kliknutie na Pizza / Burgre",
      detail: `Pizza: ${agg.ev_tab_pizza}× · Burgre: ${agg.ev_tab_burger}×`,
      val: menuClicks,
      bar: pctNum(menuClicks, baseSessions),
      isCall: false
    },
    {
      title: "3. Pridané do košíka",
      detail: "vloženie jedla alebo nápoja",
      val: agg.ev_add_cart,
      bar: pctNum(agg.ev_add_cart, baseSessions),
      isCall: false
    },
    {
      title: "4. Odoslaná online objednávka",
      detail: "dokončený checkout",
      val: agg.ev_order_submit,
      bar: pctNum(agg.ev_order_submit, baseSessions),
      isCall: false
    },
    {
      title: "Telefonické objednávky (klik na „Zavolať“)",
      detail: "kliknutie na telefónne číslo 0951 473 213",
      val: agg.ev_call_click,
      bar: pctNum(agg.ev_call_click, baseSessions),
      isCall: true
    }
  ];

  $("#funnelList").innerHTML = funnelSteps
    .map(
      (st) => `
      <div class="stats-funnel-step${st.isCall ? " stats-funnel-step--call" : ""}">
        <div class="stats-funnel-step__top">
          <div>
            <span class="stats-funnel-step__title">${esc(st.title)}</span>
            <span class="stats-funnel-step__detail">${esc(st.detail)}</span>
          </div>
          <div class="stats-funnel-step__nums">${st.val}</div>
        </div>
        <div class="stats-track"><div class="stats-fill" style="width:${st.bar}%"></div></div>
      </div>`
    )
    .join("");

  // Denný prehľad pri viacerých dňoch
  const tableCard = $("#dailyTableCard");
  if (activePeriod === "7d" || activePeriod === "month") {
    tableCard.hidden = false;
    if (!docsInBounds.length) {
      $("#dailyTableBody").innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--muted);">Zatiaľ bez záznamov za vybrané obdobie.</td></tr>`;
    } else {
      $("#dailyTableBody").innerHTML = docsInBounds
        .map(
          (d) => `
          <tr>
            <td>${esc(fmtShortDate(d.date))}</td>
            <td>${Number(d.sessions || 0)}</td>
            <td>${Number(d.pageviews || 0)}</td>
            <td>${Number(d.ev_tab_burger || 0)}</td>
            <td>${Number(d.ev_tab_pizza || 0)}</td>
            <td>${Number(d.ev_add_cart || 0)}</td>
            <td><strong>${Number(d.ev_order_submit || 0)}</strong></td>
            <td>${Number(d.ev_call_click || 0)}</td>
          </tr>`
        )
        .join("");
    }
  } else {
    tableCard.hidden = true;
  }

  renderSessions();
}

const TAB_LABELS = {
  burger: "Burgre",
  pizza: "Pizza",
  minutky: "Minútky",
  prilohy: "Prílohy",
  napoje: "Nápoje"
};

const SOURCE_LABELS = {
  google: "Google",
  facebook: "Facebook",
  instagram: "Instagram",
  direct: "Priamo"
};

function fmtVisitTime(sess, showDate) {
  const ts = sess.lastSeenAt?.toMillis ? sess.lastSeenAt.toMillis() : sess.startedAt?.toMillis ? sess.startedAt.toMillis() : 0;
  if (ts > 0) {
    return new Intl.DateTimeFormat("sk-SK", {
      timeZone: "Europe/Bratislava",
      ...(showDate ? { day: "numeric", month: "numeric" } : {}),
      hour: "2-digit",
      minute: "2-digit"
    }).format(new Date(ts));
  }
  return showDate && sess.date ? fmtShortDate(sess.date) : "—";
}

function summarizeCartItems(items) {
  const counts = new Map();
  (items || []).forEach((name) => {
    const clean = String(name || "").trim();
    if (!clean) return;
    counts.set(clean, (counts.get(clean) || 0) + 1);
  });
  return Array.from(counts.entries()).map(([name, qty]) => (qty > 1 ? `${qty}× ${name}` : name));
}

function visitStatus(sess) {
  const hasCart = Array.isArray(sess.cartItems) && sess.cartItems.length > 0;
  if (sess.ordered) return { label: "Odoslaná objednávka", cls: "sess-badge--ordered" };
  if (hasCart && sess.called) return { label: "Košík + Zavolať", cls: "sess-badge--called" };
  if (hasCart) return { label: "Nedokončený košík", cls: "sess-badge--cart" };
  if (sess.called) return { label: "Klik na zavolať", cls: "sess-badge--called" };
  return { label: "Iba prezeral menu", cls: "sess-badge--browse" };
}

function renderSessions() {
  const listEl = $("#sessionsList");
  const sumEl = $("#sessionsSummary");
  const moreBtn = $("#sessionsMoreBtn");
  if (!listEl) return;

  const bounds = getPeriodBounds(activePeriod);
  const showDate = activePeriod === "7d" || activePeriod === "month";

  const mergedSessions = cachedSessions
    .filter((s) => s.date >= bounds.start && s.date <= bounds.end)
    .map((s) => ({
      ...s,
      tabs: Array.isArray(s.tabs) ? [...s.tabs] : [],
      cartItems: Array.isArray(s.cartItems) ? [...s.cartItems] : []
    }));

  for (const ord of cachedOrders) {
    if (!ord.date || ord.date < bounds.start || ord.date > bounds.end) continue;
    const match = ord.customerUid
      ? mergedSessions.find((s) => s.date === ord.date && s.uid && s.uid === ord.customerUid)
      : null;
    if (match) {
      match.ordered = true;
      if (!match.cartItems.length && ord.items.length) {
        match.cartItems = [...ord.items];
      }
      const existingTs = match.lastSeenAt?.toMillis
        ? match.lastSeenAt.toMillis()
        : match.startedAt?.toMillis
          ? match.startedAt.toMillis()
          : 0;
      if (ord.ts > existingTs && ord.createdAt) {
        match.lastSeenAt = ord.createdAt;
      }
    } else {
      mergedSessions.push({
        id: `order_${ord.id}`,
        date: ord.date,
        source: "unknown",
        device: "unknown",
        pageviews: 0,
        tabs: [],
        cartItems: [...ord.items],
        called: false,
        ordered: true,
        startedAt: ord.createdAt,
        lastSeenAt: ord.createdAt,
        fromOrderFallback: true
      });
    }
  }

  const allInBounds = mergedSessions.sort((a, b) => {
    const ta = a.lastSeenAt?.toMillis ? a.lastSeenAt.toMillis() : a.startedAt?.toMillis ? a.startedAt.toMillis() : 0;
    const tb = b.lastSeenAt?.toMillis ? b.lastSeenAt.toMillis() : b.startedAt?.toMillis ? b.startedAt.toMillis() : 0;
    return tb - ta;
  });

  const filtered = allInBounds.filter((s) => {
    const hasCart = Array.isArray(s.cartItems) && s.cartItems.length > 0;
    if (activeSessionFilter === "cart") return hasCart;
    if (activeSessionFilter === "ordered") return Boolean(s.ordered);
    if (activeSessionFilter === "called") return Boolean(s.called);
    if (activeSessionFilter === "browse") return !s.ordered && !s.called && !hasCart;
    return true;
  });

  if (sumEl) {
    sumEl.textContent = allInBounds.length
      ? `Zobrazených ${Math.min(filtered.length, sessionsLimit)} z ${filtered.length} návštev (bez mena, IP a cookies)`
      : "Zatiaľ bez zaznamenaných jednotlivých návštev v tomto období";
  }

  if (!filtered.length) {
    listEl.innerHTML = `<p class="stats-sess__empty">Pre vybraný filter zatiaľ nie sú žiadne návštevy.</p>`;
    if (moreBtn) moreBtn.hidden = true;
    return;
  }

  const slice = filtered.slice(0, sessionsLimit);
  listEl.innerHTML = slice
    .map((s) => {
      const st = visitStatus(s);
      const timeTxt = fmtVisitTime(s, showDate);
      const metaHtml = s.fromOrderFallback
        ? `<span class="stats-sess__time">${esc(timeTxt)}</span><span class="stats-sess__sep" aria-hidden="true">·</span><span>Online objednávka</span>`
        : (() => {
            const devTxt = s.device === "mobile" ? "Mobil" : "Počítač";
            const srcTxt = SOURCE_LABELS[s.source] || "Priamo";
            const pv = Number(s.pageviews || 1);
            const pvTxt = pv === 1 ? "1 zobrazenie" : pv <= 4 ? `${pv} zobrazenia` : `${pv} zobrazení`;
            return `<span class="stats-sess__time">${esc(timeTxt)}</span>
              <span class="stats-sess__sep" aria-hidden="true">·</span>
              <span>${esc(devTxt)}</span>
              <span class="stats-sess__sep" aria-hidden="true">·</span>
              <span>${esc(srcTxt)}</span>
              <span class="stats-sess__sep" aria-hidden="true">·</span>
              <span>${esc(pvTxt)}</span>`;
          })();

      const tabsHtml = (Array.isArray(s.tabs) ? s.tabs : [])
        .map((t) => `<span class="sess-chip">${esc(TAB_LABELS[t] || t)}</span>`)
        .join("");

      const cartSummary = summarizeCartItems(s.cartItems);
      const cartLbl = s.fromOrderFallback ? "Objednané:" : "Do košíka:";
      const cartHtml = cartSummary.length
        ? `<div class="stats-sess__row"><span class="stats-sess__lbl">${cartLbl}</span>${cartSummary
            .map((item) => `<span class="sess-chip sess-chip--cart">${esc(item)}</span>`)
            .join("")}</div>`
        : "";

      return `
        <article class="stats-sess">
          <div class="stats-sess__top">
            <div class="stats-sess__meta">${metaHtml}</div>
            <span class="sess-badge ${st.cls}">${esc(st.label)}</span>
          </div>
          <div class="stats-sess__rows">
            ${tabsHtml ? `<div class="stats-sess__row"><span class="stats-sess__lbl">Prezreté:</span>${tabsHtml}</div>` : ""}
            ${cartHtml}
          </div>
        </article>`;
    })
    .join("");

  if (moreBtn) {
    moreBtn.hidden = filtered.length <= sessionsLimit;
  }
}

async function loadPeriodData() {
  if (!db || !isAdmin) return;
  if (document.hidden) {
    pauseForBackground();
    return;
  }
  const seq = ++periodLoadSeq;
  showStatsError("");
  const bounds = getPeriodBounds(activePeriod);

  if (unsubToday) {
    unsubToday();
    unsubToday = null;
  }
  if (unsubTodaySessions) {
    unsubTodaySessions();
    unsubTodaySessions = null;
  }
  if (unsubTodayOrders) {
    unsubTodayOrders();
    unsubTodayOrders = null;
  }

  try {
    const qDaily = query(
      collection(db, "stats_daily"),
      where(documentId(), ">=", bounds.start),
      where(documentId(), "<=", bounds.end)
    );
    const qSess = query(
      collection(db, "stats_sessions"),
      where("date", ">=", bounds.start),
      where("date", "<=", bounds.end)
    );
    const startMs = bratislavaStartOfDayMs(bounds.start);
    const endMs = bratislavaStartOfDayMs(addDaysYMD(bounds.end, 1));
    const qOrders = query(
      collection(db, "orders"),
      where("createdAt", ">=", Timestamp.fromMillis(startMs)),
      where("createdAt", "<", Timestamp.fromMillis(endMs))
    );
    const ordersPromise = getDocs(qOrders).catch((err) => {
      console.warn("Načítanie objednávok pre štatistiky zlyhalo:", err);
      return null;
    });
    const [dailySnap, sessSnap, ordersSnap] = await Promise.all([getDocs(qDaily), getDocs(qSess), ordersPromise]);
    if (seq !== periodLoadSeq || !isAdmin || document.hidden || isPausedByVisibility) {
      return;
    }
    cachedDailyDocs = dailySnap.docs.map((docSnap) => ({ date: docSnap.id, ...docSnap.data() }));
    cachedSessions = sessSnap.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));
    cachedOrders = ordersSnap
      ? ordersSnap.docs.map(mapOrderDoc).filter((o) => o.date >= bounds.start && o.date <= bounds.end)
      : [];
    renderDashboard();
    setConnState(true, "Pripojené · živé štatistiky");

    if (bounds.includesToday) {
      const todayYMD = bratislavaTodayYMD();
      unsubToday = onSnapshot(
        doc(db, "stats_daily", todayYMD),
        (todaySnap) => {
          const filtered = cachedDailyDocs.filter((d) => d.date !== todayYMD);
          if (todaySnap.exists()) {
            filtered.push({ date: todayYMD, ...todaySnap.data() });
          }
          cachedDailyDocs = filtered;
          renderDashboard();
        },
        (err) => {
          console.warn("Živá aktualizácia dnešných štatistík zlyhala:", err);
          if (!document.hidden && !isPausedByVisibility) {
            setConnState(false, "Spojenie prerušené · kliknite Obnoviť");
          }
        }
      );

      unsubTodaySessions = onSnapshot(
        query(collection(db, "stats_sessions"), where("date", "==", todayYMD)),
        (todaySessSnap) => {
          const filtered = cachedSessions.filter((s) => s.date !== todayYMD);
          todaySessSnap.docs.forEach((docSnap) => {
            filtered.push({ id: docSnap.id, ...docSnap.data() });
          });
          cachedSessions = filtered;
          renderSessions();
        },
        (err) => {
          console.warn("Živá aktualizácia návštev zlyhala:", err);
          if (!document.hidden && !isPausedByVisibility) {
            setConnState(false, "Spojenie prerušené · kliknite Obnoviť");
          }
        }
      );

      const todayStartMs = bratislavaStartOfDayMs(todayYMD);
      unsubTodayOrders = onSnapshot(
        query(collection(db, "orders"), where("createdAt", ">=", Timestamp.fromMillis(todayStartMs))),
        (todayOrdersSnap) => {
          const filtered = cachedOrders.filter((o) => o.date !== todayYMD);
          todayOrdersSnap.docs.forEach((docSnap) => {
            const mapped = mapOrderDoc(docSnap);
            if (mapped.date === todayYMD) filtered.push(mapped);
          });
          cachedOrders = filtered;
          renderDashboard();
        },
        (err) => {
          console.warn("Živá aktualizácia dnešných objednávok zlyhala:", err);
        }
      );
    }
  } catch (err) {
    if (seq !== periodLoadSeq || !isAdmin) return;
    console.error("Načítanie štatistík zlyhalo:", err);
    showStatsError("Nepodarilo sa načítať štatistiky. Skontrolujte Firestore pravidlá.");
    setConnState(false, "Chyba načítania");
  }
}

function subscribeLiveStats() {
  if (!db || !isAdmin) return;
  if (document.hidden) {
    pauseForBackground();
    return;
  }
  if (unsubLive) {
    unsubLive();
    unsubLive = null;
  }
  if (liveTickTimer) {
    clearInterval(liveTickTimer);
    liveTickTimer = null;
  }

  unsubLive = onSnapshot(
    collection(db, "stats_live"),
    (snap) => {
      cachedLiveDocs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderLive();
    },
    (err) => {
      console.warn("Živý prehľad návštevníkov zlyhal:", err);
    }
  );
  liveTickTimer = setInterval(renderLive, 10000);
}

function pauseLiveListeners() {
  periodLoadSeq += 1;
  if (unsubLive) {
    unsubLive();
    unsubLive = null;
  }
  if (unsubToday) {
    unsubToday();
    unsubToday = null;
  }
  if (unsubTodaySessions) {
    unsubTodaySessions();
    unsubTodaySessions = null;
  }
  if (unsubTodayOrders) {
    unsubTodayOrders();
    unsubTodayOrders = null;
  }
  if (liveTickTimer) {
    clearInterval(liveTickTimer);
    liveTickTimer = null;
  }
}

function pauseForBackground() {
  isPausedByVisibility = true;
  pauseLiveListeners();
  setConnState("paused", "Pozastavené (karta na pozadí)");
}

function resumeFromBackground() {
  if (!db || !isAdmin || document.hidden) return;
  isPausedByVisibility = false;
  setConnState("paused", "Obnovujem živé dáta…");
  subscribeLiveStats();
  loadPeriodData();
}

function cleanupListeners() {
  isPausedByVisibility = false;
  pauseLiveListeners();
  cachedLiveDocs = [];
  cachedDailyDocs = [];
  cachedSessions = [];
  cachedOrders = [];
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

$("#statsPeriodFilters").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-period]");
  if (!pill) return;
  const next = pill.dataset.period;
  if (!next || next === activePeriod) return;
  activePeriod = next;
  sessionsLimit = 30;
  $("#statsPeriodFilters")
    .querySelectorAll(".filter-pill")
    .forEach((el) => el.setAttribute("aria-pressed", String(el === pill)));
  loadPeriodData();
});

$("#sessionsFilter")?.addEventListener("click", (e) => {
  const pill = e.target.closest("[data-sfilter]");
  if (!pill) return;
  const next = pill.dataset.sfilter;
  if (!next || next === activeSessionFilter) return;
  activeSessionFilter = next;
  sessionsLimit = 30;
  $("#sessionsFilter")
    .querySelectorAll(".filter-pill")
    .forEach((el) => el.setAttribute("aria-pressed", String(el === pill)));
  renderSessions();
});

$("#sessionsMoreBtn")?.addEventListener("click", () => {
  sessionsLimit += 30;
  renderSessions();
});

$("#refreshStatsBtn").addEventListener("click", () => {
  if (!isAdmin || document.hidden) return;
  isPausedByVisibility = false;
  if (!unsubLive) subscribeLiveStats();
  loadPeriodData();
});

$("#logoutBtn").addEventListener("click", async () => {
  isAdmin = false;
  cleanupListeners();
  if (auth) await signOut(auth);
});

if (!configured) {
  $("#configWarning").hidden = false;
  $("#loginSubmitBtn").disabled = true;
}

if (configured && auth) {
  onAuthStateChanged(auth, async (user) => {
    const errEl = $("#loginError");
    if (!user || user.isAnonymous) {
      isAdmin = false;
      cleanupListeners();
      const passInp = $("#loginPass");
      if (passInp) passInp.value = "";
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
      isAdmin = false;
      cleanupListeners();
      showViewMode("forbidden");
      return;
    }

    isAdmin = true;
    errEl.hidden = true;
    showViewMode("stats");
    if (document.hidden) {
      pauseForBackground();
    } else {
      isPausedByVisibility = false;
      subscribeLiveStats();
      loadPeriodData();
    }
  });
}

document.addEventListener("visibilitychange", () => {
  if (!isAdmin) return;
  if (document.hidden) {
    pauseForBackground();
  } else if (isPausedByVisibility) {
    resumeFromBackground();
  }
});

window.addEventListener("pagehide", () => {
  if (!isAdmin) return;
  pauseForBackground();
});

window.addEventListener("pageshow", (e) => {
  if (!isAdmin || document.hidden) return;
  if (e.persisted || isPausedByVisibility) {
    resumeFromBackground();
  }
});

window.addEventListener("online", () => {
  if (!isAdmin || document.hidden) return;
  if (isPausedByVisibility || !unsubLive) {
    resumeFromBackground();
  }
});
