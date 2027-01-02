/* =====================================================================
   OZNAM NA ZAČIATKU STRÁNKY (sviatky, zmena otváracej doby, akcia…)
   ---------------------------------------------------------------------
   enabled : true  = oznam sa zobrazí, false = oznam je skrytý
   type    : "info" (oranžový) | "warning" (žltý) | "closed" (červený + prepne stav webu na Zatvorené)
   title   : krátky nadpis (môže byť prázdny "")
   text    : text oznamu
   from/to : voliteľné, formát "RRRR-MM-DD" – oznam sa zobrazí len v tomto
             období (nechaj "" ak nechceš obmedzenie)
   closable: true = návštevník môže oznam zavrieť krížikom
   ===================================================================== */
const ANNOUNCEMENT = {
  enabled: false,
  type: "info",
  title: "Oznam",
  text: "Online objednávky momentálne ešte nie sú spustené",
  from: "",
  to: "",
  closable: false
};

/* =====================================================================
   ZMENENÁ OTVÁRACIA DOBA NA KONKRÉTNE DÁTUMY (sviatky, dovolenka…)
   ---------------------------------------------------------------------
   Zmeny sa v tabuľke „Otváracia doba“ automaticky zobrazia dopredu
   počas celého týždňa (Pondelok – Nedeľa), do ktorého dátum spadá,
   a riadi sa nimi aj stav „Práve otvorené / Zatvorené“.

   Možnosti zápisu:
   - Jeden deň : { date: "RRRR-MM-DD", open: null, close: null, note: "Zatvorené" }
   - Rozsah dní: { from: "RRRR-MM-DD", to: "RRRR-MM-DD", open: null, close: null, note: "Zatvorené" }
   - Zmenený čas: { date: "RRRR-MM-DD", open: "12:00", close: "18:00", note: "" }
   ===================================================================== */
const SPECIAL_HOURS = [
  { from: "2026-11-17", to: "2026-11-17", open: null, close: null, note: "Zatvorené" }
];

/* =====================================================================
   ALERGÉNY (14 hlavných alergénov podľa nariadenia EÚ č. 1169/2011)
   ---------------------------------------------------------------------
   Pri každej položke menu pridaj pole `al` s číslami alergénov, napr.:
     { name: "Oklahoma", price: 10.5, desc: "...", al: [1, 3, 7, 10] }
   Čísla sa zobrazia pri jedle ako „Alergény: 1, 3, 7, 10“.
   Položky bez poľa `al` nezobrazia nič – vypĺňaj ho podľa receptúr
   a údajov od dodávateľov (žemľa, omáčky, syry, obaly, olej…).
   ===================================================================== */

const SHOW_ALLERGENS = true; // true = zobraziť alergény na stránke, false = dočasne skryť
const ORDER_TEST_MODE = false; // true = zobrazí v košíku oznam o testovacej prevádzke, false = skryť pri ostrom spustení
const ORDER_CUTOFF_MIN = 15; // o koľko minút pred koncom otváracej doby sa automaticky vypnú online objednávky
const CHRISTMAS_THEME = false; // true = zapnúť vianočný vzhľad webu, false = bežný vzhľad

const ALLERGEN_LIST = {
  1: "Obilniny obsahujúce lepok (pšenica, raž, jačmeň, ovos)",
  2: "Kôrovce",
  3: "Vajcia",
  4: "Ryby",
  5: "Arašidy",
  6: "Sójové zrná (sója)",
  7: "Mlieko (vrátane laktózy)",
  8: "Orechy (mandle, lieskové, vlašské, kešu, pekanové, para, pistácie, makadamové)",
  9: "Zeler",
  10: "Horčica",
  11: "Sezamové semená",
  12: "Oxid siričitý a siričitany",
  13: "Vlčí bôb",
  14: "Mäkkýše"
};
const ALLERGEN_NOTE =
  "Jedlá pripravujeme v kuchyni, kde sa spracúvajú všetky uvedené alergény, preto nevieme úplne vylúčiť stopové množstvá. " +
  "Ak máte alergiu alebo intoleranciu, upozornite nás pri objednávke na 0951 473 213.";

/* úpravy cien/položiek rob len tu. */
const MENU = {
  burger: {
    title: "Burgre",
    note: "100% hovädzie mäso KRAVA & CO · domáce omáčky · domáce žemle",
    menuExtra: 3.0,
    menuInfo: "Burger menu = burger + 160 g crispers hranolky, 3 ks cibuľové krúžky a omáčka",
    menuSauces: [
      "Kečup",
      "Tatárska omáčka",
      "BBQ",
      "Domáca cesnaková",
      "Domáca horčicovo-medová",
      "Majonéza",
      "Brusnicová",
      "Chilli",
      "Sweet chilli",
      "Bez omáčky"
    ],
    items: [
      { name: "Tennessee", price: 9.5, tag: "Vegetariánsky", al: [1, 3, 7, 10, 11], desc: "Domáca žemľa, domáca BBQ omáčka, poľníček, 120 g grilovaný hermelín, brusnicová omáčka, volské oko, rukola, majonéza" },
      { name: "Florida", price: 10.0, al: [1, 7, 11], desc: "Domáca žemľa, domáca horčicovo-medová omáčka, lolo šalát, domáca karamelizovaná červená cibuľa, paradajka, 150 g marinovaný kurací steak, cheddar, rukola, grilovaný ananás", tag: "Kuracie" },
      { name: "Oklahoma", price: 10.5, al: [1, 7, 11], desc: "Domáca žemľa, sriracha mayo, ľadový šalát, červená cibuľa, 160 g mleté hovädzie mäso, cheddar, slaninka" },
      { name: "New York", price: 10.5, al: [1, 7, 10, 11], desc: "Domáca žemľa, domáca BBQ omáčka, lolo šalát, 160 g mleté hovädzie KRAVA&CO, cheddar, paradajka, kyslá uhorka, rukola, domáca horčicovo-medová mayo" },
      { name: "Alabama", price: 10.5, al: [1, 3, 7, 10, 11], desc: "Domáca žemľa, domáca BBQ omáčka, poľníček, avokádo, paradajka, karamelizovaná červená cibuľa, 160 g mleté hovädzie KRAVA&CO, cheddar, volské oko, domáca slanina, majonéza" },
      { name: "Kentucky", price: 10.5, al: [1, 7, 10, 11], desc: "Domáca žemľa, domáca BBQ omáčka, lolo šalát, paradajka, kyslá uhorka, čerstvá červená cibuľa, 160 g mleté hovädzie KRAVA&CO, cheddar, domáca slanina, rukola, majonéza" },
      { name: "Texas", price: 10.5, al: [1, 7, 11], desc: "Domáca žemľa, chilli omáčka, lolo šalát, tortilla chips, paradajka, kyslá uhorka, čerstvá červená cibuľa, jalapeños, 160 g mleté hovädzie KRAVA&CO, cheddar, domáca slanina, rukola, majonéza", tag: "Pikantný" },
      { name: "Kansas", price: 10.5, al: [1, 7, 11], desc: "Domáca žemľa, domáca horčicovo-medová omáčka, poľníček, domáca slanina, 160 g mleté hovädzie KRAVA&CO, cheddar, domáca karamelizovaná červená cibuľa, nakladané kukuričky" },
      { name: "Ohio", price: 10.5, al: [1, 7, 11], desc: "Domáca žemľa, cesnaková omáčka, rukola, 2× domáca slanina, 160 g mleté hovädzie KRAVA&CO, cheddar, brusnicová omáčka, hranolky" },
      { name: "Jack Daniel´s", price: 10.5, al: [1, 3, 7, 10, 11], desc: "Domáca žemľa, poľníček, 160 g mleté hovädzie KRAVA&CO, cheddar, domáca karamelizovaná červená cibuľka, volské oko, domáca slanina, rukola, originál BBQ omáčka JACK DANIELS" },
      { name: "Nevada", price: 14.0, al: [1, 3, 7, 10, 11], desc: "Domáca žemľa, domáca BBQ omáčka, lolo šalát, 2× 160 g mleté hovädzie KRAVA&CO, 2× cheddar, 4× domáca slanina, volské oko, majonéza", tag: "Double" },
      { name: "Vermont", price: 14.0, al: [1, 7, 11], desc: "Domáca žemľa, domáca cesnaková omáčka, lolo šalát, 160 g mleté hovädzie KRAVA&CO, cheddar, 4× domáca slanina, grilovaný hermelín, brusnicová omáčka, majonéza", tag: "Double" }
    ],
    footer: "Omáčky na výber: BBQ, horčicovo-medová, čili, sweet čili, cesnaková, majonéza, brusnicová, kečup, tatárska"
  },

  pizza: {
    title: "Pizza",
    note: "Pizza 36 cm · možnosť smotanového základu · pizze pol na pol nerobíme · výhradne živočíšny syr",
    items: [
      { name: "Margharita", price: 9.9, al: [1, 7], desc: "tomat, oregáno, syr, mozzarella, cesnakové okraje (700 g)" },
      { name: "Kukuricová", price: 9.9, al: [1, 7], desc: "tomat, oregáno, šunka, kukurica, syr, cesnakové okraje (740 g)" },
      { name: "Hawai", price: 9.9, al: [1, 7], desc: "tomat, oregáno, šunka, ananás, syr, cesnakové okraje (740 g)" },
      { name: "Funghi", price: 9.9, al: [1, 7], desc: "tomat, oregáno, šunka, čerstvé šampióny, syr, cesnakové okraje (720 g)" },
      { name: "Olivová", price: 9.9, al: [1, 7], desc: "tomat, oregáno, šunka, zelené olivy, syr, cesnakové okraje (730 g)" },
      { name: "Brokolicová", price: 9.9, al: [1, 7], desc: "tomat, oregáno, šunka, brokolica, syr, cesnakové okraje (740 g)" },
      { name: "Gazdovská", price: 10.9, al: [1, 3, 7], desc: "tomat, oregáno, saláma, klobása, slanina, cibuľa, vajíčko, feferóny, syr, cesnakové okraje (930 g)" },
      { name: "Sedliacka", price: 10.9, al: [1, 7], desc: "tomat, oregáno, klobása, feferóny, kuracie mäso, syr, mozzarella, cesnakové okraje (890 g)" },
      { name: "Hawai II", price: 10.9, al: [1, 7], desc: "tomat, oregáno, šunka, saláma, ananás, syr, niva, cesnakové okraje (920 g)" },
      { name: "Talianska", price: 10.9, al: [1, 7], desc: "tomat, oregáno, saláma, zelené olivy, paradajky, syr, cesnakové okraje (890 g)" },
      { name: "Mexická", price: 10.9, al: [1, 7], desc: "tomat, oregáno, klobása, jalapeños, kukurica, fazuľa, cibuľa, syr, cesnakové okraje (900 g)", tag: "Pikantná" },
      { name: "Quattro formaggi", price: 10.9, al: [1, 7], desc: "tomat, oregáno, syr, mozzarella, niva, hermelín, cesnakové okraje (820 g)" },
      { name: "Kuracia", price: 10.9, al: [1, 7], desc: "tomat, oregáno, šunka, kukurica, kuracie mäso, brokolica, syr, cesnakové okraje (850 g)" },
      { name: "Labužnícka", price: 10.9, al: [1, 7], desc: "tomat, oregáno, šunka, 8× slanina, niva, syr, cesnakové okraje (800 g)" },
      { name: "Pikant", price: 10.9, al: [1, 7], desc: "tomat, oregáno, pikantná saláma, cibuľa, feferóny, syr, mozzarella, cesnakové okraje (830 g)", tag: "Pikantná" },
      { name: "R'spécial", price: 11.9, al: [1, 7], desc: "tomat, oregáno, prosciutto, čerstvé šampióny, cherry paradajky, zelené olivy, mokrá mozzarella, rukola, cesnakové okraje (680 g)" },
      { name: "Delikates", price: 11.9, al: [1, 7], desc: "tomat, oregáno, saláma, klobása, slanina, paradajky, zelené olivy, čerstvé šampióny, syr, cesnakové okraje (940 g)" },
      { name: "Sweetchilli", price: 11.9, al: [1, 7], desc: "tomat, oregáno, eidam, pikantná saláma, ananás, niva, červená cibuľa, chilli nite, cesnakové okraje (890 g)", tag: "Pikantná" },
      { name: "Carbonara", price: 11.9, al: [1, 3, 7], desc: "smotanový základ, oregáno, šunka, 2× vajíčko, 8× slanina, eidam, parmezán, cesnakové okraje (720 g)" },
      { name: "Kráľovská", price: 11.9, al: [1, 7], desc: "tomat, oregáno, šunka, klobása, šampióny, zelené olivy, niva, jalapeño papričky, fazuľa, syr, cesnakové okraje (880 g)", tag: "Pikantná" },
      { name: "Prominent", price: 11.9, al: [1, 7], desc: "tomat, oregáno, pikantná saláma, eidam, jalapeño, gorgonzola, karamelizovaná cibuľa, rukola, cesnakové okraje (820 g)", tag: "Pikantná" }
    ]
  },

  minutky: {
    title: "Minútky",
    items: [
      { name: "Kuracie nugetky", price: 3.5, desc: "5 ks" },
      { name: "Kuracie krídielka pikantné chrumkavé", price: 5.5, desc: "5 ks", tag: "Pikantné" },
      { name: "Kuracie stripsy v kukuričných lupienkoch", price: 6.0, desc: "5 ks" },
      { name: "Vyprážaný syr", price: 6.0, desc: "125 g, 200 g hranolky, tatárska omáčka / kečup 30 g" },
      { name: "Vyprážaný kurací rezeň", price: 6.5, desc: "125 g, 200 g hranolky, tatárska omáčka / kečup 30 g" },
      { name: "Grilovaný hermelín s brusnicovou omáčkou", price: 6.5, desc: "120 g hermelín, 200 g hranolky, 50 g brusnicová omáčka" }
    ]
  },

  napoje: {
    title: "Nápoje",
    items: [
      { name: "Coca-Cola", price: 2.0, deposit: 0.15, desc: "PET 0,5 l · záloha za obal +0,15 €" },
      { name: "Fanta", price: 2.0, deposit: 0.15, desc: "PET 0,5 l · záloha za obal +0,15 €" },
      { name: "Sprite", price: 2.0, deposit: 0.15, desc: "PET 0,5 l · záloha za obal +0,15 €" },
      { name: "Pilsner Urquell", price: 3.0, deposit: 0.13, al: [1], desc: "sklo 0,5 l · alkoholický nápoj · záloha za fľašu +0,13 €", tag: "18+" }
    ]
  },

  prilohy: {
    title: "Prílohy a omáčky",
    groups: [
      {
        name: "Hranolky a smažené prílohy",
        items: [
          { name: "Hranolky", price: 3.0, desc: "250 g" },
          { name: "Crispers", price: 3.0, desc: "250 g" },
          { name: "Batatové hranolky", price: 4.5, desc: "250 g" },
          { name: "Cibuľové krúžky", price: 4.0, desc: "10 ks" }
        ]
      },
      // Prílohy s addon: true sa dajú pridať priamo na burger a/alebo pizzu podľa poľa `for`
      {
        name: "Mäso a údeniny",
        addon: true,
        items: [
          { name: "Hovädzie mäso", price: 3.5, desc: "160 g", for: ["burger"] },
          { name: "Kuracie mäso", price: 3.0, desc: "150 g", for: ["burger"] },
          { name: "Kuracie mäso", price: 1.5, desc: "80 g", for: ["pizza"] },
          { name: "Slanina", price: 1.0, desc: "50 g", for: ["burger", "pizza"] },
          { name: "Šunka", price: 1.0, desc: "50 g", for: ["pizza"] },
          { name: "Saláma", price: 1.0, desc: "50 g", for: ["pizza"] },
          { name: "Pikantná saláma", price: 2.0, desc: "50 g", for: ["pizza"] },
          { name: "Klobása", price: 1.0, desc: "50 g", for: ["pizza"] },
          { name: "Prosciutto", price: 1.0, desc: "25 g", for: ["burger", "pizza"] }
        ]
      },
      {
        name: "Syry",
        addon: true,
        items: [
          { name: "Cheddar", price: 0.5, desc: "1 plátok", for: ["burger"] },
          { name: "Eidam", price: 1.5, desc: "50 g", for: ["pizza"] },
          { name: "Hermelín", price: 1.5, desc: "50 g", for: ["pizza"] },
          { name: "Grilovaný hermelín", price: 3.0, desc: "120 g", for: ["burger"] },
          { name: "Mozzarella", price: 1.5, desc: "50 g", for: ["pizza"] },
          { name: "Niva", price: 1.5, desc: "50 g", for: ["pizza"] }
        ]
      },
      {
        name: "Zelenina, ovocie a vajíčko",
        addon: true,
        items: [
          { name: "Karamelizovaná cibuľka", price: 2.0, desc: "80 g", for: ["burger", "pizza"] },
          { name: "Cibuľa", price: 1.0, desc: "50 g", for: ["burger", "pizza"] },
          { name: "Paradajky", price: 1.0, desc: "50 g", for: ["burger", "pizza"] },
          { name: "Šampióny", price: 1.0, desc: "50 g", for: ["burger", "pizza"] },
          { name: "Kukurica", price: 1.0, desc: "50 g", for: ["pizza"] },
          { name: "Brokolica", price: 1.0, desc: "50 g", for: ["pizza"] },
          { name: "Olivy", price: 1.0, desc: "50 g", for: ["pizza"] },
          { name: "Feferóny", price: 1.0, desc: "50 g", for: ["burger", "pizza"] },
          { name: "Chilli nite", price: 2.0, desc: "10 g", for: ["pizza"] },
          { name: "Kyslé uhorky", price: 1.0, desc: "50 g", for: ["burger"] },
          { name: "Avokádo", price: 1.0, desc: "30 g", for: ["burger"] },
          { name: "Ananás", price: 1.0, desc: "50 g", for: ["burger", "pizza"] },
          { name: "Volské oko", price: 1.0, desc: "1 ks", for: ["burger"] },
          { name: "Vajíčko", price: 1.0, desc: "1 ks", for: ["pizza"] }
        ]
      },
      {
        name: "Omáčky",
        items: [
          { name: "BBQ", price: 2.0, desc: "50 g" },
          { name: "Brusnicová", price: 2.0, desc: "50 g" },
          { name: "Chilli", price: 2.0, desc: "50 g" },
          { name: "Sweet chilli", price: 2.0, desc: "50 g" },
          { name: "Domáca cesnaková", price: 2.0, desc: "50 g" },
          { name: "Domáca horčicovo-medová", price: 2.0, desc: "50 g" },
          { name: "Majonéza", price: 2.0, desc: "50 g" },
          { name: "Kečup", price: 1.0, desc: "30 g" },
          { name: "Tatárska omáčka", price: 1.0, desc: "30 g" }
        ]
      },
      {
        name: "Ostatné",
        items: [
          { name: "Príbor so servítkou", price: 0.5, desc: "hygienicky balené, 1 ks" }
        ]
      }
    ]
  }
};

const HOURS = [
  // index = Date.getDay(): 0 = nedeľa
  { day: "Nedeľa", open: null, close: null, orderClose: null },
  { day: "Pondelok", open: "15:00", close: "20:45", orderClose: "20:30" },
  { day: "Utorok", open: "15:00", close: "20:45", orderClose: "20:30" },
  { day: "Streda", open: "11:00", close: "20:45", orderClose: "20:30" },
  { day: "Štvrtok", open: "11:00", close: "20:45", orderClose: "20:30" },
  { day: "Piatok", open: "11:00", close: "21:30", orderClose: "21:30" },
  { day: "Sobota", open: "12:00", close: "21:30", orderClose: "21:30" }
];

const DELIVERY = [
  { fee: 0, minMeals: 1, freeFromMeals: 1, label: "Zadarmo", places: "Vranov, Čemerné, Čičava, Nižný Kručov, Komárany", cond: "pri minimálne 1 jedle" },
  { fee: 4, minMeals: 1, freeFromMeals: 3, label: "4,00 €", places: "Hencovce, Merník, Vechec, Čakľov, Jastrabie, Lomnica, Majerovce", cond: "pri objednávke 3 jedál zdarma" },
  { fee: 6, minMeals: 1, freeFromMeals: 4, label: "6,00 €", places: "Michalok, Sedliská, Sačurov, Kamenná Poruba, Nižný Hrabovec, Soľ", cond: "pri objednávke 4 jedál zdarma" },
  { fee: 8, minMeals: 1, freeFromMeals: 5, label: "8,00 €", places: "Vyšný Kazimír, Ondavské Matiašovce, Tovarné, Kladzany, Kučín, Poša, Rudľov, Jusková Voľa", cond: "pri objednávke 5 jedál zdarma" }
];
