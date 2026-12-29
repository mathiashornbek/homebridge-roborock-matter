"use strict";

/**
 * Puts a map back together when the robot sent it in several messages.
 *
 * A frame's length field is 16 bits, so a map over 64 kB does not fit in one
 * message. The robot then sends every part but the last on protocol 300 and the last on 301, all with the same `random`
 * and `timestamp`, numbered by `seq`. Only the first part starts with the map
 * header, and parts may arrive out of order. This is python-roborock's
 * create_map_response_decoder (v1) and create_map_response_assembler (Q7).
 *
 * Until 3.43.0 the 300s were ignored and the 301 at the end, which carries no
 * header, was taken for another controller's: the robot had answered, and the
 * request timed out as if it had not.
 */

const PROTOCOL_MAP_PART = 300;
const PROTOCOL_MAP = 301;

// Incomplete maps kept per robot. Other controllers on the account share the
// topic, so some of these are theirs and never complete.
const MAX_PENDING_PER_ROBOT = 4;

/**
 * How one kind of robot marks its maps.
 *
 * @typedef {object} MapDialect
 * @property {(parts: Array<{seq: number, payload: Buffer}>, joined: Buffer) => boolean} isWhole
 *   whether these consecutive parts, the last one included, are a whole map
 * @property {(payload: Buffer) => boolean} isTail whether a last part that
 *   came with nothing before it may be the end of a map still on its way
 * @property {boolean} readsTail whether such a part is also read on its own
 */

/**
 * @param {Buffer} endpoint this plugin's endpoint, which opens every v1 map
 *   addressed to it
 * @returns {MapDialect}
 */
function v1MapDialect(endpoint) {
  /** @param {Buffer} payload */
  const opens = (payload) =>
    payload.subarray(0, endpoint.length).equals(endpoint);
  return {
    isWhole: (parts) => opens(parts[0].payload),
    isTail: (payload) => !opens(payload),
    // It may just as well be a whole map for another controller.
    readsTail: true,
  };
}

/** The bytes a Q7's base64 text stands for, or null when it is not base64. */
function base64Length(/** @type {Buffer} */ payload) {
  const text = payload.toString("latin1").trim();
  return /^[A-Za-z0-9+/]*={0,2}$/.test(text)
    ? Buffer.from(text, "base64").length
    : null;
}

/** A Q7 map is base64 text around whole AES blocks. @type {MapDialect} */
const Q7_MAP_DIALECT = {
  isWhole: (parts, joined) => {
    const length = base64Length(joined);
    return parts[0].seq === 1 && length !== null && length % 16 === 0;
  },
  isTail: (payload) => {
    const length = base64Length(payload);
    return length !== null && length % 16 !== 0;
  },
  readsTail: false,
};

class MapFrameParts {
  constructor() {
    /** @type {Map<string, Map<string, Map<number, {last: boolean, payload: Buffer}>>>} */
    this.pending = new Map();
  }

  /**
   * @param {string} duid
   * @param {{protocol: number, seq: number, random: number, timestamp: number, payload: Buffer}} frame
   *   a decrypted 300 or 301 frame
   * @param {MapDialect} dialect
   * @returns {{payload: Buffer, parts: number} | null} the map to read, or null
   *   while parts are missing
   */
  add(duid, frame, dialect) {
    const last = frame.protocol === PROTOCOL_MAP;
    const maps = this.pending.get(duid) ?? new Map();
    const key = `${frame.random}:${frame.timestamp}`;
    const known = maps.get(key);

    if (last && !known) {
      const tail = dialect.isTail(frame.payload);
      if (tail) {
        this.keep(
          duid,
          maps,
          key,
          new Map([[frame.seq, { last, payload: frame.payload }]])
        );
      }
      return tail && !dialect.readsTail
        ? null
        : { payload: frame.payload, parts: 1 };
    }

    const parts = known ?? new Map();
    parts.set(frame.seq, { last, payload: frame.payload });
    const ordered = [...parts]
      .map(([seq, part]) => ({ seq, ...part }))
      .sort((a, b) => a.seq - b.seq);
    const unbroken = ordered.every(
      ({ seq }, index) => seq === ordered[0].seq + index
    );
    if (unbroken && ordered[ordered.length - 1].last) {
      const joined = Buffer.concat(ordered.map(({ payload }) => payload));
      if (dialect.isWhole(ordered, joined)) {
        maps.delete(key);
        return { payload: joined, parts: ordered.length };
      }
    }
    this.keep(duid, maps, key, parts);
    return null;
  }

  /**
   * @param {string} duid
   * @param {Map<string, Map<number, any>>} maps
   * @param {string} key
   * @param {Map<number, any>} parts
   */
  keep(duid, maps, key, parts) {
    // Re-added at the end, so the one heard from longest ago goes first.
    maps.delete(key);
    maps.set(key, parts);
    while (maps.size > MAX_PENDING_PER_ROBOT) {
      maps.delete(/** @type {string} */ (maps.keys().next().value));
    }
    this.pending.set(duid, maps);
  }

  clear() {
    this.pending.clear();
  }
}

module.exports = {
  MapFrameParts,
  v1MapDialect,
  Q7_MAP_DIALECT,
  PROTOCOL_MAP_PART,
  PROTOCOL_MAP,
};
