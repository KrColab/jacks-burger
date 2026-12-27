import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let loaded = false;

export function loadDataEnv() {
  if (!globalThis.window) {
    const target = new EventTarget();
    globalThis.window = {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target)
    };
  }
  if (!globalThis.CustomEvent) {
    globalThis.CustomEvent = class CustomEvent extends Event {
      constructor(type, init = {}) {
        super(type);
        this.detail = init.detail;
      }
    };
  }

  if (!loaded) {
    const dataPath = path.join(ROOT, "js", "data.js");
    const source = fs.readFileSync(dataPath, "utf8");
    // Expose top-level const declarations (MENU, DELIVERY, HOURS, ...) onto globalThis
    // so ES modules (prices-sync.js, schedule-sync.js) can read them like browser globals.
    const wrapper = `${source}\n;Object.assign(globalThis, { MENU, DELIVERY, HOURS, SPECIAL_HOURS, ANNOUNCEMENT, ALLERGEN_LIST });`;
    vm.runInThisContext(wrapper, { filename: dataPath });
    loaded = true;
  }

  return {
    window: globalThis.window,
    MENU: globalThis.MENU,
    DELIVERY: globalThis.DELIVERY,
    HOURS: globalThis.HOURS,
    SPECIAL_HOURS: globalThis.SPECIAL_HOURS,
    ANNOUNCEMENT: globalThis.ANNOUNCEMENT,
    ALLERGEN_LIST: globalThis.ALLERGEN_LIST
  };
}
