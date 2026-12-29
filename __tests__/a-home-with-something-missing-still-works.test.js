"use strict";

/**
 * Roborock always sends every list in a home. A self-hosted server need not,
 * and one that left out `receivedDevices`, or a product's `schema`, made every
 * read of a robot's status throw a TypeError.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { Roborock } = require("../roborockLib/roborockAPI");

const robot = {
  duid: "robot",
  productId: "p",
  name: "Rocky",
  online: true,
  deviceStatus: { 121: 8 },
};
const product = {
  id: "p",
  model: "roborock.vacuum.a70",
  schema: [{ id: 121, code: "state" }],
};

/** Every reader the poll loop, the tiles and the settings page go through. */
async function readEverything(home) {
  const log = { debug() {}, info() {}, warn: jest.fn(), error: jest.fn() };
  const api = new Roborock({
    log,
    storagePath: fs.mkdtempSync(path.join(os.tmpdir(), "home-")),
  });
  await api.setStateAsync("HomeData", { val: JSON.stringify(home), ack: true });
  await api.applyHomeData(home);
  const read = {
    online: await api.onlineChecker("robot"),
    remote: await api.isRemoteDevice("robot"),
    state: api.getVacuumDeviceStatus("robot", "state"),
    model: api.getProductAttribute("robot", "model"),
    modes: api.getMatterCleanModeCapabilities("robot"),
    robots: api.getVacuumList().length,
  };
  expect(log.error).not.toHaveBeenCalled();
  return read;
}

test("a whole home is read as before", async () => {
  expect(
    await readEverything({
      devices: [robot],
      receivedDevices: [],
      products: [product],
      rooms: [],
    })
  ).toMatchObject({ online: true, state: 8, model: product.model, robots: 1 });
});

test.each([
  ["no receivedDevices", { devices: [robot], products: [product] }],
  [
    "null lists and entries",
    {
      devices: [null, robot],
      receivedDevices: null,
      products: [null, { ...product, schema: [null, ...product.schema] }],
      rooms: [null],
    },
  ],
])("%s: the robot is read all the same", async (_name, home) => {
  expect(await readEverything(home)).toMatchObject({
    online: true,
    state: 8,
    model: product.model,
    robots: 1,
  });
});

test.each([
  ["a product without a schema", { devices: [robot], products: [{ id: "p" }] }],
  ["an empty home", {}],
  ["lists that are not lists", { devices: "x", products: {} }],
])("%s does not throw", async (_name, home) => {
  await expect(readEverything(home)).resolves.toBeDefined();
});
