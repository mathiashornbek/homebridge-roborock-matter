"use strict";

/**
 * Roborock numbers room segments per map, so a two-floor home reuses the same
 * ids on each floor. Seen on an S5 Max (roborock.vacuum.s5e):
 *
 *   map 0 "Upstairs":   16 Bedroom, 17 Bathroom, 20 Hallway
 *   map 2 "Downstairs": 16 Kitchen, 17 Toilet,   20 Living room
 *
 * Cleaning the living room downstairs (current map 2, segment 20), the live
 * room was looked up across every map and the first match won: the log said
 * "Hallway" and Apple Home showed "Upstairs - Hallway". The room is the one with
 * that segment on the map the robot is on.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { Roborock } = require("../roborockLib/roborockAPI");
const RoborockMatterVacuumAccessory =
  require("../src/matter_vacuum_accessory").default;

const UPSTAIRS = 0;
const DOWNSTAIRS = 2;
const ROOMS = [
  { segmentId: 20, mapId: UPSTAIRS, name: "Hallway" },
  { segmentId: 16, mapId: UPSTAIRS, name: "Bedroom" },
  { segmentId: 16, mapId: DOWNSTAIRS, name: "Kitchen" },
  { segmentId: 20, mapId: DOWNSTAIRS, name: "Living room" },
];
const MAPS = [
  { mapId: UPSTAIRS, name: "Upstairs" },
  { mapId: DOWNSTAIRS, name: "Downstairs" },
];

function createLog() {
  return {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
}

describe("the live room name (roborockLib)", () => {
  function createApi(currentMapId, rooms = ROOMS) {
    const api = new Roborock({
      log: createLog(),
      storagePath: fs.mkdtempSync(path.join(os.tmpdir(), "two-floors-")),
    });
    api.vacuums["duid-s5"] = {};
    api.getVacuumDeviceInfo = jest.fn(() => ""); // classic (not B01)
    api.getRoomMappingsForDevice = jest.fn(() => rooms);
    api.getCurrentMapIdForDevice = jest.fn(() => currentMapId);
    // The map parser is covered elsewhere: here the robot stands in segment 20.
    jest
      .spyOn(
        require("../roborockLib/lib/RRMapParser"),
        "resolveLiveSegmentFromMapBuffer"
      )
      .mockReturnValue(20);
    api.messageQueueHandler = {
      sendRequest: jest.fn(async () => Buffer.from("map")),
    };
    return api;
  }

  afterEach(() => jest.restoreAllMocks());

  test("is the room on the map the robot is on", async () => {
    const downstairs = await createApi(DOWNSTAIRS).refreshLiveRoomForDevice(
      "duid-s5",
      { v1State: 5 }
    );
    expect(downstairs).toMatchObject({
      segmentId: 20,
      roomName: "Living room",
    });

    const upstairs = await createApi(UPSTAIRS).refreshLiveRoomForDevice(
      "duid-s5",
      { v1State: 5 }
    );
    expect(upstairs).toMatchObject({ segmentId: 20, roomName: "Hallway" });
  });

  test("falls back to a room stored without a map id, after one on the current map", async () => {
    const withoutMap = { segmentId: 20, mapId: null, name: "Office" };
    const nameOn = async (mapId, rooms) =>
      (
        await createApi(mapId, rooms).refreshLiveRoomForDevice("duid-s5", {
          v1State: 5,
        })
      ).roomName;

    expect(await nameOn(DOWNSTAIRS, [withoutMap])).toBe("Office");
    expect(await nameOn(DOWNSTAIRS, [withoutMap, ...ROOMS])).toBe(
      "Living room"
    );
    // Map 0 is a real map, and null is not map 0.
    expect(await nameOn(UPSTAIRS, [withoutMap, ...ROOMS])).toBe("Hallway");
  });
});

describe("the Matter current area", () => {
  const RUNNING = 1;

  function createAccessory(currentMapId) {
    const liveRoom = { segmentId: 20, roomName: "?", at: Date.now() };
    const platform = {
      platformConfig: { enableMatter: true },
      log: createLog(),
      getMatterApi: () => null,
      roborockAPI: {
        getVacuumDeviceInfo: (duid, property) =>
          property === "name" ? "S5 Max" : "",
        getProductAttribute: () => "roborock.vacuum.s5e",
        getVacuumDeviceStatus: () => "",
        getRoomMappingsForDevice: () => ROOMS,
        getMapListForDevice: () => MAPS,
        getCurrentMapIdForDevice: () => currentMapId,
        getMatterCleanModeCapabilities: () => ({
          canVacuum: true,
          canMop: false,
        }),
        getLiveRoomForDevice: () => liveRoom,
      },
    };
    const accessory = { UUID: "uuid-s5", context: { duid: "duid-s5" } };
    const instance = new RoborockMatterVacuumAccessory(
      platform,
      accessory,
      { duid: "duid-s5" },
      false
    );
    return instance;
  }

  function currentAreaName(instance) {
    const area = instance
      .getMatterServiceAreas()
      .find(
        (candidate) => candidate.areaId === instance.serviceAreaCurrentArea
      );
    return area && `${area.mapName} - ${area.name}`;
  }

  test("is the area on the map the robot is on", () => {
    const downstairs = createAccessory(DOWNSTAIRS);
    downstairs.applyLiveServiceAreaRoom(RUNNING);
    expect(currentAreaName(downstairs)).toBe("Downstairs - Living room");
    downstairs.dispose();

    const upstairs = createAccessory(UPSTAIRS);
    upstairs.applyLiveServiceAreaRoom(RUNNING);
    expect(currentAreaName(upstairs)).toBe("Upstairs - Hallway");
    upstairs.dispose();
  });
});
