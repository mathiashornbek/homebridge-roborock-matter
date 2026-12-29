"use strict";

/**
 * One clean is one mode. The clean type is not read from the robot while it
 * drives home (fan and water are reset then), and the plugin showed the mode
 * selected in Apple Home instead: a run started from the Roborock app went
 * Vacuum + Mop, then Vacuum, then Max Vacuum in the dock, and a Max clean
 * started from Apple Home showed Vacuum on the drive home. Both were in the
 * maintainer's log on 29 Dec 2026.
 */

const {
  createRealApiVacuum,
  disposeRealApiVacuums,
} = require("../test-support/real-api-matter-vacuum");

afterEach(disposeRealApiVacuums);

const VACUUM_AND_MOP = 2;
const MAX = 6;

const base = { msg_ver: 2, battery: 80, error_code: 0 };
const cleaning = { ...base, state: 5, in_cleaning: 1, charge_status: 0 };
const driving = { ...base, state: 6, in_cleaning: 0, charge_status: 0 };
const washing = { ...base, state: 23, in_cleaning: 1, charge_status: 1 };

const mode = (robot) => robot.store.read("rvcCleanMode", "currentMode");

test.each([
  ["Vacuum + Mop", { fan_power: 102, water_box_mode: 202 }, VACUUM_AND_MOP],
  ["Max Vacuum", { fan_power: 104, water_box_mode: 200 }, MAX],
])(
  "%s from the Roborock app stays that on the way home and at the mop wash",
  async (_name, levels, expected) => {
    const robot = await createRealApiVacuum();
    await robot.localReply({ ...cleaning, ...levels });
    expect(mode(robot)).toBe(expected);

    // Sent home, the robot resets both levels.
    const reset = { fan_power: 102, water_box_mode: 200 };
    await robot.localReply({ ...driving, ...reset });
    expect(mode(robot)).toBe(expected);
    await robot.localReply({ ...washing, ...reset });
    expect(mode(robot)).toBe(expected);
  }
);

test("the robot resets fan and water before it says it is on its way", async () => {
  // Stueetage, 29 Dec 2026, 22:07:29: Turbo (5), then 2, then 0, in a second.
  const TURBO = 5;
  const robot = await createRealApiVacuum();
  const clock = jest.spyOn(Date, "now");
  const at = (seconds) =>
    clock.mockReturnValue(1_800_000_000_000 + seconds * 1000);
  at(0);
  await robot.localReply({ ...cleaning, fan_power: 103, water_box_mode: 200 });
  expect(mode(robot)).toBe(TURBO);

  at(120);
  await robot.localReply({ ...cleaning, fan_power: 102, water_box_mode: 202 });
  at(121);
  await robot.localReply({ ...driving, fan_power: 102, water_box_mode: 202 });
  expect(mode(robot)).toBe(TURBO);
  at(160);
  await robot.localReply({ ...washing, fan_power: 102, water_box_mode: 200 });
  expect(mode(robot)).toBe(TURBO);
  clock.mockRestore();
});

test("Return to Dock from Apple Home keeps the mode through that reset", async () => {
  const robot = await createRealApiVacuum();
  await robot.localReply({ ...cleaning, fan_power: 103, water_box_mode: 200 });
  await robot.accessory.handlers.rvcOperationalState.goHome();
  await robot.settle();
  await robot.localReply({ ...cleaning, fan_power: 102, water_box_mode: 202 });
  expect(mode(robot)).toBe(5);
});

test("a mode changed in the Roborock app during the clean is kept on the way home", async () => {
  const robot = await createRealApiVacuum();
  const clock = jest.spyOn(Date, "now");
  const at = (seconds) =>
    clock.mockReturnValue(1_800_000_000_000 + seconds * 1000);
  at(0);
  await robot.localReply({ ...cleaning, fan_power: 103, water_box_mode: 200 });
  at(60);
  await robot.localReply({ ...cleaning, fan_power: 102, water_box_mode: 202 });
  at(300);
  await robot.localReply({ ...driving, fan_power: 102, water_box_mode: 200 });
  expect(mode(robot)).toBe(VACUUM_AND_MOP);
  clock.mockRestore();
});

test("a mode picked in Apple Home on the way home is shown at once", async () => {
  const robot = await createRealApiVacuum();
  await robot.localReply({ ...cleaning, fan_power: 104, water_box_mode: 200 });
  await robot.localReply({ ...driving, fan_power: 102, water_box_mode: 200 });

  await robot.accessory.handlers.rvcCleanMode.changeToMode({
    newMode: VACUUM_AND_MOP,
  });
  await robot.settle();
  await robot.localReply({ ...driving, fan_power: 102, water_box_mode: 200 });

  expect(mode(robot)).toBe(VACUUM_AND_MOP);
});

test("the next run starts from its own reading", async () => {
  const robot = await createRealApiVacuum();
  await robot.localReply({ ...cleaning, fan_power: 104, water_box_mode: 200 });
  await robot.localReply({
    ...base,
    state: 8,
    charge_status: 1,
    fan_power: 102,
  });
  await robot.localReply({ ...cleaning, fan_power: 102, water_box_mode: 202 });
  expect(mode(robot)).toBe(VACUUM_AND_MOP);
});
