/* =====================================================================
   Tlač pokladničného lístka – Cashino PTP-II DUAL BT (Web Bluetooth ESC/POS)
   + záložná tlač cez prehliadač pre nepodporované zariadenia
   ===================================================================== */

// Bežné BLE GATT UUID pre 58mm termálne tlačiarne (Cashino PTP-II, ISSC, Rongta, Xprinter…)
const PRINTER_SERVICE_UUIDS = [
  "000018f0-0000-1000-8000-00805f9b34fb",
  "49535343-fe7d-4ae5-8fa9-9fafd205e455",
  "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
  "0000ff00-0000-1000-8000-00805f9b34fb",
  "0000ffe0-0000-1000-8000-00805f9b34fb",
  "0000ae30-0000-1000-8000-00805f9b34fb",
  0x18f0,
  0xff00,
  0xffe0
];

const CHUNK_SIZE = 20;
const CHUNK_DELAY_MS = 18;
const LINE_WIDTH = 32;
const PRINTER_STORAGE_KEY = "jacks_bt_printer_v1";

let bleDevice = null;
let bleCharacteristic = null;
let printQueue = Promise.resolve();
const stateListeners = new Set();

function saveSavedPrinter(dev) {
  if (!dev) return;
  try {
    localStorage.setItem(PRINTER_STORAGE_KEY, JSON.stringify({ id: dev.id || "", name: dev.name || "" }));
  } catch {
    // ignoruj chybu kvóty
  }
}

function loadSavedPrinter() {
  try {
    const raw = localStorage.getItem(PRINTER_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function clearSavedPrinter() {
  try {
    localStorage.removeItem(PRINTER_STORAGE_KEY);
  } catch {
    // ignoruj
  }
}

function notifyListeners() {
  const connected = isPrinterConnected();
  const name = getPrinterName();
  stateListeners.forEach((fn) => {
    try {
      fn({ connected, name });
    } catch {
      // ignoruj chybu listenera
    }
  });
}

export function onPrinterStateChange(fn) {
  if (typeof fn !== "function") return () => {};
  stateListeners.add(fn);
  return () => stateListeners.delete(fn);
}

export function isWebBluetoothSupported() {
  return typeof navigator !== "undefined" && Boolean(navigator.bluetooth);
}

export function isPrinterConnected() {
  return Boolean(bleDevice?.gatt?.connected && bleCharacteristic);
}

export function getPrinterName() {
  return bleDevice?.name || "Cashino PTP-II";
}

function handleDisconnected() {
  bleCharacteristic = null;
  notifyListeners();
}

async function resolveWritableCharacteristic(server) {
  const services = await server.getPrimaryServices();
  for (const service of services) {
    let chars = [];
    try {
      chars = await service.getCharacteristics();
    } catch {
      continue;
    }
    const noResp = chars.find((c) => c.properties?.writeWithoutResponse);
    if (noResp) return noResp;
    const withResp = chars.find((c) => c.properties?.write);
    if (withResp) return withResp;
  }
  throw new Error("Tlačiareň neponúka zapisovateľnú Bluetooth charakteristiku.");
}

async function ensureGattConnected() {
  if (isPrinterConnected()) return bleCharacteristic;
  if (!bleDevice?.gatt) throw new Error("Bluetooth tlačiareň nie je pripojená.");
  const server = await bleDevice.gatt.connect();
  bleCharacteristic = await resolveWritableCharacteristic(server);
  notifyListeners();
  return bleCharacteristic;
}

function attachDevice(device) {
  if (bleDevice && bleDevice !== device) {
    bleDevice.removeEventListener?.("gattserverdisconnected", handleDisconnected);
  }
  bleDevice = device;
  bleDevice.addEventListener?.("gattserverdisconnected", handleDisconnected);
}

export async function tryAutoReconnectPrinter() {
  if (isPrinterConnected()) return true;
  if (!isWebBluetoothSupported() || typeof navigator.bluetooth.getDevices !== "function") {
    return false;
  }
  const saved = loadSavedPrinter();
  if (!saved) return false;
  try {
    const devices = await navigator.bluetooth.getDevices();
    if (!Array.isArray(devices) || !devices.length) return false;
    const match =
      devices.find((d) => saved.id && d.id === saved.id) ||
      devices.find((d) => /^PTP/i.test(d.name || ""));
    if (!match) return false;
    attachDevice(match);
    await ensureGattConnected();
    saveSavedPrinter(match);
    return true;
  } catch {
    return false;
  }
}

export async function connectPrinter({ showAll = false } = {}) {
  if (!isWebBluetoothSupported()) {
    throw new Error("Prehliadač nepodporuje Web Bluetooth. Použite Google Chrome na Androide.");
  }

  if (!showAll) {
    const autoOk = await tryAutoReconnectPrinter();
    if (autoOk) return { name: getPrinterName() };
  }

  const options = showAll
    ? { acceptAllDevices: true, optionalServices: PRINTER_SERVICE_UUIDS }
    : {
        filters: [
          { namePrefix: "PTP" },
          { namePrefix: "Cashino" },
          { services: ["000018f0-0000-1000-8000-00805f9b34fb"] },
          { services: ["49535343-fe7d-4ae5-8fa9-9fafd205e455"] }
        ],
        optionalServices: PRINTER_SERVICE_UUIDS
      };

  const device = await navigator.bluetooth.requestDevice(options);
  attachDevice(device);
  await ensureGattConnected();
  saveSavedPrinter(device);
  return { name: getPrinterName() };
}

export function disconnectPrinter() {
  clearSavedPrinter();
  if (bleDevice?.gatt?.connected) {
    try {
      bleDevice.gatt.disconnect();
    } catch {
      // ignoruj
    }
  }
  bleCharacteristic = null;
  bleDevice = null;
  notifyListeners();
}

/* ---------- Formátovanie ESC/POS lístka (58 mm = 32 znakov) ---------- */
function toAscii(str) {
  return String(str || "")
    .replace(/€/g, "EUR")
    .replace(/[×✕]/g, "x")
    .replace(/[–—]/g, "-")
    .replace(/[´‘’]/g, "'")
    .replace(/[„“”]/g, '"')
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E\n]/g, " ");
}

function fmtMoney(n) {
  return `${Number(n || 0).toFixed(2).replace(".", ",")} EUR`;
}

function wrapText(text, width = LINE_WIDTH, indent = "") {
  const clean = toAscii(text).replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const words = clean.split(" ");
  const lines = [];
  let line = "";
  const maxFirst = width;
  const maxNext = Math.max(8, width - indent.length);

  words.forEach((w) => {
    const limit = lines.length === 0 ? maxFirst : maxNext;
    const candidate = line ? `${line} ${w}` : w;
    if (candidate.length <= limit) {
      line = candidate;
    } else {
      if (line) lines.push(lines.length === 0 ? line : `${indent}${line}`);
      line = w.length > limit ? w.slice(0, limit) : w;
    }
  });
  if (line) lines.push(lines.length === 0 ? line : `${indent}${line}`);
  return lines;
}

function formatPairLine(left, right, width = LINE_WIDTH) {
  const l = toAscii(left).trim();
  const r = toAscii(right).trim();
  if (l.length + 1 + r.length <= width) {
    return l + " ".repeat(width - l.length - r.length) + r;
  }
  const wrapped = wrapText(l, width);
  const last = wrapped[wrapped.length - 1] || "";
  if (last.length + 1 + r.length <= width) {
    wrapped[wrapped.length - 1] = last + " ".repeat(width - last.length - r.length) + r;
  } else {
    wrapped.push(" ".repeat(Math.max(0, width - r.length)) + r);
  }
  return wrapped.join("\n");
}

function fmtBratislavaDateTime(ms) {
  return new Intl.DateTimeFormat("sk-SK", {
    timeZone: "Europe/Bratislava",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(ms));
}

function fmtBratislavaClock(ms) {
  return new Intl.DateTimeFormat("sk-SK", {
    timeZone: "Europe/Bratislava",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(ms));
}

function resolveSauceGroups(it) {
  if (Array.isArray(it?.sauces) && it.sauces.length) {
    const clean = it.sauces.map((s) => String(s || "").trim()).filter(Boolean);
    if (!clean.length) return [];
    if (clean.length === 1) return [clean[0]];
    const counts = new Map();
    clean.forEach((s) => counts.set(s, (counts.get(s) || 0) + 1));
    return [...counts.entries()].map(([name, cnt]) => `${cnt}x ${name}`);
  }
  return it?.sauce ? [String(it.sauce)] : [];
}

function resolveAddonNames(it) {
  if (!Array.isArray(it?.addons) || !it.addons.length) return [];
  return it.addons
    .map((a) => {
      if (typeof a === "string") return String(a).trim();
      const name = String(a?.name || "").trim();
      if (!name) return "";
      const q = Math.max(1, Math.round(Number(a?.qty || 1)) || 1);
      return q > 1 ? `${q}x ${name}` : name;
    })
    .filter(Boolean);
}

export function buildEscPosReceipt(order) {
  const bytes = [];
  const pushBytes = (...arr) => bytes.push(...arr);
  const pushStr = (s) => {
    const ascii = toAscii(s);
    for (let i = 0; i < ascii.length; i += 1) {
      bytes.push(ascii.charCodeAt(i));
    }
  };
  const pushLine = (s = "") => pushStr(`${s}\n`);
  const sep = () => pushLine("-".repeat(LINE_WIDTH));

  const ESC = 0x1b;
  const GS = 0x1d;
  const init = () => pushBytes(ESC, 0x40);
  const alignLeft = () => pushBytes(ESC, 0x61, 0x00);
  const alignCenter = () => pushBytes(ESC, 0x61, 0x01);
  const boldOn = () => pushBytes(ESC, 0x45, 0x01);
  const boldOff = () => pushBytes(ESC, 0x45, 0x00);
  const sizeNormal = () => pushBytes(GS, 0x21, 0x00);
  const sizeDoubleH = () => pushBytes(GS, 0x21, 0x01);

  const createdMs = order?.createdAt?.toMillis?.() ?? (order?.expiresAt ? order.expiresAt - 300000 : Date.now());
  const isPickup = order?.deliveryType === "pickup" || order?.address === "Osobný odber";
  const addrFull = [order?.address, order?.city && !String(order?.address || "").toLowerCase().includes(String(order.city).toLowerCase()) ? order.city : ""]
    .filter(Boolean)
    .join(", ");

  init();
  alignCenter();
  boldOn();
  sizeDoubleH();
  pushLine("JACK'S BURGER");
  sizeNormal();
  pushLine("DELIVERY");
  boldOff();
  pushLine(fmtBratislavaDateTime(createdMs));
  boldOn();
  pushLine(isPickup ? "*** OSOBNY ODBER ***" : "*** DONASKA ***");
  boldOff();

  alignLeft();
  sep();

  wrapText(`Zakaznik: ${order?.name || "Zakaznik"}`, LINE_WIDTH, "  ").forEach((l) => pushLine(l));
  if (order?.phone) pushLine(`Tel: ${order.phone}`);
  if (!isPickup && addrFull) {
    wrapText(`Adresa: ${addrFull}`, LINE_WIDTH, "  ").forEach((l) => pushLine(l));
  }

  const isCard = /kart|termin/i.test(order?.payment || "");
  boldOn();
  pushLine(`PLATBA: ${isCard ? "KARTA (TERMINAL)" : "HOTOVOST"}`);
  boldOff();

  if (order?.note) {
    sep();
    boldOn();
    wrapText(`POZNAMKA: ${order.note}`, LINE_WIDTH, "  ").forEach((l) => pushLine(l));
    boldOff();
  }

  sep();
  (order?.items || []).forEach((it) => {
    const qty = Number(it.qty || 1);
    const lineTotal = Number(it.price || 0) * qty;
    boldOn();
    pushLine(formatPairLine(`${qty}x ${it.name || ""}`, fmtMoney(lineTotal)));
    boldOff();

    const sauces = resolveSauceGroups(it);
    if (sauces.length) {
      wrapText(`  Omacka: ${sauces.join(", ")}`, LINE_WIDTH, "    ").forEach((l) => pushLine(l));
    }
    const addons = resolveAddonNames(it);
    if (addons.length) {
      wrapText(`  + ${addons.join(", + ")}`, LINE_WIDTH, "    ").forEach((l) => pushLine(l));
    }
    if (Number(it.deposit) > 0) {
      pushLine(`  vratane zalohy ${fmtMoney(Number(it.deposit) * qty)}`);
    }
  });

  sep();
  if (typeof order?.deliveryFee === "number") {
    const sub = typeof order.subtotal === "number" ? order.subtotal : Math.max(0, Number(order.total || 0) - order.deliveryFee);
    pushLine(formatPairLine("Polozky:", fmtMoney(sub)));
    if (!isPickup) {
      pushLine(formatPairLine("Donaska:", order.deliveryFee === 0 ? "Zadarmo" : fmtMoney(order.deliveryFee)));
    }
  }

  boldOn();
  sizeDoubleH();
  pushLine(formatPairLine("SPOLU:", fmtMoney(order?.total || 0)));
  sizeNormal();
  boldOff();

  if (order?.estimatedMinutes || order?.estimatedAt) {
    sep();
    const etaClockStr = order.estimatedAt ? ` (cca ${fmtBratislavaClock(order.estimatedAt)})` : "";
    const etaLabel = isPickup ? "Pripravit do" : "Dorucit do";
    pushLine(`${etaLabel}: ${order.estimatedMinutes || ""} min${etaClockStr}`);
  }

  sep();
  alignCenter();
  pushLine("Dakujeme za objednavku!");
  pushLine("\n\n\n");

  return new Uint8Array(bytes);
}

async function sendBytesQueued(payload) {
  const run = printQueue.then(async () => {
    const char = await ensureGattConnected();
    const useNoResp = Boolean(char.properties?.writeWithoutResponse);
    for (let i = 0; i < payload.length; i += CHUNK_SIZE) {
      const chunk = payload.slice(i, i + CHUNK_SIZE);
      if (useNoResp && typeof char.writeValueWithoutResponse === "function") {
        await char.writeValueWithoutResponse(chunk);
      } else {
        await char.writeValue(chunk);
      }
      if (i + CHUNK_SIZE < payload.length) {
        await new Promise((r) => setTimeout(r, CHUNK_DELAY_MS));
      }
    }
  });
  printQueue = run.catch(() => {});
  return run;
}

function browserPrintReceipt(order) {
  const isPickup = order?.deliveryType === "pickup" || order?.address === "Osobný odber";
  const createdMs = order?.createdAt?.toMillis?.() ?? (order?.expiresAt ? order.expiresAt - 300000 : Date.now());
  const escHtml = (s) =>
    String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  const rows = (order?.items || [])
    .map((it) => {
      const qty = Number(it.qty || 1);
      const total = fmtMoney(Number(it.price || 0) * qty);
      const sauces = resolveSauceGroups(it);
      const addons = resolveAddonNames(it);
      const dep = Number(it.deposit) > 0 ? `<div class="sub">vrátane zálohy ${fmtMoney(Number(it.deposit) * qty)}</div>` : "";
      return `<div class="it">
        <div class="it-row"><b>${qty}× ${escHtml(it.name)}</b><span>${escHtml(total)}</span></div>
        ${sauces.length ? `<div class="sub">Omáčka: ${escHtml(sauces.join(", "))}</div>` : ""}
        ${addons.length ? `<div class="sub">+ ${escHtml(addons.join(", + "))}</div>` : ""}
        ${dep}
      </div>`;
    })
    .join("");

  const html = `<!DOCTYPE html><html lang="sk"><head><meta charset="utf-8"><title>Lístok</title>
    <style>
      @page { margin: 4mm; size: 58mm auto; }
      body { font: 12px/1.35 monospace; color: #000; width: 50mm; margin: 0; }
      .c { text-align: center; }
      .b { font-weight: 700; }
      .big { font-size: 15px; font-weight: 700; }
      .hr { border-top: 1px dashed #000; margin: 6px 0; }
      .it { margin-bottom: 4px; }
      .it-row, .tot { display: flex; justify-content: space-between; gap: 6px; }
      .sub { padding-left: 8px; font-size: 11px; }
    </style></head><body>
      <div class="c big">JACK´S BURGER DELIVERY</div>
      <div class="c">${escHtml(fmtBratislavaDateTime(createdMs))}</div>
      <div class="c b">${isPickup ? "OSOBNÝ ODBER" : "DONÁŠKA"}</div>
      <div class="hr"></div>
      <div>Zákazník: ${escHtml(order?.name || "")}</div>
      <div>Tel: ${escHtml(order?.phone || "")}</div>
      ${!isPickup && order?.address ? `<div>Adresa: ${escHtml(order.address)}</div>` : ""}
      <div class="b">Platba: ${escHtml(order?.payment || "Hotovosť")}</div>
      ${order?.note ? `<div class="b">Poznámka: ${escHtml(order.note)}</div>` : ""}
      <div class="hr"></div>
      ${rows}
      <div class="hr"></div>
      <div class="tot big"><span>SPOLU:</span><span>${escHtml(fmtMoney(order?.total || 0))}</span></div>
    </body></html>`;

  const iframe = document.createElement("iframe");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  document.body.appendChild(iframe);
  const docWin = iframe.contentWindow;
  docWin.document.open();
  docWin.document.write(html);
  docWin.document.close();
  docWin.focus();
  docWin.print();
  setTimeout(() => iframe.remove(), 1500);
}

export async function printOrderReceipt(order, { allowBrowserFallback = false } = {}) {
  if (bleDevice) {
    const payload = buildEscPosReceipt(order);
    await sendBytesQueued(payload);
    return { method: "bluetooth" };
  }
  if (allowBrowserFallback) {
    browserPrintReceipt(order);
    return { method: "browser" };
  }
  throw new Error("Tlačiareň nie je pripojená.");
}

export async function printTestReceipt() {
  const bytes = [
    0x1b, 0x40,
    0x1b, 0x61, 0x01,
    0x1b, 0x45, 0x01,
    ...Array.from(toAscii("JACK'S BURGER DELIVERY\n")).map((c) => c.charCodeAt(0)),
    0x1b, 0x45, 0x00,
    ...Array.from(toAscii("Cashino PTP-II pripojena OK\n\n\n\n")).map((c) => c.charCodeAt(0))
  ];
  await sendBytesQueued(new Uint8Array(bytes));
}
