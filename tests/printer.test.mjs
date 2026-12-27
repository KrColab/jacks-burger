import test from "node:test";
import assert from "node:assert/strict";
import {
  buildEscPosReceipt,
  isWebBluetoothSupported,
  isPrinterConnected,
  getPrinterName
} from "../js/printer.js";

function stripEscPosControls(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === 0x1b || b === 0x1d) {
      // ESC @ (2 bytes), ESC a n / ESC E n / GS ! n (3 bytes)
      if (b === 0x1b && bytes[i + 1] === 0x40) {
        i += 1;
      } else {
        i += 2;
      }
      continue;
    }
    out.push(b);
  }
  return out;
}

test("Bluetooth helper predicates behave safely in non-browser environment", () => {
  assert.equal(isWebBluetoothSupported(), false);
  assert.equal(isPrinterConnected(), false);
  assert.equal(getPrinterName(), "Cashino PTP-II");
});

test("buildEscPosReceipt outputs valid ESC/POS ASCII within 32-column 58 mm width for delivery orders", () => {
  const raw = buildEscPosReceipt({
    name: "Ján Kováč",
    phone: "0951 473 213",
    deliveryType: "delivery",
    address: "Mlynská 1798, posch. 3, Vranov nad Topľou",
    city: "Vranov nad Topľou",
    payment: "Platobný terminál",
    note: "Bez cibuľky a prosím zazvoniť pri hlavnej bráne do dvora",
    items: [
      {
        name: "Jack's Double Burger (Menu)",
        qty: 2,
        price: 13.4,
        sauces: ["BBQ", "BBQ"],
        addons: [{ name: "Slanina", price: 1.5, qty: 2 }]
      },
      {
        name: "Coca-Cola 0,5l",
        qty: 1,
        price: 2.15,
        deposit: 0.15
      }
    ],
    subtotal: 28.95,
    deliveryFee: 0,
    total: 28.95,
    estimatedMinutes: 45,
    createdAt: { toMillis: () => Date.UTC(2026, 11, 20, 17, 15, 0) },
    estimatedAt: Date.UTC(2026, 11, 20, 18, 0, 0)
  });

  assert.ok(raw instanceof Uint8Array);
  assert.equal(raw[0], 0x1b);
  assert.equal(raw[1], 0x40);

  const printable = stripEscPosControls(raw);
  for (const byte of printable) {
    assert.ok(
      byte === 0x0a || (byte >= 0x20 && byte <= 0x7e),
      `Unexpected non-ASCII byte: 0x${byte.toString(16)}`
    );
  }

  const text = Buffer.from(printable).toString("ascii");
  assert.match(text, /JACK'S BURGER/);
  assert.match(text, /\*\*\* DONASKA \*\*\*/);
  assert.match(text, /PLATBA: KARTA \(TERMINAL\)/);
  assert.match(text, /Jan Kovac/);
  assert.match(text, /Omacka: 2x BBQ/);
  assert.match(text, /\+ 2x Slanina/);
  assert.match(text, /vratane zalohy 0,15 EUR/);
  assert.match(text, /Donaska:\s+Zadarmo/);
  assert.match(text, /SPOLU:\s+28,95 EUR/);
  assert.match(text, /Dorucit do: 45 min/);

  for (const line of text.split("\n")) {
    assert.ok(line.length <= 32, `Receipt line exceeds 32 chars (${line.length}): "${line}"`);
  }
});

test("buildEscPosReceipt formats pickup orders cleanly without delivery address or fee lines", () => {
  const raw = buildEscPosReceipt({
    name: "Žofia Čičavská",
    deliveryType: "pickup",
    address: "Osobný odber",
    payment: "Hotovosť",
    items: [{ name: "Margherita", qty: 1, price: 7.5 }],
    subtotal: 7.5,
    deliveryFee: 0,
    total: 7.5,
    estimatedMinutes: 30,
    expiresAt: Date.UTC(2026, 11, 20, 17, 30, 0)
  });

  const text = Buffer.from(stripEscPosControls(raw)).toString("ascii");
  assert.match(text, /\*\*\* OSOBNY ODBER \*\*\*/);
  assert.match(text, /Zofia Cicavska/);
  assert.match(text, /PLATBA: HOTOVOST/);
  assert.doesNotMatch(text, /Adresa:/);
  assert.doesNotMatch(text, /Donaska:/);
  assert.match(text, /Pripravit do: 30 min/);
  assert.match(text, /SPOLU:\s+7,50 EUR/);
});
