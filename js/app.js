(function () {
  "use strict";

  const $ = (s, r = document) => r.querySelector(s);
  const eur = (n) => n.toFixed(2).replace(".", ",") + " €";
  const esc = (s) => String(s).replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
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
    const rowsHtml = ORDER.map((i) => {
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
      return `<tr class="${isToday ? "today" : ""}"><th scope="row">${label}</th><td>${val}</td></tr>`;
    }).join("");
    const tbody = $("#hours tbody");
    if (tbody) {
      tbody.innerHTML = rowsHtml;
    } else {
      $("#hours").innerHTML = `<caption class="sr">Týždenná otváracia doba</caption><tbody>${rowsHtml}</tbody>`;
    }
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
    const orderingMode = window.JACKS_ORDERING?.mode || "auto";
    const isOrderingPaused = Boolean(window.JACKS_ORDERING?.paused || orderingMode === "off");
    const el = $("#status"), txt = $("#statusText");
    const bar = $("#barStatus"), barTxt = $("#barStatusText");
    const mirror = (cls) => {
      el.classList.add(cls);
      bar.classList.remove("open", "closed"); bar.classList.add(cls);
      barTxt.textContent = txt.textContent;
    };
    el.classList.remove("open", "closed");
    if (effToday.open && min >= toMin(effToday.open) && min < toMin(effToday.close)) {
      if (isOrderingPaused) {
        txt.textContent = "Práve otvorené · online objednávky momentálne pozastavené";
      } else if (orderingMode === "on" && win.reason === "cutoff") {
        txt.textContent = `Práve otvorené · online objednávky do ${effToday.close}`;
      } else if (win.reason === "cutoff") {
        txt.textContent = `Otvorené do ${effToday.close} · online objednávky uzavreté`;
      } else {
        txt.textContent = `Práve otvorené · online objednávky do ${win.cutoffTime}`;
      }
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
    if (c.items) return c.items.length;
    const standalone = c.groups.filter((g) => !g.addon);
    const list = standalone.length ? standalone : c.groups;
    return list.reduce((a, g) => a + g.items.length, 0);
  }

  function renderTabs() {
    $("#tabs").innerHTML = KEYS.map((k) => `
      <button class="tab" role="tab" id="tab-${k}" data-k="${k}" aria-selected="${k === active}" aria-controls="panel-${k}">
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
    const isSoldOut = Boolean(it.soldOut);
    const menuLine = cat.menuExtra
      ? `<div class="item__menu"><span>Ako menu</span><span><b>${eur(it.price + cat.menuExtra)}</b><span class="small">(+${eur(cat.menuExtra)})</span></span></div>` : "";
    let actions;
    if (isSoldOut) {
      actions = `<div class="item__actions">
          <button type="button" class="item__add item__add--soldout" disabled aria-disabled="true">Vypredané</button>
        </div>`;
    } else if (cat.menuExtra) {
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
      <article class="item${isSoldOut ? " item--soldout" : ""}">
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

  function categoryPanelHTML(k, wasExtraOpen) {
    const cat = MENU[k];
    let html = "";
    if (cat.note) html += `<p class="cat-note">${esc(cat.note)}</p>`;
    if (cat.menuInfo) html += `<div class="callout"><b>+${eur(cat.menuExtra)}</b><span>${esc(cat.menuInfo)}</span></div>`;
    if (cat.items) {
      if (cat.items.length > 0 && cat.items.every((it) => Boolean(it.soldOut))) {
        const soldOutMsg =
          k === "burger"
            ? "Všetky burgre sú momentálne vypredané."
            : k === "pizza"
              ? "Všetky pizze sú momentálne vypredané."
              : "Všetky položky v tejto kategórii sú momentálne vypredané.";
        html += `<div class="cat-soldout" role="status">${esc(soldOutMsg)}</div>`;
      }
      html += `<div class="items">${cat.items.map((it, i) => itemHTML(it, cat, i, k === "burger", k, false)).join("")}</div>`;
    } else {
      const renderGroup = (g) =>
        `<h3 class="group-title">${esc(g.name)}</h3><div class="items items--compact">${g.items.map((it, i) => itemHTML(it, cat, i, false, k, !!g.addon)).join("")}</div>`;
      const standaloneGroups = cat.groups.filter((g) => !g.addon);
      const addonGroups = cat.groups.filter((g) => g.addon);
      html += standaloneGroups.map(renderGroup).join("");
      if (addonGroups.length) {
        const addonTotal = addonGroups.reduce((sum, g) => sum + g.items.length, 0);
        html += `
          <details class="extra-addons" id="extraAddonsDetails"${wasExtraOpen ? " open" : ""}>
            <summary class="extra-addons__sum">
              <span class="extra-addons__title">Extra suroviny na burger a pizzu <small>(${addonTotal})</small></span>
              <span class="extra-addons__hint" data-closed="Rozbaliť ponuku" data-open="Zbaliť ponuku"></span>
            </summary>
            <div class="extra-addons__body">
              ${addonGroups.map(renderGroup).join("")}
            </div>
          </details>`;
      }
    }
    if (cat.footer) html += footerHTML(cat.footer);
    if (k === "napoje") html += `<p class="foot-note">Alkohol predávame iba osobám starším ako 18 rokov.</p>`;
    return html;
  }

  function ensurePanels() {
    const out = $("#menuOut");
    if (!out) return;
    const hasAll = KEYS.every((k) => $(`#panel-${k}`, out)) && $("#panel-search", out);
    if (hasAll) return;
    out.innerHTML =
      KEYS.map(
        (k) =>
          `<section class="menu-panel" id="panel-${k}" data-panel="${k}" role="tabpanel" aria-labelledby="tab-${k}"${k === active ? "" : ' hidden="until-found"'}></section>`
      ).join("") +
      `<section class="menu-panel" id="panel-search" data-panel="search" hidden></section>`;
  }

  function syncVisiblePanels() {
    const out = $("#menuOut");
    if (!out) return;
    const searching = Boolean($("#q").value.trim());
    const searchPanel = $("#panel-search", out);
    KEYS.forEach((k) => {
      const p = $(`#panel-${k}`, out);
      if (!p) return;
      if (searching) {
        p.setAttribute("hidden", "");
      } else if (k === active) {
        p.removeAttribute("hidden");
      } else {
        p.setAttribute("hidden", "until-found");
      }
    });
    if (searchPanel) {
      if (searching) searchPanel.removeAttribute("hidden");
      else searchPanel.setAttribute("hidden", "");
    }
  }

  function render({ rebuild = true } = {}) {
    ensurePanels();
    const out = $("#menuOut");
    const wasExtraOpen = Boolean($("#extraAddonsDetails")?.open);

    if (rebuild) {
      KEYS.forEach((k) => {
        const panel = $(`#panel-${k}`, out);
        if (panel) panel.innerHTML = categoryPanelHTML(k, k === "prilohy" ? wasExtraOpen : false);
      });
    }

    const q = norm($("#q").value.trim());
    const searchPanel = $("#panel-search", out);
    if (q && searchPanel) {
      // vyhľadávanie naprieč všetkými kategóriami
      let found = 0;
      let html = "";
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
      searchPanel.innerHTML = found ? html : `<p class="empty">Nič sme nenašli pre „${esc($("#q").value)}“.</p>`;
    }

    syncVisiblePanels();
  }

  function scrollToMenuTop() {
    const t = $("#menu .title");
    if (t) t.scrollIntoView({ block: "start" }); // plynulosť a odsadenie od lišty riadi CSS (scroll-behavior, scroll-padding-top)
  }

  function emitTabAnalytics(tabKey) {
    if (!KEYS.includes(tabKey)) return;
    window.dispatchEvent(
      new CustomEvent("jacks:analytics", {
        detail: { event: "tab_view", tab: tabKey }
      })
    );
  }

  function bindTabs() {
    const tabs = $("#tabs");
    tabs.addEventListener("click", (e) => {
      const b = e.target.closest(".tab");
      if (!b) return;
      active = b.dataset.k;
      $("#q").value = "";
      renderTabs();
      syncVisiblePanels();
      scrollToMenuTop();
      emitTabAnalytics(active);
    });
    tabs.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const i = KEYS.indexOf(active);
      active = KEYS[(i + (e.key === "ArrowRight" ? 1 : KEYS.length - 1)) % KEYS.length];
      $("#q").value = "";
      renderTabs();
      syncVisiblePanels();
      $("#tab-" + active).focus();
      emitTabAnalytics(active);
    });
    $("#menuOut").addEventListener("beforematch", (e) => {
      const panel = e.target.closest(".menu-panel[data-panel]");
      if (!panel) return;
      const nextKey = panel.dataset.panel;
      if (!KEYS.includes(nextKey) || nextKey === active) return;
      active = nextKey;
      $("#q").value = "";
      renderTabs();
      syncVisiblePanels();
      emitTabAnalytics(active);
    });
    $("#q").addEventListener("input", () => render({ rebuild: false }));
  }

  /* ---------- Mobilná navigácia ---------- */
  function bindNav() {
    const btn = $("#burgerBtn"), links = $("#links");
    const mq = window.matchMedia("(max-width: 860px)");
    const syncInert = () => {
      links.inert = mq.matches && !links.classList.contains("open");
    };
    const close = (returnFocus = false) => {
      links.classList.remove("open");
      btn.setAttribute("aria-expanded", "false");
      btn.setAttribute("aria-label", "Otvoriť menu");
      syncInert();
      if (returnFocus) btn.focus();
    };
    btn.addEventListener("click", () => {
      const open = links.classList.toggle("open");
      btn.setAttribute("aria-expanded", String(open));
      btn.setAttribute("aria-label", open ? "Zavrieť menu" : "Otvoriť menu");
      syncInert();
    });
    links.addEventListener("click", (e) => {
      if (e.target.closest("a, button")) close();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && mq.matches && links.classList.contains("open")) {
        close(true);
      }
    });
    mq.addEventListener("change", syncInert);
    syncInert();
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
    const isClosable = Boolean(a.closable);
    const key = "oznam:" + a.title + "|" + a.text;
    if (isClosable) {
      let dismissed = false;
      try { dismissed = sessionStorage.getItem(key) === "1"; } catch (e) {}
      if (dismissed) { box.hidden = true; return; }
    }

    const icons = { info: "📢", warning: "⚠️", closed: "⛔" };
    box.className = "notice" + (a.type && a.type !== "info" ? " notice--" + a.type : "");
    $("#noticeIcon").textContent = icons[a.type] || icons.info;
    $("#noticeBody").innerHTML = (a.title ? `<strong>${esc(a.title)}</strong>` : "") + esc(a.text);
    const x = $("#noticeX");
    x.hidden = !isClosable;
    x.disabled = !isClosable;
    x.onclick = isClosable
      ? () => { box.hidden = true; try { sessionStorage.setItem(key, "1"); } catch (e) {} }
      : null;
    box.hidden = false;
  }

  /* ---------- Výber navigácie ---------- */
  function bindNavPicker() {
    const wrap = $("#navPick"), btn = $("#navPickBtn"), menu = $("#navPickMenu"), geo = $("#navGeoItem");
    if (!wrap || !btn || !menu) return;
    if (/Android/i.test(navigator.userAgent) && geo) geo.hidden = false;

    const placePopover = () => {
      const r = btn.getBoundingClientRect();
      const left = Math.max(16, Math.min(r.left, window.innerWidth - 236));
      const bottom = Math.max(16, window.innerHeight - r.top + 8);
      menu.style.setProperty("--pop-left", `${Math.round(left)}px`);
      menu.style.setProperty("--pop-bottom", `${Math.round(bottom)}px`);
    };

    if ("popover" in HTMLElement.prototype) {
      menu.addEventListener("toggle", (e) => {
        const isOpen = e.newState === "open";
        btn.setAttribute("aria-expanded", String(isOpen));
        if (isOpen && !CSS.supports("anchor-name", "--a")) {
          placePopover();
        }
      });
      menu.addEventListener("click", (e) => {
        if (e.target.closest("a")) menu.hidePopover();
      });
      return;
    }

    const setOpen = (open) => {
      if (open) {
        placePopover();
        menu.setAttribute("data-popover-open", "true");
      } else {
        menu.removeAttribute("data-popover-open");
      }
      btn.setAttribute("aria-expanded", String(open));
    };
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      setOpen(!menu.hasAttribute("data-popover-open"));
    });
    menu.addEventListener("click", (e) => {
      if (e.target.closest("a")) setOpen(false);
    });
    document.addEventListener("click", (e) => {
      if (menu.hasAttribute("data-popover-open") && !wrap.contains(e.target)) setOpen(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && menu.hasAttribute("data-popover-open")) {
        setOpen(false);
        btn.focus();
      }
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

  /* ---------- Vianočný vzhľad (prepínateľný cez CHRISTMAS_THEME v data.js) ---------- */
  function initChristmasTheme() {
    const enabled = typeof CHRISTMAS_THEME !== "undefined" && Boolean(CHRISTMAS_THEME);
    document.documentElement.classList.toggle("theme-christmas", enabled);
    $("#xmasSnow")?.remove();
    document.querySelectorAll(".xmas-lights, .xmas-hat").forEach((el) => el.remove());
    if (!enabled) return;

    const flakes = [
      [4, 4, 11, -2, .55, 16], [10, 6, 14, -7, .7, -18], [16, 3, 9, -4, .45, 12],
      [22, 7, 15, -10, .75, -22], [28, 5, 12, -1, .6, 20], [34, 4, 10, -8, .5, -14],
      [40, 6, 13, -5, .65, 18], [46, 8, 16, -12, .75, -24], [52, 4, 11, -3, .5, 14],
      [58, 5, 14, -9, .65, -16], [64, 3, 10, -6, .45, 18], [70, 7, 15, -11, .72, -20],
      [76, 5, 12, -2, .6, 16], [82, 4, 10, -8, .5, -14], [88, 6, 13, -4, .68, 22],
      [94, 5, 11, -9, .58, -18], [13, 5, 13, -12, .6, 14], [31, 7, 16, -6, .7, -16],
      [49, 3, 10, -9, .45, 12], [67, 6, 14, -3, .64, -18], [85, 4, 11, -7, .52, 16],
      [97, 6, 12, -5, .58, -12]
    ];
    const snow = document.createElement("div");
    snow.id = "xmasSnow";
    snow.className = "xmas-snow";
    snow.setAttribute("aria-hidden", "true");
    snow.innerHTML = flakes
      .map(
        ([x, s, d, dl, op, drift]) =>
          `<span class="xmas-flake" style="--x:${x}%;--s:${s}px;--d:${d}s;--dl:${dl}s;--op:${op};--drift:${drift}px"></span>`
      )
      .join("");
    document.body.appendChild(snow);

    const nav = $(".nav");
    if (nav) {
      const lights = document.createElement("div");
      lights.className = "xmas-lights";
      lights.setAttribute("aria-hidden", "true");
      lights.innerHTML = Array.from(
        { length: 18 },
        (_, i) => `<span class="xmas-bulb" style="--b-dl:-${((i * 0.37) % 2.8).toFixed(2)}s"></span>`
      ).join("");
      nav.appendChild(lights);
    }

    const heroArt = $(".hero__art");
    if (heroArt) {
      const wrap = document.createElement("div");
      wrap.className = "xmas-hat";
      wrap.setAttribute("aria-hidden", "true");
      wrap.innerHTML = `<svg viewBox="0 0 260 175" xmlns="http://www.w3.org/2000/svg" focusable="false">
        <defs>
          <linearGradient id="xmasHatRed" x1=".15" y1="0" x2=".85" y2="1">
            <stop offset="0" stop-color="#EF4444" />
            <stop offset=".55" stop-color="#DC2626" />
            <stop offset="1" stop-color="#991B1B" />
          </linearGradient>
          <linearGradient id="xmasHatShade" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#7F1D1D" />
            <stop offset="1" stop-color="#450A0A" />
          </linearGradient>
          <linearGradient id="xmasFur" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#FFFFFF" />
            <stop offset=".65" stop-color="#F1F5F9" />
            <stop offset="1" stop-color="#CBD5E1" />
          </linearGradient>
          <radialGradient id="xmasPom" cx=".35" cy=".32" r=".68">
            <stop offset="0" stop-color="#FFFFFF" />
            <stop offset=".7" stop-color="#E2E8F0" />
            <stop offset="1" stop-color="#CBD5E1" />
          </radialGradient>
        </defs>
        <path d="M22 142 Q100 108 178 134 Q102 126 22 142 Z" fill="#000" opacity=".32" />
        <path d="M36 126 C42 64, 90 18, 152 16 C198 15, 232 42, 232 76 C232 90, 224 98, 214 96 C202 93, 198 76, 186 68 C170 58, 162 84, 166 122 Z" fill="url(#xmasHatRed)" />
        <path d="M162 122 C158 88, 168 62, 186 68 C198 74, 200 90, 212 95 C192 94, 174 88, 164 118 Z" fill="url(#xmasHatShade)" opacity=".58" />
        <path d="M54 114 C62 66, 102 34, 152 30" stroke="#FCA5A5" stroke-opacity=".35" stroke-width="7" stroke-linecap="round" fill="none" />
        <path d="M168 28 C196 28, 218 46, 222 68" stroke="#FCA5A5" stroke-opacity=".22" stroke-width="5" stroke-linecap="round" fill="none" />
        <path d="M22 128 C14 116, 24 102, 38 104 C48 94, 68 94, 80 100 C94 92, 114 92, 128 100 C142 94, 162 98, 172 110 C186 114, 186 134, 172 138 C160 142, 148 136, 134 134 C114 128, 88 128, 66 134 C50 138, 34 146, 24 140 C16 136, 16 130, 22 128 Z" fill="url(#xmasFur)" />
        <path d="M28 134 C66 118, 132 118, 170 132" stroke="#94A3B8" stroke-opacity=".24" stroke-width="3" stroke-linecap="round" fill="none" />
        <path d="M204 94 C202 80, 214 70, 226 74 C238 70, 248 80, 244 92 C252 102, 244 116, 232 114 C222 122, 206 116, 204 104 C198 100, 200 96, 204 94 Z" fill="url(#xmasPom)" />
      </svg>`;
      heroArt.appendChild(wrap);
    }
  }

  function initSectionReveals() {
    if (window.CSS && typeof CSS.supports === "function" &&
        CSS.supports("(animation-timeline: view()) and (animation-range: entry)")) return;
    if (typeof matchMedia !== "function" ||
        !matchMedia("(prefers-reduced-motion: no-preference)").matches) return;
    if (typeof IntersectionObserver === "undefined") return;

    const targets = document.querySelectorAll(
      "#donaska .title, #donaska .zone, #donaska .donaska-card, #info .title, #info .card, #kontakt .title, #kontakt .card, #kontakt .map-wrap, .footer .wrap"
    );
    const cutoff = window.innerHeight * 0.94;
    const io = new IntersectionObserver((entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-visible");
        observer.unobserve(entry.target);
      }
    }, { threshold: 0.05, rootMargin: "0px 0px -6% 0px" });

    targets.forEach((el) => {
      if (el.getBoundingClientRect().top > cutoff) {
        el.classList.add("reveal-pending");
        io.observe(el);
      }
    });
  }

  /* ---------- Init ---------- */
  window.JACKS_HOURS = { getOnlineOrderWindow };
  initChristmasTheme();
  renderNotice();
  renderAllergens();
  renderTabs();
  render();
  bindTabs();
  bindNav();
  bindNavPicker();
  bindMapLoader();
  renderZones();
  initSectionReveals();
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
  window.addEventListener("jacks:ordering-updated", renderStatus);
  $("#year").textContent = new Date().getFullYear();
})();

