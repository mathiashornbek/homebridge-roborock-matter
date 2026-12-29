"use strict";

/**
 * Homebridge 2.6 calls `identify` again with identifyTime 0 when a controller
 * stops an identify early, so the robot played its locate sound twice (#67).
 */

const {
  createRealApiVacuum,
  disposeRealApiVacuums,
} = require("../test-support/real-api-matter-vacuum");

afterEach(() => disposeRealApiVacuums());

test.each([
  ["starting an identify", { identifyTime: 15 }, 1],
  ["an identify without a request, as older Homebridge sends it", undefined, 1],
  ["stopping an identify", { identifyTime: 0 }, 0],
])("%s", async (_name, request, sounds) => {
  const { accessory, commands } = await createRealApiVacuum();
  await accessory.handlers.identify.identify(request);
  expect(commands.filter((method) => method === "find_me")).toHaveLength(
    sounds
  );
});
