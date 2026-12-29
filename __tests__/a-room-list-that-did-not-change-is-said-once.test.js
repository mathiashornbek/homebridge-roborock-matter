"use strict";

/**
 * A Q7's rooms are read again every few hours, and each time the same list was
 * written at info: 13 times in two days on the maintainer's server.
 */

jest.mock(
  "mqtt",
  () => require("../test-support/b01-robot-on-a-fake-broker").fakeMqttModule
);
const {
  createB01Robots,
  Q7_MODEL,
} = require("../test-support/b01-robot-on-a-fake-broker");

test("the list is at info when it is new or has changed, and at debug otherwise", async () => {
  const { api, log } = await createB01Robots({
    robots: [{ duid: "q7", name: "Garage", model: Q7_MODEL }],
  });
  const said = () =>
    log.info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith("B01 rooms for"));
  const garage = [{ roomId: 10, roomName: "Garage" }];
  const both = [...garage, { roomId: 11, roomName: "Shed" }];

  api.announceB01Rooms("q7", garage);
  api.announceB01Rooms("q7", garage);
  expect(said()).toEqual(["B01 rooms for Garage: Garage (10)."]);
  api.announceB01Rooms("q7", both);
  expect(said()).toHaveLength(2);
  api.clearTimersAndIntervals();
});
