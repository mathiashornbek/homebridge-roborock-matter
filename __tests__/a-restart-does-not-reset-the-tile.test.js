"use strict";

/**
 * At every restart both Q7s on the maintainer's server were published as Ready
 * and Vacuum, and a second later as Docked and Max Vacuum (29 Dec 2026). The
 * account lists a robot before the robot has spoken, and that was published as
 * if it had. Matter keeps how the robot was; that stands until it speaks.
 */

const {
  createRealApiVacuum,
  disposeRealApiVacuums,
} = require("../test-support/real-api-matter-vacuum");

afterEach(() => {
  disposeRealApiVacuums();
  jest.useRealTimers();
});

const DOCKED = 66;
const MAX = 6;

const restarted = (homeData = { battery: 100 }) =>
  createRealApiVacuum({
    homeData,
    platformConfig: { enableMatterChargingDockedStates: true },
    // What the last run left: Matter keeps the modes, the plugin the rest.
    persistedMatterState: { rvcCleanMode: { currentMode: MAX } },
    savedContext: { restingState: DOCKED },
  });

const tile = (robot) => [
  robot.store.read("rvcOperationalState", "operationalState"),
  robot.store.read("rvcCleanMode", "currentMode"),
];

test.each([
  ["says nothing of the robot", { battery: 100 }],
  [
    "knows only that it is on its charger",
    { battery: 100, state: 0, charge_status: 1 },
  ],
  // What both Q7s had: Idle, off the charger, while they were charging.
  ["has an old state for it", { battery: 100, state: 3, charge_status: 0 }],
])(
  "the account %s: the tile stays as it was until the robot speaks, and then follows it",
  async (_name, homeData) => {
    const robot = await restarted(homeData);

    await robot.vacuum.notifyDeviceUpdater("RoomMapping", {});
    await robot.vacuum.notifyDeviceUpdater("HomeData", {});
    expect(tile(robot)).toEqual([DOCKED, MAX]);

    await robot.localReply({
      msg_ver: 2,
      state: 5,
      battery: 90,
      fan_power: 101,
      water_box_mode: 200,
      error_code: 0,
      charge_status: 0,
      in_cleaning: 1,
    });
    expect(tile(robot)).toEqual([1, 3]);
  }
);

test("a sensor does not take the account's old state for the robot's either", async () => {
  const robot = await restarted({ battery: 100, state: 3, charge_status: 0 });
  expect(robot.vacuum.getHomeKitStateSensorValue("docked")).toBeNull();
  await robot.localReply({ msg_ver: 2, state: 8, charge_status: 1 });
  expect(robot.vacuum.getHomeKitStateSensorValue("docked")).toBe(true);
});

test("only a robot that was in its dock is remembered as such", async () => {
  const robot = await createRealApiVacuum({
    platformConfig: { enableMatterChargingDockedStates: true },
  });
  const docked = { msg_ver: 2, state: 8, battery: 100, charge_status: 1 };
  await robot.localReply(docked);
  expect(robot.accessory.context.restingState).toBe(DOCKED);
  await robot.localReply({ ...docked, state: 5, charge_status: 0 });
  expect(robot.accessory.context.restingState).toBeUndefined();
});

test("a robot that never speaks is not left as it was for ever", async () => {
  jest.useFakeTimers();
  const robot = await restarted();
  await robot.vacuum.notifyDeviceUpdater("RoomMapping", {});
  await jest.advanceTimersByTimeAsync(61_000);
  await robot.settle();
  expect(tile(robot)[0]).toBe(0);
});
