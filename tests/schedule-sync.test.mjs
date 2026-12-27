import test from "node:test";
import assert from "node:assert/strict";
import { loadDataEnv } from "./helpers/dom-env.mjs";
import {
  getDefaultScheduleSnapshot,
  normalizeScheduleData,
  applyScheduleOverrides
} from "../js/schedule-sync.js";

const { window, HOURS, SPECIAL_HOURS, ANNOUNCEMENT } = loadDataEnv();

test.afterEach(() => {
  applyScheduleOverrides(null);
});

test("default weekly HOURS follow Mon-Thu 20:30, Fri-Sat 21:30, and Sunday closed", () => {
  const defaults = getDefaultScheduleSnapshot();
  assert.equal(defaults.hours.length, 7);
  assert.equal(defaults.hours[0].open, null);
  assert.equal(defaults.hours[0].close, null);
  for (const dayIdx of [1, 2, 3, 4]) {
    assert.equal(defaults.hours[dayIdx].orderClose, "20:30");
  }
  for (const dayIdx of [5, 6]) {
    assert.equal(defaults.hours[dayIdx].orderClose, "21:30");
  }
});

test("normalizeScheduleData rejects invalid times/dates, caps specialHours at 40, and bounds announcement fields", () => {
  const longTitle = "T".repeat(120);
  const longText = "X".repeat(420);
  const manySpecial = Array.from({ length: 45 }, (_, i) => ({
    from: "2026-12-01",
    to: "2026-12-02",
    open: null,
    close: null,
    note: `Den ${i}`
  }));

  const normalized = normalizeScheduleData({
    hours: [
      { day: "Nedeľa", open: "25:00", close: "22:00", orderClose: "21:00" },
      { day: "Pondelok", open: "18:00", close: "12:00", orderClose: "13:00" },
      { day: "Utorok", open: "11:00", close: "21:00", orderClose: "23:00" },
      { day: "Streda", open: "11:00", close: "21:00", orderClose: "20:30" },
      { day: "Štvrtok", open: "11:00", close: "21:00", orderClose: "20:30" },
      { day: "Piatok", open: "11:00", close: "22:00", orderClose: "21:30" },
      { day: "Sobota", open: "11:00", close: "22:00", orderClose: "21:30" }
    ],
    specialHours: [
      { from: "2026-02-30", to: "2026-02-30", open: null, close: null, note: "Invalid date" },
      { from: "2026-12-24", to: "2026-12-20", open: null, close: null, note: "Reversed range" },
      ...manySpecial
    ],
    announcement: {
      enabled: 1,
      type: "invalid-type",
      title: longTitle,
      text: longText,
      from: "2026-12-24",
      to: "2026-12-20",
      closable: 0
    }
  });

  // Invalid Sunday time & reversed Monday hours collapse to closed
  assert.equal(normalized.hours[0].open, null);
  assert.equal(normalized.hours[1].open, null);
  // Tuesday orderClose beyond closing is discarded
  assert.equal(normalized.hours[2].open, "11:00");
  assert.equal(normalized.hours[2].close, "21:00");
  assert.equal(normalized.hours[2].orderClose, null);
  assert.equal(normalized.hours[3].orderClose, "20:30");

  // Invalid calendar date dropped, reversed range clamped to from, total capped at 40
  assert.equal(normalized.specialHours.length, 40);
  assert.equal(normalized.specialHours[0].from, "2026-12-24");
  assert.equal(normalized.specialHours[0].to, "2026-12-24");

  // Announcement sanitized
  assert.equal(normalized.announcement.enabled, true);
  assert.equal(normalized.announcement.type, "info");
  assert.equal(normalized.announcement.title.length, 80);
  assert.equal(normalized.announcement.text.length, 300);
  assert.equal(normalized.announcement.from, "2026-12-24");
  assert.equal(normalized.announcement.to, "");
  assert.equal(normalized.announcement.closable, false);
});

test("applyScheduleOverrides updates globals, dispatches event, and restores defaults on null", () => {
  const defaults = getDefaultScheduleSnapshot();
  let seenEvent = null;
  const listener = (ev) => {
    seenEvent = ev.detail;
  };
  window.addEventListener("jacks:schedule-updated", listener);

  try {
    applyScheduleOverrides({
      announcement: {
        enabled: true,
        type: "warning",
        title: "Skratena doba",
        text: "Dnes do 18:00",
        from: "2026-12-31",
        to: "2026-12-31",
        closable: false
      },
      specialHours: [
        { from: "2026-12-31", to: "2026-12-31", open: "11:00", close: "18:00", note: "Silvester" }
      ]
    });

    assert.equal(ANNOUNCEMENT.enabled, true);
    assert.equal(ANNOUNCEMENT.type, "warning");
    assert.equal(ANNOUNCEMENT.closable, false);
    assert.equal(SPECIAL_HOURS.length, 1);
    assert.equal(SPECIAL_HOURS[0].open, "11:00");
    assert.ok(seenEvent);
    assert.equal(seenEvent.announcement.title, "Skratena doba");

    applyScheduleOverrides(null);
    assert.equal(ANNOUNCEMENT.enabled, defaults.announcement.enabled);
    assert.equal(HOURS[1].orderClose, defaults.hours[1].orderClose);
    assert.equal(SPECIAL_HOURS.length, defaults.specialHours.length);
  } finally {
    window.removeEventListener("jacks:schedule-updated", listener);
  }
});
