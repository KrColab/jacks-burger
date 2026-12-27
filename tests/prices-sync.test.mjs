import test from "node:test";
import assert from "node:assert/strict";
import { loadDataEnv } from "./helpers/dom-env.mjs";
import {
  buildPriceCatalog,
  catalogSignature,
  priceKeyFor,
  getDefaultPricesSnapshot,
  applyPriceOverrides
} from "../js/prices-sync.js";

const { window, MENU, DELIVERY } = loadDataEnv();

test.afterEach(() => {
  applyPriceOverrides(null);
});

test("buildPriceCatalog indexes burgers (+ Menu), 21 pizzas, minutky, drinks with deposits, addons, and delivery", () => {
  const cat = buildPriceCatalog();
  const firstBurger = MENU.burger.items[0];
  const expectedMenuPrice = Number((firstBurger.price + MENU.burger.menuExtra).toFixed(2));

  assert.equal(cat.items[firstBurger.name], Number(firstBurger.price.toFixed(2)));
  assert.equal(cat.items[`${firstBurger.name} (Menu)`], expectedMenuPrice);
  assert.equal(cat.meals[firstBurger.name], true);
  assert.equal(cat.meals[`${firstBurger.name} (Menu)`], true);
  assert.equal(cat.customizable[firstBurger.name], "burger");

  assert.equal(MENU.pizza.items.length, 21);
  assert.equal(cat.customizable[MENU.pizza.items[0].name], "pizza");
  assert.equal(cat.meals[MENU.minutky.items[0].name], true);

  const depositedDrink = MENU.napoje.items.find((it) => Number(it.deposit) > 0);
  assert.ok(depositedDrink, "Expected at least one drink with deposit");
  assert.equal(
    cat.items[depositedDrink.name],
    Number((depositedDrink.price + depositedDrink.deposit).toFixed(2))
  );
  assert.equal(cat.deposits[depositedDrink.name], Number(depositedDrink.deposit.toFixed(2)));

  assert.ok(Object.keys(cat.burgerAddons).length > 0);
  assert.ok(Object.keys(cat.pizzaAddons).length > 0);
  assert.deepEqual(cat.delivery["Vranov"], { fee: 0, freeFrom: 1 });
  assert.deepEqual(cat.delivery["Hencovce"], { fee: 4, freeFrom: 3 });
});

test("applyPriceOverrides updates prices, deposit desc, delivery fee, ignores invalid numbers, and dispatches event", () => {
  const defaults = getDefaultPricesSnapshot();
  const burger = MENU.burger.items[0];
  const burgerKey = priceKeyFor("burger", burger);
  const drink = MENU.napoje.items.find((it) => Number(it.deposit) > 0);
  const drinkKey = priceKeyFor("napoje", drink);
  const paidZoneIdx = DELIVERY.findIndex((z) => z.fee > 0);

  let eventCount = 0;
  const listener = () => {
    eventCount += 1;
  };
  window.addEventListener("jacks:prices-updated", listener);

  try {
    applyPriceOverrides({
      burgerMenuExtra: 3.9,
      items: {
        [burgerKey]: 11.49,
        [priceKeyFor("pizza", MENU.pizza.items[0])]: -5
      },
      deposits: {
        [drinkKey]: 0.25
      },
      delivery: {
        [String(paidZoneIdx)]: 0
      }
    });

    assert.equal(MENU.burger.menuExtra, 3.9);
    assert.equal(burger.price, 11.49);
    assert.equal(MENU.pizza.items[0].price, defaults.items[priceKeyFor("pizza", MENU.pizza.items[0])]);
    assert.equal(drink.deposit, 0.25);
    assert.match(drink.desc, /0,25 €/);
    assert.equal(DELIVERY[paidZoneIdx].fee, 0);
    assert.equal(DELIVERY[paidZoneIdx].label, "Zadarmo");
    assert.ok(eventCount >= 1);

    applyPriceOverrides(null);
    assert.equal(MENU.burger.menuExtra, defaults.burgerMenuExtra);
    assert.equal(burger.price, defaults.items[burgerKey]);
    assert.equal(drink.deposit, defaults.deposits[drinkKey]);
    assert.equal(DELIVERY[paidZoneIdx].fee, defaults.delivery[paidZoneIdx].fee);
  } finally {
    window.removeEventListener("jacks:prices-updated", listener);
  }
});

test("buildPriceCatalog keeps sold-out items by default and excludes them when excludeSoldOut is true", () => {
  const burger = MENU.burger.items[0];
  const burgerKey = priceKeyFor("burger", burger);
  const addonGroup = MENU.prilohy.groups.find((g) => g.addon);
  const addon = addonGroup.items[0];
  const addonKey = priceKeyFor("prilohy", addon, addonGroup.name);

  applyPriceOverrides({
    soldOut: {
      [burgerKey]: true,
      [addonKey]: true
    }
  });

  assert.equal(burger.soldOut, true);
  assert.equal(addon.soldOut, true);

  const fullCatalog = buildPriceCatalog({ excludeSoldOut: false });
  assert.ok(burger.name in fullCatalog.items);
  assert.ok(`${burger.name} (Menu)` in fullCatalog.items);
  assert.ok(addon.name in fullCatalog.burgerAddons || addon.name in fullCatalog.pizzaAddons);

  const liveCatalog = buildPriceCatalog({ excludeSoldOut: true });
  assert.equal(burger.name in liveCatalog.items, false);
  assert.equal(`${burger.name} (Menu)` in liveCatalog.items, false);
  assert.equal(addon.name in liveCatalog.burgerAddons, false);
  assert.equal(addon.name in liveCatalog.pizzaAddons, false);
});

test("catalogSignature is deterministic regardless of object key order", () => {
  const sigA = catalogSignature({
    items: { B: 2, A: 1 },
    deposits: {},
    meals: { A: true, B: true },
    customizable: {},
    burgerAddons: {},
    pizzaAddons: {},
    delivery: {}
  });
  const sigB = catalogSignature({
    delivery: {},
    pizzaAddons: {},
    burgerAddons: {},
    customizable: {},
    meals: { B: true, A: true },
    deposits: {},
    items: { A: 1, B: 2 }
  });
  assert.equal(sigA, sigB);
});
