"use strict";

/**
 * The Q7's two cleaning preferences — the Roborock app's "Passes" (once or
 * twice) and "Route" (standard or deep) — as optional HomeKit switches.
 *
 * Wire format from python-roborock (b01_q7_code_mappings, B01Props) and Home
 * Assistant's Q7 select entities: `prop.set {"repeat_state": 0|1}` and
 * `prop.set {"clean_path_preference": 0|1}`, where ONE=0/TWO=1 and
 * BALANCED=0/DEEP=1. Both are robot-wide defaults.
 *
 * Driven through the real MQTT handler where the wire matters; the robot's
 * answers are framed with the plugin's own (symmetric) B01 cipher.
 */

jest.mock(
  "mqtt",
  () => require("../test-support/b01-robot-on-a-fake-broker").fakeMqttModule
);

const b01 = require("../roborockLib/lib/b01Q7Adapter");
const {
  createB01Robots,
  Q7_MODEL,
  Q10_MODEL,
} = require("../test-support/b01-robot-on-a-fake-broker");
const RoborockPlatform = require("../src/platform").default;
const RoborockSettingSwitchAccessory =
  require("../src/setting_switch_accessory").default;
const {
  SETTING_SWITCH_DEFINITIONS,
  SETTING_SWITCH_KIND,
  isSettingSwitchAccessory,
} = require("../src/setting_switch_accessory");
const { Q7_CLEAN_PREFERENCE_KEYS } = require("../src/types");

const Q7 = b01.B01_FAMILY.Q7;
const Q10 = b01.B01_FAMILY.Q10;
const DUID = "duid-belvedere";
const { loadSettingsPage } = require("../test-support/settings-page");

describe("the adapter speaks the Q7's own property names", () => {
  test("two passes and one pass", () => {
    expect(b01.translateOutgoing("set_clean_repeat", [1], Q7)).toEqual({
      method: "prop.set",
      params: { repeat_state: 1 },
    });
    expect(b01.translateOutgoing("set_clean_repeat", [0], Q7)).toEqual({
      method: "prop.set",
      params: { repeat_state: 0 },
    });
  });

  test("Deep+ and the standard path", () => {
    expect(b01.translateOutgoing("set_clean_path_preference", [1], Q7)).toEqual(
      { method: "prop.set", params: { clean_path_preference: 1 } }
    );
    expect(b01.translateOutgoing("set_clean_path_preference", [0], Q7)).toEqual(
      { method: "prop.set", params: { clean_path_preference: 0 } }
    );
  });

  test("a value the robot does not define is never sent", () => {
    for (const bad of [[2], [-1], [true], [], [null], ["deep"], [0.5]]) {
      expect(b01.translateOutgoing("set_clean_repeat", bad, Q7)).toBeNull();
      expect(
        b01.translateOutgoing("set_clean_path_preference", bad, Q7)
      ).toBeNull();
    }
  });

  test("a Q10 is never sent the Q7 names", () => {
    expect(b01.translateOutgoing("set_clean_repeat", [1], Q10)).toBeNull();
    expect(
      b01.translateOutgoing("set_clean_path_preference", [1], Q10)
    ).toBeNull();
  });

  test("the status read asks for both", () => {
    const request = b01.translateOutgoing("get_status", [], Q7);
    expect(request.params.property).toEqual(
      expect.arrayContaining(["repeat_state", "clean_path_preference"])
    );
  });

  test("the status answer carries them under their own names", () => {
    const v1 = b01.mapStatusToV1(
      { status: 4, quantity: 90, repeat_state: 1, clean_path_preference: 0 },
      Q7
    );
    expect(v1.clean_repeat).toBe(1);
    expect(v1.clean_path_preference).toBe(0);
  });

  test("an answer without them, or with a value outside the table, carries nothing", () => {
    expect(b01.mapStatusToV1({ status: 4 }, Q7)).not.toHaveProperty(
      "clean_repeat"
    );
    const odd = b01.mapStatusToV1(
      { status: 4, repeat_state: 3, clean_path_preference: "x" },
      Q7
    );
    expect(odd).not.toHaveProperty("clean_repeat");
    expect(odd).not.toHaveProperty("clean_path_preference");
  });
});

describe("through the real send path", () => {
  let robots;

  beforeEach(async () => {
    robots = await createB01Robots({
      robots: [
        { duid: DUID, name: "Mr. Belvedere", model: Q7_MODEL },
        { duid: "duid-q10", name: "Q10", model: Q10_MODEL },
      ],
    });
  });

  afterEach(() => {
    robots.api.clearTimersAndIntervals();
  });

  test("set_clean_repeat reaches the robot as prop.set repeat_state", async () => {
    const sent = robots.api.messageQueueHandler.sendRequest(
      DUID,
      "set_clean_repeat",
      [1]
    );
    await robots.waitForSent(DUID);
    const request = await robots.q7Answers(DUID, "ok");
    await sent;

    expect(request.method).toBe("prop.set");
    expect(request.params).toEqual({ repeat_state: 1 });
  });

  test("set_clean_path_preference reaches the robot as prop.set clean_path_preference", async () => {
    const sent = robots.api.messageQueueHandler.sendRequest(
      DUID,
      "set_clean_path_preference",
      [0]
    );
    await robots.waitForSent(DUID);
    const request = await robots.q7Answers(DUID, "ok");
    await sent;

    expect(request.method).toBe("prop.set");
    expect(request.params).toEqual({ clean_path_preference: 0 });
  });

  test("a polled answer reaches the preference reader", async () => {
    const poll = robots.api.refreshB01Status(DUID, { force: true });
    await robots.waitForSent(DUID);
    const request = await robots.q7Answers(DUID, {
      status: 4,
      quantity: 90,
      fault: 0,
      repeat_state: 1,
      clean_path_preference: 0,
    });
    await poll;

    expect(request.params.property).toEqual(
      expect.arrayContaining(["repeat_state", "clean_path_preference"])
    );
    expect(robots.api.getQ7CleanPreference(DUID, "cleanRepeat")).toBe(true);
    expect(robots.api.getQ7CleanPreference(DUID, "cleanPath")).toBe(false);
  });

  test("before any answer, the reader says it does not know", () => {
    expect(robots.api.getQ7CleanPreference(DUID, "cleanRepeat")).toBeNull();
  });

  test("only the Q7 family has the preferences", () => {
    expect(robots.api.supportsQ7CleanPreferences(DUID)).toBe(true);
    expect(robots.api.supportsQ7CleanPreferences("duid-q10")).toBe(false);
  });

  test("setQ7CleanPreference sends the wrapped value and remembers it", async () => {
    // The fake broker never runs the startup that sets this.
    jest.spyOn(robots.api, "isInited").mockReturnValue(true);
    const run = jest
      .spyOn(robots.api, "runMatterSettingCommand")
      .mockResolvedValue("ok");
    jest.spyOn(robots.api, "refreshB01Status").mockResolvedValue(null);

    await robots.api.setQ7CleanPreference(DUID, "cleanRepeat", true, {
      requestTimeoutMs: 8000,
    });
    await robots.api.setQ7CleanPreference(DUID, "cleanPath", false);

    expect(run).toHaveBeenNthCalledWith(
      1,
      DUID,
      "set_clean_repeat",
      [1],
      expect.objectContaining({ throwOnError: true, requestTimeoutMs: 8000 })
    );
    // A bare 0 would be falsy in vacuum.command and sent as no value at all.
    expect(run).toHaveBeenNthCalledWith(
      2,
      DUID,
      "set_clean_path_preference",
      [0],
      expect.objectContaining({ throwOnError: true })
    );
    expect(robots.api.getQ7CleanPreference(DUID, "cleanRepeat")).toBe(true);
    expect(robots.api.getQ7CleanPreference(DUID, "cleanPath")).toBe(false);
  });

  test("a refused write is not remembered", async () => {
    // The fake broker never runs the startup that sets this.
    jest.spyOn(robots.api, "isInited").mockReturnValue(true);
    jest
      .spyOn(robots.api, "runMatterSettingCommand")
      .mockRejectedValue(new Error("The robot refused prop.set"));

    await expect(
      robots.api.setQ7CleanPreference(DUID, "cleanRepeat", true)
    ).rejects.toThrow("refused");
    expect(robots.api.getQ7CleanPreference(DUID, "cleanRepeat")).toBeNull();
  });

  test("a write before startup has finished is refused, not recorded", async () => {
    // runMatterSettingCommand only warns and returns in this case. Recording
    // the value after it would show the switch changed while the robot never
    // heard of it.
    jest.spyOn(robots.api, "isInited").mockReturnValue(false);
    const run = jest.spyOn(robots.api, "runMatterSettingCommand");

    await expect(
      robots.api.setQ7CleanPreference(DUID, "cleanPath", true)
    ).rejects.toThrow("has not finished starting up");
    expect(run).not.toHaveBeenCalled();
    expect(robots.api.getQ7CleanPreference(DUID, "cleanPath")).toBeNull();
  });

  test("a robot known to be offline is refused at once, and nothing is sent", async () => {
    // The fake broker never runs the startup that sets this.
    jest.spyOn(robots.api, "isInited").mockReturnValue(true);
    jest.spyOn(robots.api, "onlineChecker").mockResolvedValue(false);
    const { vacuum } = require("../roborockLib/lib/vacuum");
    robots.api.vacuums[DUID] = new vacuum(robots.api, Q7_MODEL);
    const sentBefore = robots.sentTo(DUID).length;

    await expect(
      robots.api.setQ7CleanPreference(DUID, "cleanRepeat", true, {
        waitForResult: true,
      })
    ).rejects.toThrow(/offline, so the .* request was not sent/);
    expect(robots.sentTo(DUID)).toHaveLength(sentBefore);
    expect(robots.api.getQ7CleanPreference(DUID, "cleanRepeat")).toBeNull();
  });

  test("a Q10 or an unknown preference is refused before anything is sent", async () => {
    const run = jest.spyOn(robots.api, "runMatterSettingCommand");

    await expect(
      robots.api.setQ7CleanPreference("duid-q10", "cleanRepeat", true)
    ).rejects.toThrow("no Q7 cleaning preferences");
    await expect(
      robots.api.setQ7CleanPreference(DUID, "turbo", true)
    ).rejects.toThrow("Unknown Q7 cleaning preference");
    expect(run).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The HomeKit side: one accessory per robot, one switch service per setting.

class FakeCharacteristic {
  constructor() {
    this.value = null;
  }
  onGet(handler) {
    this.getHandler = handler;
    return this;
  }
  onSet(handler) {
    this.setHandler = handler;
    return this;
  }
  setValue(value) {
    this.value = value;
    return this;
  }
  removeAllListeners() {
    return this;
  }
}

class FakeService {
  constructor(name, subtype) {
    this.name = name;
    this.subtype = subtype;
    this.characteristics = new Map();
    this.optionalCharacteristics = [];
  }
  testCharacteristic(type) {
    return this.characteristics.has(type);
  }
  getCharacteristic(type) {
    if (!this.characteristics.has(type)) {
      this.characteristics.set(type, new FakeCharacteristic());
    }
    return this.characteristics.get(type);
  }
  addOptionalCharacteristic(type) {
    this.getCharacteristic(type);
  }
  setCharacteristic(type, value) {
    this.getCharacteristic(type).value = value;
    return this;
  }
  updateCharacteristic(type, value) {
    this.getCharacteristic(type).value = value;
    return this;
  }
}

class FakePlatformAccessory {
  constructor(displayName, UUID) {
    this.displayName = displayName;
    this.UUID = UUID;
    this.context = {};
    this.services = [];
  }
  getService(type) {
    return this.services.find((entry) => entry.type === type)?.service;
  }
  getServiceById(type, subtype) {
    return this.services.find(
      (entry) => entry.type === type && entry.service.subtype === subtype
    )?.service;
  }
  addService(type, name, subtype) {
    const service = new FakeService(name, subtype);
    this.services.push({ type, service });
    return service;
  }
  switchServices() {
    return this.services
      .filter((entry) => entry.type === "Switch")
      .map((entry) => entry.service);
  }
}

class FakeHapStatusError extends Error {
  constructor(status) {
    super(`HAP status ${status}`);
    this.hapStatus = status;
  }
}

function createPlatform({ config = {}, accessories = [], roborockAPI } = {}) {
  const platform = Object.create(RoborockPlatform.prototype);

  platform.platformConfig = config;
  platform.log = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  platform.accessories = accessories;
  platform.actionSwitches = new Map();
  platform.stateSensors = new Map();
  platform.settingSwitches = new Map();
  platform.matterVacuums = new Map();
  platform.registered = [];
  platform.unregistered = [];
  platform.Service = { AccessoryInformation: "Information", Switch: "Switch" };
  platform.Characteristic = {
    Manufacturer: "Manufacturer",
    Model: "Model",
    SerialNumber: "SerialNumber",
    Name: "Name",
    ConfiguredName: "ConfiguredName",
    On: "On",
  };
  platform.roborockAPI = {
    getVacuumDeviceInfo: (duid, property) =>
      property === "name" ? `Robot ${duid}` : `sn-${duid}`,
    getProductAttribute: () => "roborock.vacuum.sc05",
    supportsQ7CleanPreferences: (duid) => duid.startsWith("q7"),
    getQ7CleanPreference: jest.fn(() => null),
    setQ7CleanPreference: jest.fn(async () => undefined),
    ...roborockAPI,
  };
  platform.api = {
    hap: {
      uuid: { generate: (seed) => `uuid:${seed}` },
      HapStatusError: FakeHapStatusError,
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
    },
    platformAccessory: FakePlatformAccessory,
    registerPlatformAccessories: jest.fn((_p, _n, list) => {
      platform.registered.push(...list.map((entry) => entry.displayName));
    }),
    unregisterPlatformAccessories: jest.fn((_p, _n, list) => {
      platform.unregistered.push(...list.map((entry) => entry.displayName));
    }),
    updatePlatformAccessories: jest.fn(),
  };

  return platform;
}

const ENABLED = { enableQ7CleanPreferenceSwitches: true };

/** The On characteristic of the switch named `name` on `accessory`. */
function onOf(accessory, name) {
  const service = accessory
    .switchServices()
    .find((entry) => entry.getCharacteristic("ConfiguredName").value === name);
  if (!service) {
    throw new Error(`no switch named ${name}`);
  }
  return service.getCharacteristic("On");
}

describe("the definitions cover the key list", () => {
  test("one switch per preference, in the same order", () => {
    expect(SETTING_SWITCH_DEFINITIONS.map((entry) => entry.key)).toEqual([
      ...Q7_CLEAN_PREFERENCE_KEYS,
    ]);
  });
});

describe("the settings accessory is off until it is asked for", () => {
  test("no config publishes nothing", () => {
    const platform = createPlatform();
    platform.syncSettingSwitches([{ duid: "q7-1" }]);
    expect(platform.api.registerPlatformAccessories).not.toHaveBeenCalled();
  });

  test("enabled, a Q7 gets ONE accessory holding both switches, another robot gets none", () => {
    const platform = createPlatform({ config: ENABLED });
    platform.syncSettingSwitches([{ duid: "q7-1" }, { duid: "a144-1" }]);

    expect(platform.registered).toEqual(["Robot q7-1 Cleaning Settings"]);
    const [accessory] = platform.accessories;
    expect(isSettingSwitchAccessory(accessory)).toBe(true);
    expect(
      accessory
        .switchServices()
        .map((service) => service.getCharacteristic("ConfiguredName").value)
    ).toEqual(["Two Passes", "Deep+"]);
    // Each switch must be findable again from the cache by its subtype.
    expect(
      new Set(accessory.switchServices().map((service) => service.subtype)).size
    ).toBe(2);
  });

  test("a second sync reuses the accessory instead of adding another", () => {
    const platform = createPlatform({ config: ENABLED });
    platform.syncSettingSwitches([{ duid: "q7-1" }]);
    platform.syncSettingSwitches([{ duid: "q7-1" }]);

    expect(platform.registered).toHaveLength(1);
    expect(platform.accessories[0].switchServices()).toHaveLength(2);
  });

  test("turning the setting off takes the accessory away", () => {
    const platform = createPlatform({ config: ENABLED });
    platform.syncSettingSwitches([{ duid: "q7-1" }]);
    platform.platformConfig = {};
    platform.syncSettingSwitches([{ duid: "q7-1" }]);

    expect(platform.unregistered).toEqual(["Robot q7-1 Cleaning Settings"]);
    expect(platform.settingSwitches.size).toBe(0);
  });

  test("an empty account read (a cloud failure) does not delete it", () => {
    const platform = createPlatform({ config: ENABLED });
    platform.syncSettingSwitches([{ duid: "q7-1" }]);
    platform.syncSettingSwitches([]);

    expect(platform.unregistered).toHaveLength(0);
  });
});

describe("the switches inside it", () => {
  function createSettings({ cached, roborockAPI } = {}) {
    const platform = createPlatform({ config: ENABLED, roborockAPI });
    if (cached) {
      const accessory = new FakePlatformAccessory(
        "Robot q7-1 Cleaning Settings",
        "uuid:hap:roborock:settings:q7-1"
      );
      accessory.context = {
        duid: "q7-1",
        kind: SETTING_SWITCH_KIND,
        lastValues: cached,
      };
      platform.accessories.push(accessory);
    }
    platform.syncSettingSwitches([{ duid: "q7-1" }]);
    return {
      platform,
      accessory: platform.accessories[0],
      settings: platform.settingSwitches.get("q7-1"),
    };
  }

  test("start from the cached values, so a restart does not flip them", () => {
    const { accessory, platform } = createSettings({
      cached: { cleanRepeat: true, cleanPath: false },
    });
    expect(onOf(accessory, "Two Passes").value).toBe(true);
    expect(onOf(accessory, "Two Passes").getHandler()).toBe(true);
    expect(onOf(accessory, "Deep+").getHandler()).toBe(false);
    // A cached accessory is reused, not registered again.
    expect(platform.registered).toHaveLength(0);
  });

  test("each switch writes its own setting, and an acknowledged write is kept", async () => {
    const { platform, accessory } = createSettings();
    await onOf(accessory, "Deep+").setHandler(true);

    expect(platform.roborockAPI.setQ7CleanPreference).toHaveBeenCalledWith(
      "q7-1",
      "cleanPath",
      true,
      // Not allowOfflineCloudSend: an offline robot is refused at once.
      { waitForResult: true }
    );
    expect(onOf(accessory, "Deep+").getHandler()).toBe(true);
    expect(onOf(accessory, "Two Passes").getHandler()).toBe(false);
    expect(accessory.context.lastValues).toEqual({ cleanPath: true });
  });

  test("a refused write throws a HAP error and keeps the old value", async () => {
    const { platform, accessory } = createSettings({
      cached: { cleanRepeat: false },
      roborockAPI: {
        setQ7CleanPreference: jest.fn(async () => {
          throw new Error("timed out");
        }),
      },
    });

    await expect(
      onOf(accessory, "Two Passes").setHandler(true)
    ).rejects.toBeInstanceOf(FakeHapStatusError);
    expect(onOf(accessory, "Two Passes").getHandler()).toBe(false);
    expect(platform.log.error).toHaveBeenCalledWith(
      expect.stringMatching(/Two Passes.*timed out/)
    );
  });

  describe("while the robot takes its time", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** A robot whose answers the test gives, one per write, in order. */
    function slowRobot(cached = { cleanRepeat: false }) {
      const writes = [];
      const created = createSettings({
        cached,
        roborockAPI: {
          setQ7CleanPreference: jest.fn(
            (_duid, _key, enabled) =>
              new Promise((resolve, reject) =>
                writes.push({ enabled, resolve, reject })
              )
          ),
        },
      });
      const on = onOf(created.accessory, "Two Passes");
      return { ...created, on, writes };
    }

    /** A tap as HAP makes it: the value is stored once onSet resolves. */
    async function tap(on, value) {
      const answer = on.setHandler(value).then(() => on.setValue(value));
      await jest.advanceTimersByTimeAsync(500);
      await answer;
    }

    test("HomeKit is answered within half a second and shows the tap", async () => {
      const { on, writes } = slowRobot();
      await tap(on, true);

      expect(writes).toHaveLength(1);
      expect(on.value).toBe(true);
      expect(on.getHandler()).toBe(true);
    });

    test("a write that fails later puts the switch back and says so", async () => {
      const { on, writes, platform, accessory } = slowRobot();
      await tap(on, true);
      writes[0].reject(new Error("timed out after 10 seconds"));
      await jest.advanceTimersByTimeAsync(0);

      expect(on.value).toBe(false);
      expect(on.getHandler()).toBe(false);
      expect(accessory.context.lastValues.cleanRepeat).toBe(false);
      expect(platform.log.error).toHaveBeenCalledWith(
        expect.stringMatching(/Unable to turn .*Two Passes on: timed out/)
      );
    });

    test("a write that fails just as HomeKit is answered is still put back", async () => {
      const { on, writes } = slowRobot();
      const answer = on.setHandler(true).then(() => on.setValue(true));
      jest.advanceTimersByTime(500);
      writes[0].reject(new Error("timed out"));
      await answer;
      await jest.advanceTimersByTimeAsync(0);

      expect(on.value).toBe(false);
    });

    test("the same tap again is one write", async () => {
      const { on, writes } = slowRobot();
      await tap(on, true);
      await tap(on, true);

      expect(writes).toHaveLength(1);
    });

    test("the last of several taps wins, and one it replaced is never sent", async () => {
      const { on, writes } = slowRobot();
      await tap(on, true);
      await tap(on, false);
      await tap(on, true);
      await tap(on, false);
      expect(writes.map((write) => write.enabled)).toEqual([true]);

      writes[0].resolve();
      await jest.advanceTimersByTimeAsync(0);
      // Acknowledged, but the user has moved on: no flicker back to it.
      expect(on.value).toBe(false);
      expect(writes.map((write) => write.enabled)).toEqual([true, false]);

      writes[1].resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(on.value).toBe(false);
      expect(on.getHandler()).toBe(false);
    });

    test("a status read during the write does not flip the switch back", async () => {
      const { on, writes, settings } = slowRobot({ cleanRepeat: true });
      await tap(on, false);
      settings.refresh("cleanRepeat", true);
      expect(on.value).toBe(false);

      writes[0].resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(on.value).toBe(false);
    });

    test("nothing is left running after shutdown", async () => {
      const { on, writes, settings } = slowRobot();
      await tap(on, true);
      settings.dispose();
      writes[0].reject(new Error("closed"));
      await jest.advanceTimersByTimeAsync(0);

      expect(jest.getTimerCount()).toBe(0);
    });
  });

  test("the log says what on means, and does not say it for off", async () => {
    const { platform, accessory } = createSettings();
    const on = onOf(accessory, "Deep+");
    await on.setHandler(true);
    await on.setHandler(false);

    const lines = platform.log.info.mock.calls.map(([line]) => line);
    expect(lines).toContainEqual(
      expect.stringMatching(/Deep\+ turned on, for every clean until/)
    );
    expect(lines).toContainEqual(expect.stringMatching(/Deep\+ turned off\.$/));
  });

  test("a tap before the robot is set up is refused", async () => {
    const { platform, accessory } = createSettings();
    platform.roborockAPI.supportsQ7CleanPreferences = () => false;

    await expect(
      onOf(accessory, "Deep+").setHandler(true)
    ).rejects.toBeInstanceOf(FakeHapStatusError);
    expect(platform.roborockAPI.setQ7CleanPreference).not.toHaveBeenCalled();
  });

  test("a change made in the Roborock app arrives through refresh", () => {
    const { accessory, settings } = createSettings({
      cached: { cleanRepeat: false },
    });
    settings.refresh("cleanRepeat", true);
    expect(onOf(accessory, "Two Passes").value).toBe(true);
    expect(accessory.context.lastValues.cleanRepeat).toBe(true);

    // "Not reported yet" changes nothing.
    settings.refresh("cleanRepeat", null);
    expect(onOf(accessory, "Two Passes").value).toBe(true);
  });

  // HAP-NodeJS 2.3's checkName, copied: a Name must start and end with a
  // letter or number. "Deep+" fails it and was warned about on every startup.
  const HOMEKIT_NAME =
    /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]*[\p{L}\p{N}])?$/u;

  test("every switch's HAP Name follows HomeKit's naming rule, and Home still shows Deep+", () => {
    const { accessory } = createSettings();
    for (const service of accessory.switchServices()) {
      expect(service.name).toMatch(HOMEKIT_NAME);
      expect(service.displayName).toMatch(HOMEKIT_NAME);
      expect(service.getCharacteristic("Name").value).toMatch(HOMEKIT_NAME);
    }
    const deep = accessory
      .switchServices()
      .find((entry) => entry.subtype.endsWith("cleanPath"));
    expect(deep.getCharacteristic("Name").value).toBe("Deep Plus");
    expect(deep.getCharacteristic("ConfiguredName").value).toBe("Deep+");
  });

  test("a name the user chose in Home is kept", () => {
    const platform = createPlatform({ config: ENABLED });
    platform.syncSettingSwitches([{ duid: "q7-1" }]);
    const accessory = platform.accessories[0];
    const service = accessory
      .switchServices()
      .find((entry) => entry.subtype.endsWith("cleanPath"));
    service.getCharacteristic("ConfiguredName").value = "Fine Lines";

    platform.settingSwitches.get("q7-1").configureAccessory();

    expect(service.getCharacteristic("ConfiguredName").value).toBe(
      "Fine Lines"
    );
  });

  test("the platform refresh reads each of the robot's preferences", () => {
    const { accessory } = createSettings({
      roborockAPI: {
        getQ7CleanPreference: jest.fn((_duid, key) => key === "cleanPath"),
      },
    });

    expect(onOf(accessory, "Two Passes").value).toBe(false);
    expect(onOf(accessory, "Deep+").value).toBe(true);
  });
});

describe("the checkbox on the settings page", () => {
  const box = "enable-q7-clean-preference-switches";

  test("is off by default, and Save writes it", async () => {
    const page = loadSettingsPage({ email: "owner@example.com" });
    await page.run("loadConfig()");
    expect(page.element(box).checked).toBe(false);

    page.element(box).checked = true;
    expect(await page.run("describeEnabledMatterFeatures()")).toMatch(
      /WARNING: the settings form has unsaved changes/
    );

    await page.run("saveCredentials(true)");
    expect(page.savedConfig().enableQ7CleanPreferenceSwitches).toBe(true);
    expect(await page.run("describeEnabledMatterFeatures()")).toMatch(
      /q7CleanPreferenceSwitches(?!.*WARNING)/
    );
  });

  test("a saved choice is shown, with the pairing steps the accessory needs", async () => {
    const page = loadSettingsPage({
      email: "owner@example.com",
      enableQ7CleanPreferenceSwitches: true,
    });
    await page.run("loadConfig()");

    expect(page.element(box).checked).toBe(true);
    expect(
      page.element("homekit-switch-pairing").classList.contains("hidden")
    ).toBe(false);
  });

  test("an implicit save does not write it", async () => {
    const page = loadSettingsPage({ email: "owner@example.com" });
    await page.run("loadConfig()");

    page.element(box).checked = true;
    await page.run("autoSave()");
    // autoSave does not wait for its save; let it land.
    await new Promise((resolve) => setImmediate(resolve));

    expect(page.savedConfig()?.enableQ7CleanPreferenceSwitches).toBeUndefined();
  });
});
