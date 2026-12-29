"use strict";

/**
 * #64: "Sometimes, my Rocky does not connect to the station properly after
 * cleaning." Built from DSimeone1989's own capture (Saros 10R, a144, 1 Dec
 * 2026): out of battery at 41 %, state 2, error_code 13, and charge_status 1
 * all the same.
 */

const {
  createRealApiVacuum,
  disposeRealApiVacuums,
} = require("../test-support/real-api-matter-vacuum");

afterEach(disposeRealApiVacuums);

const PARKED_BADLY = {
  msg_ver: 2,
  msg_seq: 1359,
  state: 2,
  battery: 41,
  error_code: 13,
  in_cleaning: 0,
  in_returning: 0,
  dock_type: 16,
  dock_error_status: 0,
  charge_status: 1,
  dss: 2216,
};

const ERROR = 3;

const sensor = (robot) =>
  robot.vacuum.getHomeKitStateSensorValue("chargingProblem");

test("the reporter's robot: the sensor closes, the tile says Error, and both clear once it charges", async () => {
  const robot = await createRealApiVacuum({ model: "roborock.vacuum.a144" });
  await robot.localReply(PARKED_BADLY);

  expect(sensor(robot)).toBe(true);
  expect(robot.store.read("rvcOperationalState", "operationalState")).toBe(
    ERROR
  );
  expect(robot.store.rejected).toEqual([]);

  await robot.localReply({ ...PARKED_BADLY, state: 8, error_code: 0 });
  expect(sensor(robot)).toBe(false);
  expect(robot.store.read("rvcOperationalState", "operationalState")).not.toBe(
    ERROR
  );
});

test.each([
  ["charging_problem state", { state: 9, error_code: 0 }, true],
  ["dock without power", { state: 2, error_code: 19 }, true],
  ["could not return to the dock", { state: 12, error_code: 23 }, true],
  ["stuck under a sofa, which is not about charging", { error_code: 8 }, false],
])("%s", async (_name, status, expected) => {
  const robot = await createRealApiVacuum({ model: "roborock.vacuum.a144" });
  await robot.localReply({ ...PARKED_BADLY, ...status });
  expect(sensor(robot)).toBe(expected);
});
