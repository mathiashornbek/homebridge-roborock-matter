"use strict";

/**
 * Roborock's broker stops answering a connection about 3 h 10 min after it was
 * made, while the link still looks up (#24, #27, #66). Renewing the connection
 * at three hours removed that on every setup that tried the opt-in in
 * 3.43.0-beta.1, so it is on unless someone turned it off.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const RoborockPlatform = require("../src/platform").default;
const { loadSettingsPage } = require("../test-support/settings-page");
const schema = require("../config.schema.json").schema.properties;

const OPTIONS = ["enableMqttSessionRecovery", "enableMqttPreventiveRefresh"];
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function platformWith(config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mqtt-default-"));
  roots.push(root);
  return new RoborockPlatform(
    { debug() {}, info() {}, warn() {}, error() {} },
    {
      platform: "RoborockVacuumPlatform",
      name: "Roborock",
      email: "someone@example.com",
      ...config,
    },
    {
      hap: { Service: {}, Characteristic: {}, uuid: { generate: (id) => id } },
      user: { storagePath: () => root },
      on() {},
    }
  );
}

const inUse = (config) => {
  const recovery =
    platformWith(config).roborockAPI.rr_mqtt_connector.recovery?.snapshot();
  return [
    recovery?.enabled === true,
    recovery?.preventiveRefreshEnabled === true,
  ];
};

test.each([
  ["nothing saved", {}, [true, true]],
  ["saved on", { [OPTIONS[0]]: true, [OPTIONS[1]]: true }, [true, true]],
  ["renewal turned off", { [OPTIONS[1]]: false }, [true, false]],
  ["both turned off", { [OPTIONS[0]]: false }, [false, false]],
])("%s", async (_name, config, expected) => {
  expect(inUse(config)).toEqual(expected);

  // The settings page and the schema say the same as what runs.
  const page = loadSettingsPage({ email: "someone@example.com", ...config });
  await page.run("loadConfig()");
  for (const option of OPTIONS) {
    expect(page.element(option).checked).toBe(config[option] !== false);
    expect(schema[option].default).toBe(true);
  }
});
