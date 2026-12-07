/* =====================================================================
   CENTRÁLNA KONFIGURÁCIA FIREBASE (Spark bezplatný plán)
   ---------------------------------------------------------------------
   1. Vo Firebase Console (https://console.firebase.google.com) vytvor
      nový projekt (alebo otvor existujúci).
   2. Pridaj Web app (</>) a skopíruj hodnoty firebaseConfig nižšie.
   3. V Authentication → Sign-in method zapni:
      - Anonymous (Anonymné prihlásenie pre zákazníkov)
      - Email/Password (Pre účty prevádzky v pravidlách `firestore.rules`)
   4. V Firestore Database vytvor databázu (europe-west3 / eur3) a v záložke
      Rules vlož obsah súboru `firestore.rules`.
   5. Pre ochranu reCAPTCHA v3 (App Check) vlož svoj verejný Site Key nižšie
      do RECAPTCHA_V3_SITE_KEY a registruj ho vo Firebase Console → App Check.
   ===================================================================== */

import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app-check.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { initializeFirestore, doc, getDoc } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCFsKlTZenx9fkJx4d-2Ls2JzOHAi56KM8",
  authDomain: "jacks-burger-8aaf6.firebaseapp.com",
  projectId: "jacks-burger-8aaf6",
  storageBucket: "jacks-burger-8aaf6.firebasestorage.app",
  messagingSenderId: "411649174123",
  appId: "1:411649174123:web:5ce7b35b2bda65c27cdf2e"
};

// Verejný reCAPTCHA v3 Site Key pre Firebase App Check (z Google reCAPTCHA Admin / Firebase App Check).
// Kým je prázdny, App Check ostáva neaktívny; po vložení kľúča sa zapne automaticky na celom webe.
export const RECAPTCHA_V3_SITE_KEY = "6LcHHEEuAAAAAEi43bcj1p9m8bkhCBIy7nMumCLx";

// Čas na potvrdenie objednávky prevádzkou (5 minút = 300 000 ms)
export const ORDER_TIMEOUT_MS = 300000;

/**
 * Overí, či používateľ už vyplnil vlastné Firebase údaje.
 */
export function isFirebaseConfigured() {
  const { apiKey, projectId, appId } = FIREBASE_CONFIG;
  return [apiKey, projectId, appId].every(
    (v) => typeof v === "string" && v.trim() !== "" && !v.includes("VLOZ_") && !v.includes("YOUR_")
  );
}

let cachedServices = null;

/**
 * Vráti inicializované Firebase služby (auth, db, appCheck) alebo { configured: false }.
 */
export function getFirebaseServices() {
  if (!isFirebaseConfigured()) {
    return { configured: false, app: null, auth: null, db: null, appCheck: null };
  }
  if (cachedServices) return cachedServices;

  const app = getApps().length ? getApps()[0] : initializeApp(FIREBASE_CONFIG);
  const siteKey = String(RECAPTCHA_V3_SITE_KEY || "").trim();
  let appCheck = null;
  if (siteKey && !siteKey.includes("VLOZ_") && !siteKey.includes("YOUR_")) {
    if (
      typeof location !== "undefined" &&
      (location.hostname === "localhost" || location.hostname === "127.0.0.1")
    ) {
      self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    }
    appCheck = initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(siteKey),
      isTokenAutoRefreshEnabled: true
    });
  }
  const auth = getAuth(app);
  const db = initializeFirestore(app, {
    experimentalForceLongPolling: true
  });

  cachedServices = { configured: true, app, auth, db, appCheck };
  return cachedServices;
}

/**
 * Overí rolu prihláseného účtu priamo na serveri cez Firestore pravidlá (`/_role/admin`, `/_role/staff`),
 * takže žiadne e-maily obsluhy ani majiteľa nemusia byť uložené v kóde stránky.
 */
export async function resolveServerRole(db) {
  if (!db) return null;
  try {
    await getDoc(doc(db, "_role", "admin"));
    return "admin";
  } catch (err) {
    if (err?.code !== "permission-denied") throw err;
  }
  try {
    await getDoc(doc(db, "_role", "staff"));
    return "staff";
  } catch (err) {
    if (err?.code !== "permission-denied") throw err;
  }
  return null;
}
