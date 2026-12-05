/* =====================================================================
   CENTRÁLNA KONFIGURÁCIA FIREBASE (Spark bezplatný plán)
   ---------------------------------------------------------------------
   1. Vo Firebase Console (https://console.firebase.google.com) vytvor
      nový projekt (alebo otvor existujúci).
   2. Pridaj Web app (</>) a skopíruj hodnoty firebaseConfig nižšie.
   3. V Authentication → Sign-in method zapni:
      - Anonymous (Anonymné prihlásenie pre zákazníkov)
      - Email/Password (Pre admin účet prevádzky)
   4. V Authentication → Users vytvor admin účet s e-mailom uvedeným
      nižšie v ADMIN_EMAIL.
   5. V Firestore Database vytvor databázu (europe-west3 / eur3) a v záložke
      Rules vlož obsah súboru `firestore.rules`.
   ===================================================================== */

import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { initializeFirestore } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCFsKlTZenx9fkJx4d-2Ls2JzOHAi56KM8",
  authDomain: "jacks-burger-8aaf6.firebaseapp.com",
  projectId: "jacks-burger-8aaf6",
  storageBucket: "jacks-burger-8aaf6.firebasestorage.app",
  messagingSenderId: "411649174123",
  appId: "1:411649174123:web:5ce7b35b2bda65c27cdf2e"
};

// Tento e-mail sa musí presne zhodovať s admin účtom vo Firebase Auth
// a s e-mailom v súbore `firestore.rules`.
export const ADMIN_EMAIL = "jacksburgerdelivery@gmail.com";

// Kuchynský účet (obsluha) – vidí iba dnešné objednávky a nemôže meniť režim ani mazať históriu.
// E-mail sa musí zhodovať s účtom vo Firebase Auth a s pravidlom `isStaff()` v `firestore.rules`.
export const STAFF_EMAILS = ["kuchyna@jacksburger.sk"];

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
 * Vráti inicializované Firebase služby (auth, db) alebo { configured: false }.
 */
export function getFirebaseServices() {
  if (!isFirebaseConfigured()) {
    return { configured: false, app: null, auth: null, db: null };
  }
  if (cachedServices) return cachedServices;

  const app = getApps().length ? getApps()[0] : initializeApp(FIREBASE_CONFIG);
  const auth = getAuth(app);
  const db = initializeFirestore(app, {
    experimentalForceLongPolling: true
  });

  cachedServices = { configured: true, app, auth, db };
  return cachedServices;
}
