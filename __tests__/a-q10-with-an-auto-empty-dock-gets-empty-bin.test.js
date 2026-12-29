"use strict";

/**
 * A Q10 with an auto-empty dock (Q10 VF+) can be asked to empty its bin.
 *
 * The Empty Bin switch is offered only to a dock known to empty. A Q10
 * reports no dock type, so its switch never appeared, although the adapter
 * already sends the verified dpStartDockTask 2. It does push its auto-empty
 * setting (dpDustSwitch, 37), which only a dock that can empty has.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { Roborock } = require("../roborockLib/roborockAPI");
const b01Q10Adapter = require("../roborockLib/lib/b01Q10Adapter");

const created = [];

afterEach(async () => {
  for (const api of created.splice(0)) {
    await api.stopService();
  }
});

function makeQ10Api() {
  const api = new Roborock({
    username: "a@b",
    password: "x",
    cloudOnlyMode: true,
    log: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
    storagePath: fs.mkdtempSync(path.join(os.tmpdir(), "q10-dust-")),
  });
  created.push(api);
  api.getProductAttribute = () => "roborock.vacuum.ss07";
  api.deviceNotify = jest.fn();
  return api;
}

test("the auto-empty setting is read, off included", () => {
  expect(b01Q10Adapter.mapDpsToV1({ 37: 0 })).toEqual({
    auto_dust_collection: 0,
  });
  expect(b01Q10Adapter.mapDpsToV1({ 101: { 37: 1 } })).toEqual({
    auto_dust_collection: 1,
  });
  expect(b01Q10Adapter.mapDpsToV1({ 122: 90 })).not.toHaveProperty(
    "auto_dust_collection"
  );
});

test("a Q10 can empty once it has pushed its auto-empty setting", () => {
  const api = makeQ10Api();
  expect(api.supportsDustCollection("q10")).toBe(false);

  api.onB01DatapointPush("q10", { 122: 100 });
  expect(api.supportsDustCollection("q10")).toBe(false);
  expect(api.deviceNotify).not.toHaveBeenCalledWith(
    "DeviceCapabilities",
    expect.anything()
  );

  api.onB01DatapointPush("q10", { 37: 0 });
  expect(api.supportsDustCollection("q10")).toBe(true);
  expect(api.deviceNotify).toHaveBeenCalledWith("DeviceCapabilities", {
    duid: "q10",
  });
});

test("the switches are decided again only when the capability appears", () => {
  const api = makeQ10Api();
  api.onB01DatapointPush("q10", { 37: 1 });
  api.onB01DatapointPush("q10", { 37: 0 });
  api.onB01DatapointPush("q10", { 122: 80 });

  const capabilityCalls = api.deviceNotify.mock.calls.filter(
    ([id]) => id === "DeviceCapabilities"
  );
  expect(capabilityCalls).toHaveLength(1);
});

test("emptying a Q10 is the verified dock task", () => {
  expect(b01Q10Adapter.translateOutgoing("app_start_collect_dust", [])).toEqual(
    { dp: 203, params: 2 }
  );
});
