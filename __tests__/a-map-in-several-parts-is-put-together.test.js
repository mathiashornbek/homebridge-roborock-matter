"use strict";

/**
 * A frame's length field is 16 bits, so a map over 64 kB does not fit in one
 * message. The robot sends all parts but the
 * last on protocol 300 and the last on 301 (python-roborock's v1 and Q7
 * decoders, added there after 7.13). The plugin ignored the 300s and took the
 * 301, which carries no header of its own, for another controller's map. So
 * `get_map_v1` timed out on a robot that had answered, and Apple Home showed
 * no live room in a large home.
 *
 * Driven through the real MQTT handler with frames in the robot's own cipher.
 */

const crypto = require("crypto");
const zlib = require("zlib");

jest.mock(
  "mqtt",
  () => require("../test-support/b01-robot-on-a-fake-broker").fakeMqttModule
);

const {
  createB01Robots,
  scMapFrames,
  Q7_MODEL,
} = require("../test-support/b01-robot-on-a-fake-broker");
const {
  describeDroppedFrames,
  resetFrameCounters,
} = require("../roborockLib/lib/roborock_mqtt_connector");

const DUID = "duid-large-home";
const IN_ORDER = [1, 2, 3, 4];
const ORDERS = [
  ["in order", IN_ORDER],
  ["the last part first", [4, 1, 2, 3]],
  ["shuffled", [3, 1, 4, 2]],
  ["with a part delivered twice", [1, 2, 2, 3, 4]],
];

let robots;
afterEach(() => robots?.api.clearTimersAndIntervals());

describe("a classic robot", () => {
  // Random bytes: gzip cannot shrink them, so the parts are really different.
  const map = Buffer.concat([Buffer.from("rr"), crypto.randomBytes(200_000)]);

  beforeEach(async () => {
    resetFrameCounters();
    robots = await createB01Robots({
      robots: [{ duid: DUID, model: "roborock.vacuum.a75", pv: "1.0" }],
    });
  });

  async function mapRequest() {
    const request = robots.api.messageQueueHandler.sendRequest(
      DUID,
      "get_map_v1",
      [],
      true
    );
    const [sent] = await robots.waitForSent(DUID);
    return { request, id: JSON.parse(sent.dps["101"]).id };
  }

  test.each(ORDERS)("%s", async (_name, order) => {
    const { request, id } = await mapRequest();
    await robots.v1MapReply(DUID, id, zlib.gzipSync(map), { parts: 4, order });
    expect((await request).equals(map)).toBe(true);
    expect(robots.log.error).not.toHaveBeenCalled();
  });

  test("a map in one message is read as before", async () => {
    const small = map.subarray(0, 40_000);
    const { request, id } = await mapRequest();
    await robots.v1MapReply(DUID, id, zlib.gzipSync(small));
    expect((await request).equals(small)).toBe(true);
  });

  test("another controller's map in parts neither answers nor disturbs ours", async () => {
    const { request, id } = await mapRequest();
    for (let i = 0; i < 10; i += 1) {
      await robots.v1MapReply(DUID, id, zlib.gzipSync(map), {
        parts: 4,
        endpoint: "Zz9yXw1v",
      });
    }
    expect(robots.api.pendingRequests.has(id)).toBe(true);
    // Not kept for ever either.
    expect(
      robots.api.rr_mqtt_connector.mapFrameParts.pending.get(DUID).size
    ).toBeLessThanOrEqual(4);

    await robots.v1MapReply(DUID, id, zlib.gzipSync(map), { parts: 4 });
    expect((await request).equals(map)).toBe(true);
    expect(robots.log.error).not.toHaveBeenCalled();
    expect(describeDroppedFrames(DUID)).toMatchObject({
      accepted: 1,
      total: 0,
    });
  });
});

describe("a Q7", () => {
  const { frames, rooms } = scMapFrames();

  test.each(ORDERS)("%s", async (_name, order) => {
    robots = await createB01Robots({
      robots: [{ duid: DUID, model: Q7_MODEL }],
    });
    await robots.q7MapFrame(DUID, frames.savedInStue, { parts: 4, order });
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      robots.api.getB01RoomCache(DUID).map(({ roomName }) => roomName)
    ).toEqual(rooms.map(({ roomName }) => roomName));
    expect(robots.log.error).not.toHaveBeenCalled();
  });
});
