(function () {
  "use strict";

  const $ = (s, r = document) => r.querySelector(s);
  const eur = (n) => n.toFixed(2).replace(".", ",") + " €";
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

  /* ---------- Čas v Bratislave (nezávisle od časovej zóny návštevníka) ---------- */
  function bratislavaNow(nowDate = new Date()) {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Bratislava", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false
    }).formatToParts(nowDate);
    const get = (t) => parts.find((p) => p.type === t).value;
    const dayIdx = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
    return { day: dayIdx, min: (+get("hour") % 24) * 60 + +get("minute") };
  }
  const toMin = (t) => { const [h, m] = t.split(":"); return +h * 60 + +m; };
  const fromMin = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

  /* ---------- Otváracia doba + stav ---------- */
  const ORDER = [1, 2, 3, 4, 5, 6, 0];

  function bratislavaTodayYMD(nowDate = new Date()) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bratislava" }).format(nowDate);
  }
  function addDaysYMD(ymd, add) {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + add)).toISOString().slice(0, 10);
  }
  function isClosedByNotice(ymd) {
    const a = typeof ANNOUNCEMENT !== "undefined" ? ANNOUNCEMENT : null;
    if (!a || !a.enabled || a.type !== "closed") return false;
    if (!a.from && !a.to) return ymd === bratislavaTodayYMD();
    if (a.from && ymd < a.from) return false;
    if (a.to && ymd > a.to) return false;
    return true;
  }

  function fmtShortDate(ymd) {
    const [, m, d] = ymd.split("-").map(Number);
    return `${d}. ${m}.`;
  }
  function effectiveHoursForDate(ymd, dayIdx) {
    const base = HOURS[dayIdx];
    const list = typeof SPECIAL_HOURS !== "undefined" && Array.isArray(SPECIAL_HOURS) ? SPECIAL_HOURS : [];
    for (const s of list) {
      if (!s) continue;
      const match = s.date ? s.date === ymd : (s.from || s.to) && (!s.from || ymd >= s.from) && (!s.to || ymd <= s.to);
      if (match) {
        return { day: base.day, open: s.open || null, close: s.close || null, orderClose: null, note: s.note || "", isSpecial: true };
      }
    }
    if (isClosedByNotice(ymd)) {
      return { day: base.day, open: null, close: null, orderClose: null, note: "", isSpecial: true };
    }
    return { day: base.day, open: base.open, close: base.close, orderClose: base.orderClose || null, note: "", isSpecial: false };
  }

  function renderHours() {
    const { day } = bratislavaNow();
    const todayYMD = bratislavaTodayYMD();
    const isoToday = day === 0 ? 7 : day;
    $("#hours").innerHTML = ORDER.map((i) => {
      const isToday = i === day;
      const isoRow = i === 0 ? 7 : i;
      const rowYMD = addDaysYMD(todayYMD, isoRow - isoToday);
      const eff = effectiveHoursForDate(rowYMD, i);
      let label = esc(eff.day);
      let val;
      if (eff.isSpecial) {
        label += ` <span class="hours__date">(${fmtShortDate(rowYMD)})</span>`;
        if (!eff.open) {
          val = `<span class="closed-day">${esc(eff.note || (isToday ? "Dnes zatvorené" : "Zatvorené"))}</span>`;
        } else {
          val = `<span class="special-hours">${esc(eff.open)} – ${esc(eff.close)}${eff.note ? " · " + esc(eff.note) : ""}</span>`;
        }
      } else {
        val = eff.open ? `${esc(eff.open)} – ${esc(eff.close)}` : '<span class="closed-day">Zatvorené</span>';
      }
      return `<tr class="${isToday ? "today" : ""}"><td>${label}</td><td>${val}</td></tr>`;
    }).join("");
  }

  function findNextOpening(todayYMD, day, min) {
    for (let add = 0; add < 14; add++) {
      const eff = effectiveHoursForDate(addDaysYMD(todayYMD, add), (day + add) % 7);
      if (!eff.open) continue;
      if (add === 0 && min >= toMin(eff.open)) continue;
      const when = add === 0 ? "dnes" : add === 1 ? "zajtra" : eff.day.toLowerCase();
      return { ...eff, when };
    }
    return null;
  }

  function getOnlineOrderWindow(nowDate = new Date()) {
    const { day, min } = bratislavaNow(nowDate);
    const todayYMD = bratislavaTodayYMD(nowDate);
    const effToday = effectiveHoursForDate(todayYMD, day);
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
        return {
          open: true,
          reason: "open",
          openTime: effToday.open,
          closeTime: effToday.close,
          cutoffTime,
          cutoffMinutes: effectiveCutoff,
          message: ""
        };
      }
      if (min >= cutoffMin && min < closeMin) {
        return {
          open: false,
          reason: "cutoff",
          openTime: effToday.open,
          closeTime: effToday.close,
          cutoffTime,
          cutoffMinutes: effectiveCutoff,
          message: `Online objednávky sa uzatvárajú o ${cutoffTime} (${effectiveCutoff} minút pred zatvorením). Pre overenie dostupnosti zavolajte na 0951 473 213.`
        };
      }
    }

    const next = findNextOpening(todayYMD, day, min);
    return {
      open: false,
      reason: "closed",
      effToday,
      nextOpening: next,
      message: next
        ? `Prevádzka je momentálne zatvorená. Online objednávky prijímame počas otváracej doby (najbližšie otvárame ${next.when} o ${next.open}), alebo nám zavolajte na 0951 473 213.`
        : "Prevádzka je momentálne zatvorená. Online objednávky prijímame len počas otváracej doby, alebo nám zavolajte na 0951 473 213."
    };
  }

  function renderStatus() {
    const { day, min } = bratislavaNow();
    const todayYMD = bratislavaTodayYMD();
    const effToday = effectiveHoursForDate(todayYMD, day);
    const win = getOnlineOrderWindow();
    const el = $("#status"), txt = $("#statusText");
    const bar = $("#barStatus"), barTxt = $("#barStatusText");
    const mirror = (cls) => {
      el.classList.add(cls);
      bar.classList.remove("open", "closed"); bar.classList.add(cls);
      barTxt.textContent = txt.textContent;
    };
    el.classList.remove("open", "closed");
    if (effToday.open && min >= toMin(effToday.open) && min < toMin(effToday.close)) {
      txt.textContent = win.reason === "cutoff"
        ? `Otvorené do ${effToday.close} · online objednávky uzavreté`
        : `Práve otvorené · online objednávky do ${win.cutoffTime}`;
      mirror("open");
    } else {
      const next = findNextOpening(todayYMD, day, min);
      if (next) {
        txt.textContent = `${effToday.isSpecial && !effToday.open ? "Dnes zatvorené" : "Momentálne zatvorené"} · otvárame ${next.when} o ${next.open}`;
      } else {
        txt.textContent = "Momentálne zatvorené";
      }
      mirror("closed");
    }
    window.dispatchEvent(new CustomEvent("jacks:hours-updated"));
  }

  /* ---------- Donáška ---------- */
  function renderZones() {
    $("#zones").innerHTML = DELIVERY.map((z) => `
      <article class="zone">
        <div class="zone__fee ${z.fee === 0 ? "free" : ""}">${esc(z.label)}</div>
        <div class="zone__cond">${esc(z.cond)}</div>
        <p class="zone__places">${esc(z.places)}</p>
      </article>`).join("");
  }

  /* ---------- Menu ---------- */
  const KEYS = ["burger", "pizza", "minutky", "prilohy", "napoje"];
  const urlTab = new URLSearchParams(window.location.search).get("tab");
  let active = KEYS.includes(urlTab) ? urlTab : "burger";

  function countOf(k) {
    const c = MENU[k];
    return c.items ? c.items.length : c.groups.reduce((a, g) => a + g.items.length, 0);
  }

  function renderTabs() {
    $("#tabs").innerHTML = KEYS.map((k) => `
      <button class="tab" role="tab" id="tab-${k}" data-k="${k}" aria-selected="${k === active}" aria-controls="menuOut">
        ${esc(MENU[k].title)}<small>${countOf(k)}</small>
      </button>`).join("");
  }

  function tagClass(t) {
    if (/vegetari/i.test(t)) return " tag--veg";
    if (/pikant/i.test(t)) return " tag--spicy";
    if (/double/i.test(t)) return " tag--double";
    if (/krava/i.test(t)) return " tag--brand";
    return "";
  }

  function itemHTML(it, cat, idx, numbered, catKey = "", isAddon = false) {
    const menuLine = cat.menuExtra
      ? `<div class="item__menu"><span>Ako menu</span><span><b>${eur(it.price + cat.menuExtra)}</b><span class="small">(+${eur(cat.menuExtra)})</span></span></div>` : "";
    let actions;
    if (cat.menuExtra) {
      actions = `<div class="item__actions">
          <button type="button" class="item__add" data-add-name="${esc(it.name)}" data-add-price="${it.price}" data-add-variant="" data-add-cat="${esc(catKey)}">+ Burger</button>
          <button type="button" class="item__add item__add--menu" data-add-name="${esc(it.name)} (Menu)" data-add-price="${(it.price + cat.menuExtra).toFixed(2)}" data-add-variant="menu" data-add-cat="${esc(catKey)}">+ Ako menu</button>
        </div>`;
    } else if (isAddon) {
      const targets = Array.isArray(it.for) && it.for.length ? it.for : ["burger", "pizza"];
      const onlyBurger = targets.length === 1 && targets[0] === "burger";
      const onlyPizza = targets.length === 1 && targets[0] === "pizza";
      const label = onlyBurger
        ? "+ Na burger"
        : onlyPizza
          ? "+ Na pizzu"
          : "+ Na burger / pizzu";
      actions = `<div class="item__actions">
          <button type="button" class="item__add item__add--addon" data-addon-name="${esc(it.name)}" data-addon-price="${it.price}" data-addon-for="${esc(targets.join(","))}">${label}</button>
        </div>`;
    } else {
      actions = `<div class="item__actions">
          <button type="button" class="item__add" data-add-name="${esc(it.name)}" data-add-price="${it.price}" data-add-variant="" data-add-cat="${esc(catKey)}" data-add-deposit="${it.deposit || 0}">+ Do košíka</button>
        </div>`;
    }
    const tagList = it.tag ? [].concat(it.tag) : [];
    const tags = tagList.length
      ? " " + tagList.map((t) => `<span class="tag${tagClass(t)}">${esc(t)}</span>`).join(" ") : "";
    const showAl = typeof SHOW_ALLERGENS === "undefined" || SHOW_ALLERGENS;
    const al = showAl && Array.isArray(it.al) && it.al.length
      ? `<div class="item__al" title="${esc(it.al.map((n) => n + " – " + (ALLERGEN_LIST[n] || "")).join("; "))}">Alergény: <b>${it.al.join(", ")}</b></div>` : "";
    return `
      <article class="item">
        <div class="item__top">
          <h3 class="item__name">${numbered ? `<span class="item__num">${idx + 1}.</span>` : ""}${esc(it.name)}${tags}</h3>
          <span class="item__price">${eur(it.price)}</span>
        </div>
        ${it.desc ? `<p class="item__desc">${esc(it.desc)}</p>` : ""}
        ${menuLine}
        ${actions}
        ${al}
      </article>`;
  }

  function footerHTML(text) {
    const idx = text.indexOf(":");
    if (idx > 0 && text.includes(",")) {
      const label = text.slice(0, idx).trim();
      const parts = text.slice(idx + 1).split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length > 1) {
        return `
          <div class="sauces-box">
            <div class="sauces-box__title">${esc(label)}</div>
            <div class="sauces-box__list">${parts.map((p) => `<span class="sauce-chip">${esc(p)}</span>`).join("")}</div>
          </div>`;
      }
    }
    return `<div class="sauces-box"><p class="sauces-box__text">${esc(text)}</p></div>`;
  }

  function render() {
    const q = norm($("#q").value.trim());
    const out = $("#menuOut");
    let html = "";

    if (q) {
      // vyhľadávanie naprieč všetkými kategóriami
      let found = 0;
      KEYS.forEach((k) => {
        const cat = MENU[k];
        const all = cat.items
          ? cat.items.map((it, i) => [it, i, false])
          : cat.groups.flatMap((g) => g.items.map((it, i) => [it, i, !!g.addon]));
        const hits = all.filter(([it]) => norm(it.name + " " + (it.desc || "")).includes(q));
        if (!hits.length) return;
        found += hits.length;
        html += `<h3 class="group-title">${esc(cat.title)}</h3><div class="items">${hits.map(([it, i, isAddon]) => itemHTML(it, cat, i, k === "burger", k, isAddon)).join("")}</div>`;
      });
      out.innerHTML = found ? html : `<p class="empty">Nič sme nenašli pre „${esc($("#q").value)}“.</p>`;
      return;
    }

    const cat = MENU[active];
    if (cat.note) html += `<p class="cat-note">${esc(cat.note)}</p>`;
    if (cat.menuInfo) html += `<div class="callout"><b>+${eur(cat.menuExtra)}</b><span>${esc(cat.menuInfo)}</span></div>`;
    if (cat.items) {
      html += `<div class="items">${cat.items.map((it, i) => itemHTML(it, cat, i, active === "burger", active, false)).join("")}</div>`;
    } else {
      html += cat.groups.map((g) => `<h3 class="group-title">${esc(g.name)}</h3><div class="items items--compact">${g.items.map((it, i) => itemHTML(it, cat, i, false, active, !!g.addon)).join("")}</div>`).join("");
    }
    if (cat.footer) html += footerHTML(cat.footer);
    if (active === "napoje") html += `<p class="foot-note">Alkohol predávame iba osobám starším ako 18 rokov.</p>`;
    out.innerHTML = html;
  }

  function scrollToMenuTop() {
    const t = $("#menu .title");
    if (t) t.scrollIntoView({ block: "start" }); // plynulosť a odsadenie od lišty riadi CSS (scroll-behavior, scroll-padding-top)
  }

  function bindTabs() {
    const tabs = $("#tabs");
    tabs.addEventListener("click", (e) => {
      const b = e.target.closest(".tab");
      if (!b) return;
      active = b.dataset.k;
      $("#q").value = "";
      renderTabs();
      render();
      scrollToMenuTop();
    });
    tabs.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const i = KEYS.indexOf(active);
      active = KEYS[(i + (e.key === "ArrowRight" ? 1 : KEYS.length - 1)) % KEYS.length];
      renderTabs(); render();
      $("#tab-" + active).focus();
    });
    $("#q").addEventListener("input", render);
  }

  /* ---------- Mobilná navigácia ---------- */
  function bindNav() {
    const btn = $("#burgerBtn"), links = $("#links");
    const close = () => { links.classList.remove("open"); btn.setAttribute("aria-expanded", "false"); };
    btn.addEventListener("click", () => {
      const open = links.classList.toggle("open");
      btn.setAttribute("aria-expanded", String(open));
    });
    links.addEventListener("click", (e) => { if (e.target.tagName === "A") close(); });
  }

  /* ---------- Alergény ---------- */
  function renderAllergens() {
    const box = $("#allergens");
    if ((typeof SHOW_ALLERGENS !== "undefined" && !SHOW_ALLERGENS) || typeof ALLERGEN_LIST === "undefined") {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.innerHTML = `
      <summary>Alergény – zoznam a upozornenie</summary>
      <div class="allergens__body">
        <ol class="allergens__list">${Object.keys(ALLERGEN_LIST).map((n) => `<li value="${n}">${esc(ALLERGEN_LIST[n])}</li>`).join("")}</ol>
        <p class="small">${esc(ALLERGEN_NOTE)}</p>
      </div>`;
  }

  /* ---------- Oznam ---------- */
  function renderNotice() {
    const a = typeof ANNOUNCEMENT !== "undefined" ? ANNOUNCEMENT : null;
    const box = $("#notice");
    if (!a || !a.enabled || !a.text) { box.hidden = true; return; }
    const today = bratislavaTodayYMD(); // RRRR-MM-DD
    if ((a.from && today < a.from) || (a.to && today > a.to)) { box.hidden = true; return; }
    const key = "oznam:" + a.title + "|" + a.text;
    let dismissed = false;
    try { dismissed = sessionStorage.getItem(key) === "1"; } catch (e) {}
    if (dismissed) { box.hidden = true; return; }

    const icons = { info: "📢", warning: "⚠️", closed: "⛔" };
    box.className = "notice" + (a.type && a.type !== "info" ? " notice--" + a.type : "");
    $("#noticeIcon").textContent = icons[a.type] || icons.info;
    $("#noticeBody").innerHTML = (a.title ? `<strong>${esc(a.title)}</strong>` : "") + esc(a.text);
    const x = $("#noticeX");
    x.hidden = !a.closable;
    x.onclick = () => { box.hidden = true; try { sessionStorage.setItem(key, "1"); } catch (e) {} };
    box.hidden = false;
  }

  /* ---------- Výber navigácie ---------- */
  function bindNavPicker() {
    const wrap = $("#navPick"), btn = $("#navPickBtn"), menu = $("#navPickMenu"), geo = $("#navGeoItem");
    if (!wrap || !btn || !menu) return;
    if (/Android/i.test(navigator.userAgent) && geo) geo.hidden = false;

    const setOpen = (open) => {
      menu.hidden = !open;
      btn.setAttribute("aria-expanded", String(open));
    };
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      setOpen(menu.hidden);
    });
    menu.addEventListener("click", (e) => {
      if (e.target.closest("a")) setOpen(false);
    });
    document.addEventListener("click", (e) => {
      if (!menu.hidden && !wrap.contains(e.target)) setOpen(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !menu.hidden) { setOpen(false); btn.focus(); }
    });
  }

  /* ---------- Načítanie Google mapy až po kliknutí (GDPR) ---------- */
  function bindMapLoader() {
    const box = $("#mapBox");
    const btn = $("#loadMapBtn");
    if (!box || !btn) return;
    btn.addEventListener("click", () => {
      const src = box.dataset.mapSrc;
      if (!src) return;
      const iframe = document.createElement("iframe");
      iframe.title = box.dataset.mapTitle || "Mapa";
      iframe.loading = "eager";
      iframe.referrerPolicy = "no-referrer-when-downgrade";
      iframe.src = src;
      box.replaceChildren(iframe);
    });
  }

  /* ---------- Init ---------- */
  window.JACKS_HOURS = { getOnlineOrderWindow };
  renderNotice();
  renderAllergens();
  renderTabs();
  render();
  bindTabs();
  bindNav();
  bindNavPicker();
  bindMapLoader();
  renderZones();
  renderHours();
  renderStatus();
  setInterval(() => { renderNotice(); renderStatus(); renderHours(); }, 60000);
  window.addEventListener("jacks:prices-updated", () => {
    render();
    renderZones();
  });
  window.addEventListener("jacks:schedule-updated", () => {
    renderNotice();
    renderHours();
    renderStatus();
  });
  $("#year").textContent = new Date().getFullYear();
})();

