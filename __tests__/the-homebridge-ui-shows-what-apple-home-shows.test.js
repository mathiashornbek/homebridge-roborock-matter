"use strict";

/**
 * The Homebridge UI reads a robot from accessory.clusters, which Homebridge
 * updates when a plugin writes. After a restart the Matter store holds the
 * robot's mode from before, so there is nothing to write, and the UI went on
 * showing the mode the robot was registered with.
 */

const {
  createRealApiVacuum,
  disposeRealApiVacuums,
} = require("../test-support/real-api-matter-vacuum");

afterEach(disposeRealApiVacuums);

test("a mode the store already holds is shown in the Homebridge UI too", async () => {
  const robot = await createRealApiVacuum({
    homeData: { state: 8, battery: 100, fan_power: 102, charge_status: 1 },
    persistedMatterState: { rvcCleanMode: { currentMode: 6 } },
  });
  // As registered, before the robot has said anything.
  robot.accessory.clusters.rvcCleanMode.currentMode = 0;

  await robot.localReply({
    msg_ver: 2,
    state: 8,
    battery: 100,
    fan_power: 104,
    water_box_mode: 200,
    error_code: 0,
    charge_status: 1,
  });

  expect(robot.store.read("rvcCleanMode", "currentMode")).toBe(6);
  expect(robot.accessory.clusters.rvcCleanMode.currentMode).toBe(6);
});
