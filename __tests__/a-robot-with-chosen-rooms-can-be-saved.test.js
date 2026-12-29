"use strict";

/**
 * Homebridge 2.6.0 could not save a robot to its Matter cache once rooms had
 * been chosen in Apple Home:
 *
 *   Matter accessory Stueetage can not be saved to the cache: [object Array]
 *   could not be cloned.
 *
 * Homebridge's ServiceAreaBehavior puts matter.js's own live list in
 * accessory.clusters after the selection. That list is a Proxy, which
 * structuredClone refuses. Reproduced against Homebridge 2.6.0's MatterServer.
 */

const {
  createRealApiVacuum,
  disposeRealApiVacuums,
} = require("../test-support/real-api-matter-vacuum");

afterEach(() => disposeRealApiVacuums());

/** What Homebridge leaves behind after a selection. */
function leaveLiveList(accessory, areas) {
  accessory.clusters.serviceArea = {
    ...accessory.clusters.serviceArea,
    selectedAreas: new Proxy([...areas], {}),
    progress: [new Proxy({ areaId: areas[0], status: 1 }, {})],
  };
}

const rooms = [
  { segmentId: 16, name: "Stue" },
  { segmentId: 17, name: "Entre" },
];

test("the premise: a live list cannot be cloned", () => {
  expect(() => structuredClone(new Proxy([1], {}))).toThrow(
    /could not be cloned/
  );
});

test("the next publish makes the robot saveable again, with the same rooms", async () => {
  const { vacuum, accessory } = await createRealApiVacuum({ rooms });
  leaveLiveList(accessory, [1, 2]);

  await vacuum.updateMatterStateFromRoborock();

  const saved = structuredClone(accessory.clusters);
  expect(saved.serviceArea.selectedAreas).toEqual([1, 2]);
  expect(saved.serviceArea.progress).toEqual([{ areaId: 1, status: 1 }]);
});

test("so does a shutdown right after the selection, which is when Homebridge saves", async () => {
  const { vacuum, accessory } = await createRealApiVacuum({ rooms });
  leaveLiveList(accessory, [2]);

  vacuum.dispose();

  expect(structuredClone(accessory.clusters).serviceArea.selectedAreas).toEqual(
    [2]
  );
});
