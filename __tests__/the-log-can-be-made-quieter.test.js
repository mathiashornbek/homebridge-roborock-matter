"use strict";

/** #56: an option for how much the plugin writes in the log. */

const RoborockPlatformLogger = require("../src/logger").default;
const { LOG_LEVELS } = require("../src/logger");
const { loadSettingsPage } = require("../test-support/settings-page");
const schema = require("../config.schema.json").schema.properties;

/** What Homebridge's logger is given for one line of each kind. */
function written(debugMode, logLevel) {
  const lines = [];
  const homebridge = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((kind) => [
      kind,
      (message) => lines.push(`${message} as ${kind}`),
    ])
  );
  const log = new RoborockPlatformLogger(homebridge, debugMode, logLevel);
  for (const kind of ["debug", "info", "warn", "error"]) {
    log[kind](kind);
  }
  return lines;
}

const EVERYTHING = ["info as info", "warn as warn", "error as error"];

test.each([
  ["not set", undefined, EVERYTHING],
  ["info", "info", EVERYTHING],
  ["a value nobody knows hides nothing", "silent", EVERYTHING],
  ["warn", "warn", ["info as debug", "warn as warn", "error as error"]],
  ["error", "error", ["info as debug", "warn as debug", "error as error"]],
])("%s", (_name, level, expected) => {
  expect(written(false, level)).toEqual(expected);
  // Debug mode is for finding a problem, so it shows everything.
  expect(written(true, level)).toEqual(["debug as debug", ...EVERYTHING]);
});

test("the settings page and the schema offer the same levels, and the page saves its own", async () => {
  expect(schema.logLevel.oneOf.map((entry) => entry.enum[0])).toEqual([
    ...LOG_LEVELS,
  ]);
  expect(schema.logLevel.default).toBe("info");

  const page = loadSettingsPage({ email: "a@b.c" });
  await page.run("loadConfig()");
  expect(page.element("log-level").value).toBe("info");
  page.element("log-level").value = "warn";
  await page.run("saveCredentials(false, { only: AUTO_SAVED_FIELDS })");
  expect(page.savedConfig().logLevel).toBe("warn");
});
