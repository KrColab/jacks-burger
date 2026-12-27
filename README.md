# Jack's Burger Delivery

> Production food-ordering web application, role-based Kitchen/Owner PWA, Web Bluetooth ESC/POS thermal receipt printer integration, and privacy-first cookieless analytics platform running at [jacksburger.sk](https://jacksburger.sk/).

[![Live website](https://img.shields.io/badge/Live%20website-jacksburger.sk-F97316?style=flat-square&logo=google-chrome&logoColor=white)](https://jacksburger.sk/)
[![CI](https://github.com/KrColab/jacks-burger/actions/workflows/ci.yml/badge.svg)](https://github.com/KrColab/jacks-burger/actions/workflows/ci.yml)
[![Architecture](https://img.shields.io/badge/Architecture-Vanilla%20ES%20Modules%20%2B%20Firebase-18181B?style=flat-square)](https://github.com/KrColab/jacks-burger)
[![Hardware](https://img.shields.io/badge/Printing-Web%20Bluetooth%20ESC%2FPOS-2563EB?style=flat-square)](#hardware-integration-web-bluetooth--escpos)
[![Privacy](https://img.shields.io/badge/Analytics-Zero--Cookie%20GDPR-16A34A?style=flat-square)](#privacy-first-cookieless-analytics)

## Overview

Jack's Burger Delivery is a zero-build-step production web system built for a burger and pizza delivery restaurant in Vranov nad Topľou, Slovakia. Instead of a static brochure site, it implements a complete end-to-end operational pipeline:

- **Customer Storefront (`index.html`):** Real-time menu, custom burger/pizza toppings, dynamic pricing and opening-hours overrides, and authenticated online checkout with server-enforced validation.
- **Role-Based Operations PWA (`/admin/`, `/admin-prices/`):** Installable Android/iOS dashboard with live order queues, audio/push notifications, kitchen vs. owner RBAC, immutable order-edit audit revisions, and dynamic price, availability, and schedule management.
- **Wireless Hardware Integration (`js/printer.js`):** Direct 58 mm thermal receipt printing via **Web Bluetooth (BLE GATT) + ESC/POS** with automatic browser-print fallback.
- **Cookieless Telemetry (`js/pulse.js`, `/stats/`):** GDPR-clean visitor metrics, live online presence, hourly heatmaps, and anonymous conversion funnels without cookies or IP persistence.

---

## Screenshots

| Desktop Storefront (`1440×900`) | Mobile Storefront (`390×844`) |
| :---: | :---: |
| ![Jack's Burger Delivery Desktop Storefront](docs/screenshots/desktop.png) | ![Jack's Burger Delivery Mobile Storefront](docs/screenshots/mobile.png) |

---

## System Architecture

```mermaid
flowchart TB
  subgraph Clients["Client Applications (GitHub Pages Static Hosting)"]
    Storefront["Customer Storefront (index.html, app.js, order.js)"]
    Pulse["Cookieless Tracker (pulse.js)"]
    AdminPWA["Admin & Kitchen PWA (/admin/, /admin-prices/, sw.js)"]
    StatsUI["Owner Analytics Dashboard (/stats/, stats.js)"]
  end

  subgraph Hardware["Local Peripherals"]
    Printer["Cashino PTP-II 58 mm Thermal Printer (BLE GATT / ESC/POS)"]
    BrowserPrint["Hidden 58 mm Print Iframe (Fallback)"]
  end

  subgraph Firebase["Firebase Backend (Spark Plan)"]
    AppCheck["Firebase App Check (reCAPTCHA Enterprise)"]
    AnonAuth["Firebase Auth (Anonymous Sessions)"]
    StaffAuth["Firebase Auth (Email & Password)"]
    Rules["Firestore Security Rules (Server-Side Validation & RBAC)"]
    Firestore[("Cloud Firestore (orders, customerLocks, settings/*, _role/*, stats_*)")]
  end

  Storefront -->|"Anonymous token"| AnonAuth
  Pulse -->|"Anonymous token"| AnonAuth
  AdminPWA -->|"Operator / Owner sign-in"| StaffAuth
  StatsUI -->|"Owner sign-in"| StaffAuth

  Storefront --> AppCheck
  AdminPWA --> AppCheck
  StatsUI --> AppCheck

  AppCheck --> Rules
  AnonAuth --> Rules
  StaffAuth --> Rules
  Rules --> Firestore

  AdminPWA -->|"20-byte BLE chunks (js/printer.js)"| Printer
  AdminPWA -.->|"Fallback when BLE unavailable"| BrowserPrint
```

---

## Key Modules & Features

### 1. Customer Ordering Frontend
- **Catalog, Search & Dietary Metadata (`js/data.js`, `js/app.js`):** Renders burgers, 21 varieties of 36 cm pizza, sides, sauces, deposits, and drinks with Slovak diacritics-insensitive live search, allergen badges (1–14), and expandable legal/GDPR disclosures.
- **Zero-JS-Wait SEO Rendering (`index.html`):** Full burger and pizza menus are pre-rendered in semantic HTML using `hidden="until-found"` + `beforematch`, paired with `Restaurant` Schema.org JSON-LD (`hasMenu`, `areaServed`, `openingHoursSpecification`), Open Graph metadata, `robots.txt`, and `sitemap.xml`.
- **Real-Time Business Rules (`js/prices-sync.js`, `js/schedule-sync.js`):** Subscribes to Firestore `settings/prices` and `settings/schedule` so menu price changes, deposit adjustments, delivery fees, sold-out item flags (`soldOut`), holiday hours, and top banners (closable or pinned) propagate to active shoppers immediately.
- **Cart & Checkout Flow (`js/order.js`):** Per-unit burger sauce and extra-topping customization, municipal delivery-zone fee calculation (including free-delivery thresholds), real-time and pre-submit eviction of sold-out items/addons/sauces from the cart, saved customer preferences in `localStorage` (opt-in), and a 5-minute order-acceptance countdown (`ORDER_TIMEOUT_MS = 300000`) backed by `customerLocks/{uid}`.

### 2. Role-Based Admin & Owner PWA (`admin/index.html`, `admin-prices/index.html`, `manifest.json`, `sw.js`)
- **Live Order Queue & History (`js/admin.js`):** Manages the full order lifecycle (`pending` → `accepted` → `completed` / `cancelled` / `rejected` / `expired`), automatic pending-order expiration, Web Audio + HTML5 alarm notifications, Web Push / Service Worker notification focus handling, and multi-dimensional history filters (date range, status, payment method, delivery type, daily revenue totals).
- **Server-Verified RBAC (`resolveServerRole` in `js/firebase-config.js`):** Probes `/_role/admin` and `/_role/staff` against Firestore Security Rules instead of embedding staff or owner email addresses in client JavaScript.
- **Order Editing & Immutable Audit Trail:** Operators (`admin` and `staff`) can edit `accepted` orders, while only `admin` can edit `completed` orders or delete historical records. Every edit atomically writes a pre-edit snapshot to `orders/{orderId}/revisions/{revId}` via `writeBatch` so the owner can inspect exact item and price deltas (`Pôvodná objednávka`).
- **Owner Price, Availability & Schedule Console (`js/admin-prices.js`, `js/admin.js`):** Dedicated editor for menu items, bottle/box deposits, delivery fees, per-item **Available / Sold Out** toggles (plus one-click bulk toggles for *Burgers — out of buns* and *Pizza — out of dough* with a category-wide storefront notice), weekly hours, date-specific holiday overrides, and emergency online-ordering pause toggles; automatically publishes a synchronized server pricing snapshot to `settings/catalog` excluding sold-out items.
- **Installable PWA (`manifest.json`, `sw.js`):** Standalone mobile app experience for kitchen tablets and phones with versioned precaching of admin/static assets while bypassing caching for external Firebase APIs.

### 3. Hardware Integration (`js/printer.js` — Web Bluetooth & ESC/POS)
- **BLE GATT Discovery & Serialized Queue:** Connects directly from Chrome on Android/desktop to 58 mm thermal printers (e.g., **Cashino PTP-II DUAL BT**) across standard printer service UUIDs (`0x18f0`, `49535343-...`, `e7810a71-...`, `0xff00`, `0xffe0`, `0xae30`), persists paired device metadata for silent reconnection via `navigator.bluetooth.getDevices()`, and serializes concurrent print jobs through `printQueue`.
- **Custom ESC/POS Formatter:** Builds binary `ESC/POS` byte buffers (`ESC @`, bold, double-height headers, centered alignment, line feeds), transliterates Slovak diacritics into clean printable ASCII (`toAscii`), word-wraps items/addons/notes to a 32-character 58 mm column width, and streams payloads in `20`-byte BLE packets (`CHUNK_SIZE = 20`, `CHUNK_DELAY_MS = 18`).
- **Resilient Browser Fallback:** Automatically falls back to generating a 58 mm `@page`-styled receipt inside a temporary hidden `<iframe>` (`browserPrintReceipt`) when Web Bluetooth is unavailable (e.g., iOS Safari).

### 4. Privacy-First Cookieless Analytics (`js/pulse.js`, `stats/index.html`, `js/stats.js`)
- **Strict Zero-Cookie Design:** Uses no advertising/analytics cookies, stores no IP addresses, and persists no raw `User-Agent` strings or cross-day identifiers. Session continuity within a single visit uses only an ephemeral random ID in `sessionStorage` (`jacks_sid_v1`) that resets on midnight date rollover (`Europe/Bratislava`) and is skipped entirely for signed-in staff/admin accounts.
- **Anonymous Event & Presence Pipeline (`js/pulse.js`):** Tracks live active visitors via a 30-second heartbeat (`stats_live`, cleaned up on `pagehide`), atomic daily counters via Firestore `increment(1)` (`stats_daily`), and anonymous per-visit funnel journeys (`stats_sessions`) with serialized `updateDoc`/`setDoc` handling.
- **Owner Dashboard (`/stats/`, `js/stats.js`):** Protected by `noindex, nofollow` and owner-only authentication; displays live visitor counts, period comparisons (Today / Yesterday / Last 7 Days / This Month), 24-hour traffic distribution, referrer/device splits, conversion funnel steps, and anonymous visit timelines reconciled against `orders`. Automatically detaches all live `onSnapshot` listeners and timers when the `/stats/` tab moves to the background (`visibilitychange` / `pagehide`) to conserve Firestore read quota, while leaving the kitchen's `/admin/` stream uninterrupted.

---

## Security & Privacy Architecture

- **Firebase App Check (`ReCaptchaEnterpriseProvider`):** Protects Firestore and Auth endpoints against automated abuse with auto-refreshed App Check tokens (`js/firebase-config.js`). *(Note: `FIREBASE_CONFIG` and `RECAPTCHA_V3_SITE_KEY` are intentionally public client identifiers; all authorization and data integrity enforcement happens server-side.)*
- **Privilege Separation & Rate Control:** Customer browsers receive low-privilege **Anonymous Auth** sessions, restricted to reading/writing their own orders (`customerUid == request.auth.uid`) and creating at most one active pending order locked by `customerLocks/{uid}`. All operator login forms (admin, pricing, and analytics) enforce a 60-second client-side lockout after 5 failed authentication attempts.
- **Firestore Security Rules Kept Private (`.gitignore`):** `firestore.rules` is intentionally excluded from the public repository so server validation schemas and operator identity checks are not exposed publicly. In production, the rules enforce:
  - Server-side price, addon, deposit, delivery fee, and order total verification against `settings/catalog` (with sold-out items and addons excluded so forged orders for unavailable items are rejected).
  - State-machine guards on order transitions (`pending` → `accepted`/`rejected`/`expired`; `accepted` → `completed`/`cancelled`) and mandatory `/revisions` snapshots on edits.
  - Strict schema, type, bounds, and monotonic `+1` increment validation on `stats_live`, `stats_daily`, and `stats_sessions`.
- **Browser & GDPR Hygiene:**
  - `noindex, nofollow` and `<meta name="referrer" content="strict-origin-when-cross-origin">` on administrative and redirect pages (`admin/`, `admin-prices/`, `stats/`, legacy `.html` stubs, and `404.html`).
  - `rel="noopener noreferrer"` on all external `target="_blank"` links.
  - Self-hosted Latin-ext `.woff2` typography (`assets/fonts/`) and inline SVGs — eliminating automatic third-party font/CDN requests on page load, with click-to-load consent for embedded Google Maps (`#loadMapBtn`).
  - Order confirmation copy, itemized packaging deposits, allergens, 108/2024 Z. z. disclosures, and Slovak Trade Inspection (SOI) details aligned with Slovak consumer law.

---

## Project Structure

```text
.
├── index.html                  # Public storefront, pre-rendered SEO menu & checkout modal
├── admin/index.html            # Role-based Admin & Kitchen PWA (/admin/)
├── admin-prices/index.html     # Owner-only pricing, availability & delivery editor (/admin-prices/)
├── stats/index.html            # Owner-only cookieless analytics dashboard (/stats/)
├── admin.html                  # Instant redirect stub → /admin/
├── admin-prices.html           # Instant redirect stub → /admin-prices/
├── stats.html                  # Instant redirect stub → /stats/
├── 404.html                    # Clean client-side route & trailing-slash redirect handler
├── manifest.json               # PWA manifest for standalone kitchen/owner installation
├── sw.js                       # Service Worker (asset precache & notification click focus)
├── css/
│   ├── style.css               # Design system tokens, layout, menu & responsive grids
│   ├── order.css               # Cart drawer, checkout modal & live customer order tracker
│   ├── admin.css               # Admin/kitchen UI, order-edit modal & revision diff cards
│   ├── stats.css               # Analytics KPI cards, hourly chart & session timeline styles
│   └── christmas.css           # Toggleable seasonal styling overlay
├── js/
│   ├── firebase-config.js      # Firebase init, App Check (reCAPTCHA Enterprise) & resolveServerRole
│   ├── data.js                 # Base menu catalog, allergens, delivery zones & default hours
│   ├── app.js                  # Menu rendering, live search, tabs, status & map consent
│   ├── order.js                # Customer cart, checkout, locks, live tracking & fallback stats
│   ├── prices-sync.js          # Real-time Firestore price overrides & settings/catalog builder
│   ├── schedule-sync.js        # Real-time Firestore opening hours, holidays & banner overrides
│   ├── admin.js                # Order queue, kitchen/owner actions, edits, audio & live visitors
│   ├── admin-prices.js         # Owner price management & catalog synchronization
│   ├── printer.js              # Cashino PTP-II Web Bluetooth BLE GATT / ESC/POS + print fallback
│   ├── pulse.js                # Zero-cookie visitor telemetry (stats_live / daily / sessions)
│   └── stats.js                # Analytics aggregation, order reconciliation & tab auto-pause
├── assets/
│   ├── fonts/                  # Self-hosted Inter & Oswald (.woff2, latin & latin-ext)
│   └── ...                     # Brand logos (.webp/.png), PWA icons & Open Graph image
├── docs/
│   └── screenshots/            # Public storefront desktop & mobile portfolio screenshots
├── tests/                      # Zero-dependency Node.js unit & security hygiene tests
├── .github/workflows/ci.yml    # GitHub Actions CI running syntax, hygiene & unit tests
├── CNAME                       # Custom domain configuration (jacksburger.sk)
├── .nojekyll                   # Disables Jekyll processing on GitHub Pages
├── robots.txt                  # Allows public indexing while disallowing /admin, /admin-prices & /stats
├── sitemap.xml                 # Canonical XML sitemap for jacksburger.sk
└── .gitignore                  # Excludes firestore.rules, IDE configs & OS artifacts
```

> Note: `firestore.rules` resides outside version control via `.gitignore` and is published directly in Firebase Console.

---

## Local Development & Deployment

The site runs with zero build tools or bundlers — any static HTTP server works:

```bash
python3 -m http.server 8080 --bind 127.0.0.1
```

Then open `http://127.0.0.1:8080/` (or `/admin`, `/admin-prices`, `/stats`). Legacy `.html` URLs automatically redirect to clean directory paths on both local static servers and GitHub Pages.

### Running Tests

The repository includes a zero-dependency Node.js (`node:test`) suite covering JavaScript syntax checks, security/SEO hygiene invariants, dynamic pricing & `soldOut` catalog logic, opening-hours normalization, and 58 mm ESC/POS thermal receipt formatting (run automatically on every push and pull request via [GitHub Actions](.github/workflows/ci.yml)):

```bash
node --import ./tests/helpers/register-loader.mjs --test tests/*.test.mjs
```

- **Firebase App Check on Localhost:** `js/firebase-config.js` automatically enables `self.FIREBASE_APPCHECK_DEBUG_TOKEN = true` when running on `localhost` or `127.0.0.1`. To test authenticated Firebase calls locally, register the console-printed debug token under **Firebase Console → App Check → Manage debug tokens**.
- **Production Deployment:** Hosted statically on **GitHub Pages** (`KrColab/jacks-burger`) using `CNAME` (`jacksburger.sk`) and `.nojekyll`, backed by a Firebase Spark project (`europe-west3`).

---

## License

This repository contains application code and branded restaurant assets created for **Jack's Burger Delivery**. Please do not reuse the restaurant branding, logos, images, or menu content without permission.
