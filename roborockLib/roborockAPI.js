"use strict";

const path = require("path");
const fs = require("fs");
const os = require("os");
const axios = require("axios");
const crypto = require("crypto");

const roborockAuth = require("./lib/roborockAuth");

const {
  localConnector: rrLocalConnector,
  LOCAL_MUTE_REMOTE_REASON,
  LOCAL_MUTE_TIMEOUT_LIMIT,
} = require("./lib/localConnector");
const roborock_mqtt_connector =
  require("./lib/roborock_mqtt_connector").roborock_mqtt_connector;
const rrMessage = require("./lib/message").message;
const vacuum_class = require("./lib/vacuum").vacuum;
const deviceFeatures = require("./lib/deviceFeatures").deviceFeatures;
const supportsMaxPlusFanPower =
  require("./lib/deviceFeatures").supportsMaxPlusFanPower;
const supportsSmartPlan = require("./lib/deviceFeatures").supportsSmartPlan;
const RRMapParser = require("./lib/RRMapParser");
const messageQueueHandler =
  require("./lib/messageQueueHandler").messageQueueHandler;
const { refusal } = require("./lib/messageQueueHandler");
const hawkSignature = require("./lib/hawkSignature");
const { writeFileSafely } = require("./lib/writeFileSafely");
const { METHOD_REFUSED_CODE } = require("./lib/describeReplyRefusal");
const {
  summariseCloudSceneSchedules,
  parseCloudSceneSchedules,
} = require("./lib/parseCloudSceneSchedules");
const b01Q7Adapter = require("./lib/b01Q7Adapter");
const b01Q10Adapter = require("./lib/b01Q10Adapter");
const { describeDroppedFrames } = require("./lib/roborock_mqtt_connector");
const { UnansweredMethodBreaker } = require("./lib/unansweredMethodBreaker");
const { TransportTally } = require("./lib/transportTally");
const { LateReplyTracker } = require("./lib/lateReplies");
const { UnreachableEpisodes } = require("./lib/unreachableEpisodes");
const { resolveRequestPolicy } = require("./lib/requestPolicy");

// The Q7 work statuses, in the v1 numbering mapStatusToV1 gives them, in
// which the robot is actively doing something and state transitions are
// imminent: cleaning (5), docking (15) and washing the mop (23). Drives the
// adaptive Q7 poll cadence; no other value can reach it.
const B01_ACTIVE_V1_STATES = new Set([5, 15, 23]);

// v1 states in which the robot is physically moving through rooms, making
// the SCMap currentPose worth fetching for live-room tracking (cleaning,
// spot/zone/segment runs, going to target). Returning/docking/washing are
// excluded: the live room is static or irrelevant there.
const B01_LIVE_ROOM_FETCH_V1_STATES = new Set([5, 11, 16, 17, 18]);

// v1 states that mark a cleaning run as over for live-room purposes; the
// cached live room is cleared so a later run starts fresh.
const B01_LIVE_ROOM_CLEAR_V1_STATES = new Set([3, 8]);

// The transport-diagnostics fields cloud-only mode owns, and the marker value
// it writes into each.
//
// These diagnostics are persisted, so the markers outlive the setting unless
// something puts them back. `tcpConnectionState` is the one that stuck: it is
// only rewritten when a LAN connection is actually attempted, and none is
// attempted for a robot no local IP was ever discovered for. A user who tried
// cloud-only mode once and switched it off again kept "Cloud only" on the
// device card through restarts, re-pairs and a full plugin reinstall, and the
// diagnostic report told them cloud-only mode was enabled two lines under its
// own `cloudOnlyMode: disabled`.
//
// Setting and clearing both derive from this table on purpose. A hand-written
// list of fields to clear is the same mistake as a hand-written list of files
// or log lines one level up: it is correct until someone adds a fourth marker.
const CLOUD_ONLY_TRANSPORT_MARKERS = Object.freeze({
  lastTransportReason: "cloud-only-mode",
  localDiscoveryState: "disabled",
  tcpConnectionState: "disabled",
});

// The reason recorded for a robot that was marked remote without one being
// given. Deliberately vague: "the vacuum is marked remote" tells the reader
// nothing they did not already know, which is the correct failure mode for a
// missing reason. The alternative — assuming the most common cause — is how
// the report came to state that a LAN connection had been attempted and failed
// for robots the plugin never attempts a LAN connection to.
const UNEXPLAINED_REMOTE_REASON = "remote-device";

// Minimum gap between live-room map fetch attempts while cleaning. The map
// payload is an order of magnitude heavier than get_status, so it rides a
// slower cadence than the active status polls — but 20s meant a robot could
// walk through a whole small room before Apple Home named it, which is the
// opposite of what a "live" room display is for. 10s keeps the map traffic
// modest while making the room track the robot closely enough to be useful.
const B01_LIVE_ROOM_MIN_FETCH_GAP_MS = 10000;

// A Q7 places itself by pushing live map frames while it cleans. As long as
// one has arrived within this window, nothing is fetched for the live room.
const B01_LIVE_FRAME_FRESH_MS = 30000;

// A live-room fetch that keeps failing is a channel that is down for this
// robot, not a lost frame. The request is heavy, it always rides the cloud
// (get_map_v1 is a secure request), and every failure costs a full request
// timeout. Retrying it at live-display cadence for a whole run buys nothing:
// measured on an a70 whose map channel was timing out, one ten-minute clean
// spent ten guaranteed-to-fail cloud requests and never named a room. So widen
// the gap as failures pile up, and drop straight back to the live cadence the
// moment one answers. The first two failures are deliberately NOT slowed — a
// single lost frame on a healthy channel must not make a working live display
// sluggish, the same rule the local-mute limit follows.
const LIVE_ROOM_FAILURE_BACKOFF_AFTER = 2;
const LIVE_ROOM_FAILURE_BACKOFF_MAX_MS = 300000; // 5 min

/**
 * Required gap before the next live-room fetch attempt, given how many
 * attempts in a row have already failed.
 * @param {number} [consecutiveFailures]
 * @returns {number}
 */
function liveRoomFetchGapMs(consecutiveFailures) {
  const over = Number(consecutiveFailures) - LIVE_ROOM_FAILURE_BACKOFF_AFTER;
  if (!Number.isFinite(over) || over <= 0) {
    return B01_LIVE_ROOM_MIN_FETCH_GAP_MS;
  }
  return Math.min(
    B01_LIVE_ROOM_MIN_FETCH_GAP_MS * 2 ** over,
    LIVE_ROOM_FAILURE_BACKOFF_MAX_MS
  );
}

// Rooms rarely change, so a successful room-list refresh is good for 6 hours.
const B01_ROOM_REFRESH_GAP_MS = 6 * 60 * 60 * 1000;

// How long a B01 robot with no room list yet holds back the creation of its
// Matter accessory, which can never gain a Service Area afterwards. A Q7's
// first room read answered about 1 s after start in the field
// (pi-roborock.log, 17 Oct 2026).
const B01_FIRST_ROOMS_WAIT_MS = 8000;

// The same reasoning as the live-room backoff above, one loop further out. The
// 6-hour stamp is written only on success, so a robot whose map channel is down
// falls through to the periodic poller's own cadence — 180 s by default — and
// spends a real `get_map_list` plus a map read that waits out its full 20 s
// timeout, 480 times a day, for a room list that is not going to arrive.
//
// The first failure is deliberately NOT slowed: a single lost frame on a
// healthy channel must not cost a room list, the same rule the live-room gap
// follows. Past that the gap doubles from two poll cycles — a gap equal to the
// cadence that produced the failure would delay nothing — and the cap stays far
// below the 6-hour success cadence so a channel that comes back is picked up in
// the same half hour rather than at the next scheduled refresh.
const ROOM_REFRESH_BACKOFF_AFTER = 1;
const B01_ROOM_REFRESH_RETRY_BASE_MS = 180000; // one periodic poll
const B01_ROOM_REFRESH_RETRY_MAX_MS = 1800000; // 30 min

/**
 * Required gap before the next room-list refresh attempt, given how many
 * attempts in a row have already failed.
 * @param {number} [consecutiveFailures]
 * @returns {number}
 */
function roomRefreshRetryGapMs(consecutiveFailures) {
  const over = Number(consecutiveFailures) - ROOM_REFRESH_BACKOFF_AFTER;
  if (!Number.isFinite(over) || over <= 0) {
    return 0;
  }
  // Doubling starts at two poll cycles, not one: a gap equal to the cadence
  // that produced the failure delays nothing, so the first widened step has to
  // clear it to be a step at all.
  return Math.min(
    B01_ROOM_REFRESH_RETRY_BASE_MS * 2 ** over,
    B01_ROOM_REFRESH_RETRY_MAX_MS
  );
}

/**
 * Zero the counters that describe THIS run. clearLiveRoomForDevice runs at
 * every run boundary and its stated job is to stop state leaking into the next
 * run, but it used to drop only the cached room. Everything else survived, so
 * a line reading "attempt N this run" counted every run since Homebridge
 * started, the placeholder explanation meant to be said once per run was only
 * ever visible on the very first run of the process, and "failed N times in a
 * row" could greet a new run's first failure with N already at 5. Resetting
 * has to happen even when no room was ever resolved — a run that failed every
 * attempt is precisely the run that left the counters high.
 * @param {{consecutiveFailures?: number, unresolvedPoseCount?: number, placeholderReported?: boolean, savedMapReported?: boolean} | null | undefined} liveState
 */
function resetLiveRoomRunCounters(liveState) {
  if (!liveState) {
    return;
  }
  liveState.consecutiveFailures = 0;
  liveState.unresolvedPoseCount = 0;
  liveState.placeholderReported = false;
  liveState.savedMapReported = false;
}

// Plain-language wording for each way a live-room lookup can come back empty.
// "Between rooms" is only one of them, and it was the only one the log used
// to name — which sent every investigation down the same wrong path.
const B01_LIVE_ROOM_MISS_REASONS = {
  "no-map-header":
    "the map payload had no header, so the position could not be placed on the map",
  "no-pose":
    "the map payload carried no robot position (the robot may not have started moving yet)",
  "no-room-outlines":
    "the map payload carried no room outlines, so there was nothing to match the position against",
  "pose-outside-outlines":
    "the robot's position did not fall inside any known room outline (it may be between rooms, or the map may still be building)",
  // Not a miss the user can do anything about, and not the robot being
  // between rooms: the pose lies outside the map, which python-roborock's
  // in_bounds rejects as a placeholder. See describeLiveRoomResolution.
  "pose-placeholder":
    "the map frame carried a placeholder outside the map instead of the robot's position, so it could not place the robot",
};

/**
 * The outline range and map origin, appended to a live-room miss.
 *
 * A position cell on its own cannot distinguish "the robot is between rooms"
 * from "the position was computed in the wrong units" — and the field logs
 * showed cells near 22,000 where a Roborock map is a couple of thousand cells
 * at most. Printing the range the outlines occupy, plus the origin and
 * resolution the transform used, makes the difference measurable from one log
 * line instead of inferable from none.
 *
 * @param {{outlineBounds?: {minX: number, minY: number, maxX: number, maxY: number} | null,
 *          head?: {minX: number, minY: number, resolution: number}}} resolution
 * @returns {string}
 */
function describeOutlineBounds(resolution) {
  const bounds = resolution?.outlineBounds;
  if (!bounds) {
    return "";
  }

  const head = resolution.head;
  const origin = head
    ? `, map origin ${head.minX},${head.minY} at ${head.resolution}/cell`
    : "";

  return `, outlines span ${Math.round(bounds.minX)}-${Math.round(bounds.maxX)} x ${Math.round(bounds.minY)}-${Math.round(bounds.maxY)}${origin}`;
}

/**
 * A map coordinate short enough to sit in a log line, precise enough to see a
 * robot move. Three decimals of a metre is a millimetre; three decimals of a
 * millimetre is far below anything a vacuum reports.
 *
 * @param {number} value
 * @returns {string}
 */
function formatMapCoordinate(value) {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(3);
}

// B01/Q7 status cadence. These were literals in three places — the two gap
// values, the loop interval, and a hand-written startup line quoting all
// three. 3.2.0 changed the idle gap from 45s to 25s and the startup line kept
// announcing 45s, so the log contradicted the code for anyone reading it to
// work out why a run took so long to show up. Naming them makes the message
// derivable and the drift impossible.
const B01_STATUS_TICK_MS = 15000;
const B01_STATUS_FORCED_GAP_MS = 1500;
const B01_STATUS_ACTIVE_GAP_MS = 12000;
const B01_STATUS_IDLE_GAP_MS = 25000;
// How often a Q10 is asked to push its full status (dpRequestDps). It pushes
// changes on its own; this is the resync, at Home Assistant's cadence.
const B01_Q10_STATUS_REQUEST_GAP_MS = 60000;

// The last path segment of the cloud schedule probe's negative control.
//
// The probe asks candidate routes which methods they take. An `Allow` header
// coming back is only evidence if a route that CANNOT exist stays silent, so
// one deliberately unmappable path is asked the same question. It is a fixed
// literal rather than a random string so that the same reading is reproducible
// across restarts and legible in a log a user pastes into an issue.
const ABSENT_ROUTE_PROBE_SEGMENT = "no-such-subresource-control";

// The two cloud scene writes this project sends, and the verb each takes.
//
// Both were measured on the owner's own account on 5 Sep 2026 (see
// lib/parseCloudSceneSchedules.js and lib/hawkSignature.js for the readings),
// and both are still gated at runtime on the resource's own `Allow` header:
// the cloud is asked which methods it takes before the first write of a
// session, and a route that stops offering PUT stops being written to.
//
// `DELETE` is deliberately absent from anything here. The singular scene
// resource offered it plainly — `Allow: DELETE,OPTIONS`, measured 4 Sep —
// and the failure mode of accepting that offer against a stranger's account
// is one of their schedules gone for good. A verb being available is not a
// reason to use it.
const CLOUD_SCENE_WRITE_VERB = "PUT";
const CLOUD_SCENE_PARAM_ROUTE = "param";
const CLOUD_SCENE_ENABLE_ROUTE = "enable";

// How many keys of an arbitrary diagnostic object survive compaction.
const DIAGNOSTIC_KEY_LIMIT = 30;

// Keys that are always kept, however far down the payload they sit. These are
// the ones a support round-trip actually turns on: what the robot is doing,
// what it thinks is wrong, and the state of the dock's consumables.
const DIAGNOSTIC_PRIORITY_KEYS = new Set([
  "state",
  "error_code",
  "fault",
  "dock_error_status",
  // The dock's packed tank word, and its neighbours. #22's diagnostics dropped
  // all three at the key limit, which hid the one field that explained it.
  "dss",
  "rss",
  "wash_status",
  "dock_type",
  "battery",
  "charge_status",
  "water_box_status",
  "water_box_carriage_status",
  "water_shortage_status",
  "water_box_mode",
  "dust_collection_status",
  "mop_mode",
  "in_cleaning",
  "in_returning",
  "map_present",
  "fan_power",
]);

// Scheduler granularity for the classic (v1-protocol) status refresh. The
// refresh itself is throttled per robot inside vacuum.getParameter, so this
// only decides how promptly that window is noticed — a 1-second tick meant
// ~86k wake-ups per robot per day to serve at most 1440 polls.
const CLASSIC_STATUS_TICK_MS = 15000;

// HOW OFTEN THE SLOW-CHANGING PARAMETERS ARE RE-READ.
//
// Measured before this existed: a classic robot's periodic cycle issued 8
// requests every 180 seconds - `get_multi_maps_list`, `get_room_mapping`,
// `get_consumable`, `get_server_timer`, `get_timer`, `get_carpet_mode`,
// `get_carpet_clean_mode`, `get_water_box_custom_mode` - 160 an hour, all
// serial, for values that change roughly once a week. Consumable hours tick
// over during a clean and nowhere else; timers change when the user edits a
// schedule; carpet and water-box modes change when the user changes a setting.
// None of them drives the Apple Home tile - that is `get_status`, on its own
// 15-second tick and untouched by this.
//
// Room mappings are deliberately NOT in the slow lane: a room the user renames
// or splits in the Roborock app should show up in Apple Home within minutes,
// and the refresh already serves from cache first. Everything else waits.
//
// 30 minutes cuts a classic robot from 160 to about 52 requests an hour and a
// Q7 from 60 to about 46. A diagnostics export still sees the last reading;
// anything that needs a fresh one can ask for it.
// requestPolicy supplies the default 30-minute gap or the local-server preset.

// The longest startup will wait for a classic robot's first status before the
// Matter accessories register. A robot that answers does so in well under a
// second; one that does not must not hold the others' tiles hostage.
const INITIAL_STATUS_WAIT_CAP_MS = 4000;

// Persisted states whose disk flush is debounced (see setStateAsync): they
// change on every received robot message, are served from memory, and only
// need the on-disk copy for restart survival.
const DEBOUNCED_PERSIST_IDS = new Set([
  "TransportDiagnostics",
  "RoborockDiagnostics",
  "MqttSessionDiagnostics",
]);
const PERSIST_FLUSH_DEBOUNCE_MS = 60000;

const PERSISTED_STATE_IDS = new Set([
  "UserData",
  "clientID",
  "HomeData",
  "RoomMappings",
  "B01Rooms",
  "TransportDiagnostics",
  "RoborockDiagnostics",
  "MqttSessionDiagnostics",
]);

// Commands that are forwarded to vacuums[duid].command() as-is, without any
// command-specific handling in startCommand.
const SIMPLE_VACUUM_COMMANDS = new Set([
  "app_zoned_clean",
  "app_goto_target",
  "app_start",
  "app_stop",
  "stop_zoned_clean",
  "app_pause",
  "app_charge",
  "app_start_collect_dust",
  "find_me",
  "app_segment_clean_by_ids",
  "resume_segment_clean",
  "resume_zoned_clean",
  "load_multi_map",
]);

// One warning per robot per kind per hour, the first of that hour; the hourly
// transport summary (lib/transportTally.js) counts the rest.
const TRANSIENT_ERROR_LOG_THROTTLE_MS = 60 * 60 * 1000;
// python-roborock mqtt/health_manager.py: TIMEOUT_THRESHOLD, RESTART_COOLDOWN.
// The failures a robot that has dropped off the network causes; see
// lib/unreachableEpisodes.js. "cloud unavailable" is the account's MQTT
// link, not the robot, and keeps its own warning.
const ROBOT_UNREACHABLE_KINDS = new Set([
  "cloud timeout",
  "local timeout",
  "timeout",
  "device offline",
  "local connection unavailable",
]);
const CLOUD_SILENCES_BEFORE_SESSION_RESTART = 3;
const CLOUD_SESSION_RESTART_COOLDOWN_MS = 30 * 60 * 1000;
const MATTER_CLEAN_MODE_COMMAND_TIMEOUT_MS = 2000;
// Reserved out of the caller's prep window so the sequence ends by itself and
// reports what it could not confirm, rather than being cut off mid-command with
// nothing said. See createMatterCleanModePrepBudget.
const MATTER_CLEAN_MODE_PREP_MARGIN_MS = 250;
// The prep labels that carry the user's clean TYPE, as opposed to a level
// inside it. On a v1 robot the difference between "Vacuum" and "Vacuum and mop"
// IS the water-box mode; on the Q7/B01 dialect it is the native clean type.
// The suction level is deliberately absent: a cosmetic command that did not
// answer says nothing about which type the robot is running. Fan power 110 is
// the exception, because it is no level: it is SmartPlan itself, so a start in
// SmartPlan sends its type in the fan command and reports it as "SmartPlan".
//
// Named here, once, because both ends need the same answer — the prep decides
// what to report as unconfirmed and the caller decides whether it may still
// outrank the robot's own report. Two hand-written copies drifting apart is the
// most repeated defect in this codebase.
const MATTER_CLEAN_TYPE_PREP_LABELS = new Set([
  "water mode",
  "clean type",
  "SmartPlan",
]);
const MATTER_SMART_PLAN_FAN_POWER = 110;
// How long to wait before retrying to cache rooms for a saved map that did not
// return room segments. Retrying lets newly named/segmented maps appear without
// switching maps on every poll cycle.
const SERVICE_AREA_ROOM_MAP_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;
// How long to wait before logging in again after Roborock rejected a session
// or blocked sign-in: python-roborock's maximum back-off after an MQTT
// authorisation or rate-limit refusal (mqtt/roborock_session.py
// MAX_BACKOFF_INTERVAL). Every login counts against Roborock's sign-in limits.
const AUTH_FAILURE_BACKOFF_MS = 6 * 60 * 60 * 1000;

/**
 * The account's home as the rest of the plugin reads it: every list a list,
 * and nothing in it but objects. Roborock always sends them all; a self-hosted
 * server need not, and one missing `receivedDevices` or `schema` was a
 * TypeError in every read of a robot's status.
 *
 * @param {any} homedata
 * @returns {Record<string, any>}
 */
function normalizeHomeData(homedata) {
  const isObject = (/** @type {unknown} */ value) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const objects = (/** @type {unknown} */ list) =>
    Array.isArray(list) ? list.filter(isObject) : [];
  const home = isObject(homedata) ? homedata : {};
  return {
    ...home,
    devices: objects(home.devices),
    receivedDevices: objects(home.receivedDevices),
    products: objects(home.products).map((product) =>
      Array.isArray(product.schema) && product.schema.every(isObject)
        ? product
        : { ...product, schema: objects(product.schema) }
    ),
    rooms: objects(home.rooms),
  };
}

class Roborock {
  constructor(options) {
    this.bInited = false;

    // `bInited` answers "is the service up", which is false both before a
    // successful start and after a shutdown. A retry timer needs to tell
    // those two apart: the first is exactly what it exists to recover from,
    // the second is a corpse it must not restart.
    /** @type {boolean} */
    this.stopped = false;
    // The current start; see beginRun().
    this.currentRun = 0;
    // Called every time a start succeeds; see setReadyListener.
    /** @type {(() => unknown) | null} */
    this.readyListener = null;

    this.config = {
      ...options,
      cloudOnlyMode: Boolean(options.cloudOnlyMode),
    };

    this.updateInterval = options.updateInterval || 180;
    this.log = options.log || console;
    this.language = options.language || "en";

    this.localKeys = null;
    this.localL01Nonces = new Map();
    this.roomIDs = {};
    this.vacuums = {};
    this.initializedVacuumDuids = new Set();
    this.socket = null;

    this.states = {};
    this.roomMappings = this.getPersistedRoomMappings();

    this.idCounter = 0;
    this.nonce = crypto.randomBytes(16);

    this.localConnector = new rrLocalConnector(this);
    this.rr_mqtt_connector = new roborock_mqtt_connector(this);
    this.message = new rrMessage(this);

    this.messageQueueHandler = new messageQueueHandler(this);

    this.pendingRequests = new Map();

    this.localDevices = {};
    this.remoteDevices = new Set();
    // Why each of those robots is remote. Membership alone cannot answer that:
    // see markDeviceRemote.
    /** @type {Map<string, string>} */
    this.remoteDeviceReasons = new Map();

    this.name = "roborock";
    this.deviceNotify = null;
    this.serviceAreaRoomMapRefreshAttempts = new Map();
    this.matterUnsupportedSettingCommands = new Set();
    // Poll commands a robot has answered with "unsupported"/"unknown method":
    // remembered per device (until restart) so exotic models stop generating
    // repeated warnings for requests they will never answer.
    this.unsupportedPollCommands = new Set();
    this.loggedPollProfiles = new Set();
    this.skippedDialectPolls = new Set();
    /** @type {Map<string, number>} duid -> when its slow lane last ran */
    this.lastSlowParameterPollAt = new Map();
    // One register for "this robot has stopped answering this request", so a
    // silent method costs 4 requests a day instead of 8,640. See
    // lib/unansweredMethodBreaker.js for the measurements behind it.
    this.unansweredMethods = new UnansweredMethodBreaker();
    // Replies that came after their request had timed out. See
    // lib/lateReplies.js; the give-up line reads it.
    this.lateReplies = new LateReplyTracker();
    // Consecutive unanswered cloud requests while MQTT says it is connected.
    // See noteCloudSilence().
    this.cloudSessionHealth = { consecutiveSilences: 0, lastRestartAt: 0 };
    // How each robot's requests fared per transport, logged hourly when
    // anything failed. See noteTransportOutcome().
    this.transportTally = new TransportTally(this.log, (duid) =>
      this.describeDevice(duid)
    );
    // A robot that has dropped off the network, from its first symptom to its
    // first sign of life. See lib/unreachableEpisodes.js and catchError().
    this.unreachableEpisodes = new UnreachableEpisodes(() => this.now());
    this.baseURL = options.baseURL || "usiot.roborock.com";

    this.userData = options.userData || null;
    /** @type {number[]} when this process sent its password logins */
    this.passwordLogins = [];
    this.persistBasePath = null;
    this.errorLogThrottleMs =
      typeof options.errorLogThrottleMs === "number"
        ? options.errorLogThrottleMs
        : TRANSIENT_ERROR_LOG_THROTTLE_MS;
    this.errorLogThrottle = new Map();
    /** @type {number} ms; see roborockAuth.CLOUD_REQUEST_TIMEOUT_MS */
    this.cloudRestTimeoutMs =
      typeof options.cloudRestTimeoutMs === "number"
        ? options.cloudRestTimeoutMs
        : roborockAuth.CLOUD_REQUEST_TIMEOUT_MS;
    this.now =
      typeof options.now === "function" ? options.now : () => Date.now();
  }

  isInited() {
    return this.bInited;
  }

  isCloudOnlyModeEnabled() {
    return Boolean(this.config.cloudOnlyMode);
  }

  getRequestPolicy() {
    return resolveRequestPolicy(this.config, this.userData);
  }

  getKnownLocalIp(duid) {
    if (this.localDevices && typeof this.localDevices[duid] == "string") {
      return this.localDevices[duid];
    }

    const diagnostics = this.getTransportDiagnostics();
    const diagnosticEntry =
      diagnostics && typeof diagnostics[duid] == "object"
        ? diagnostics[duid]
        : null;
    if (
      diagnosticEntry &&
      typeof diagnosticEntry.localIp == "string" &&
      diagnosticEntry.localIp
    ) {
      return diagnosticEntry.localIp;
    }

    const networkInfo = this.getStateAsync(`Devices.${duid}.networkInfo.ip`);
    if (networkInfo && typeof networkInfo.val == "string" && networkInfo.val) {
      return networkInfo.val;
    }

    return null;
  }

  async ensureLocalConnection(duid) {
    if (this.isCloudOnlyModeEnabled()) {
      return false;
    }

    if (this.localConnector.isConnected(duid)) {
      return true;
    }

    const localIp = this.getKnownLocalIp(duid);
    if (!localIp) {
      await this.updateTransportDiagnostics(duid, {
        localDiscoveryState: "not-discovered",
        lastTransportReason: "missing-local-ip",
      });
      return false;
    }

    await this.localConnector.ensureConnected(duid, localIp);
    return Boolean(this.localConnector.isConnected(duid));
  }

  /**
   * Most timers in this library go through here — this class's own and those
   * the connectors and queue handler create via `this.adapter` — which is why
   * 2 rules live in these few lines rather than at each of the ~20 call sites.
   * A handful call the global directly (schedulePersistFlush, the initial
   * status wait cap, the startService retry, and two in the MQTT connector);
   * each of those unrefs its own handle and catches its own errors.
   *
   * **Unref.** `src/timers.ts` states the policy — "a pending timer must
   * never be why Homebridge cannot shut down" — and `src/` honours it at all
   * of its own call sites. This library never imported that module (JS/TS
   * boundary), so every timer it created was ref'd, including each in-flight
   * request timeout of up to 30 seconds. Homebridge always has listening
   * sockets of its own holding the event loop, so unref'ing here cannot make
   * the process exit early; it only stops these timers being the last thing
   * standing during a shutdown.
   *
   * **Catch.** Several callers pass an `async` function, and the returned
   * promise was dropped on the floor. Homebridge installs an
   * `uncaughtException` handler whose body is `process.kill(SIGTERM)`, and
   * node routes unhandled rejections through it, so one rejection from a
   * poll loop takes the whole bridge down. No caller can reject today —
   * every one of them catches internally — but `updateDataMinimumData` has
   * no `try` in its 114 lines and survives only because each of its callees
   * happens to catch. That is a contract nobody wrote down. This makes it
   * one that cannot be broken from the outside.
   *
   * @param {(...a: any[]) => any} callback
   * @param {number} interval
   * @param {...any} args
   */
  setInterval(callback, interval, ...args) {
    const handle = setInterval(() => {
      try {
        const result = callback(...args);
        if (result && typeof result.catch === "function") {
          result.catch((/** @type {any} */ error) => {
            this.log?.debug?.(
              `Interval callback rejected: ${error?.message || error}`
            );
          });
        }
      } catch (error) {
        this.log?.debug?.(
          `Interval callback threw: ${/** @type {any} */ (error)?.message || error}`
        );
      }
    }, interval);
    if (typeof handle?.unref === "function") {
      handle.unref();
    }
    return handle;
  }

  clearInterval(interval) {
    clearInterval(interval);
  }

  /**
   * @param {(...a: any[]) => any} callback
   * @param {number} timeout
   * @param {...any} args
   */
  setTimeout(callback, timeout, ...args) {
    const handle = setTimeout(() => {
      try {
        const result = callback(...args);
        if (result && typeof result.catch === "function") {
          result.catch((/** @type {any} */ error) => {
            this.log?.debug?.(
              `Timer callback rejected: ${error?.message || error}`
            );
          });
        }
      } catch (error) {
        this.log?.debug?.(
          `Timer callback threw: ${/** @type {any} */ (error)?.message || error}`
        );
      }
    }, timeout);
    if (typeof handle?.unref === "function") {
      handle.unref();
    }
    return handle;
  }

  clearTimeout(timeout) {
    clearTimeout(timeout);
  }

  //dummy function for calling setObjectNotExistsAsync
  async setObjectNotExistsAsync(id, obj) {}

  //dummy function for calling setObjectAsync
  async setObjectAsync(id, obj) {}

  //dummy function for calling getObjectAsync
  async getObjectAsync(id) {}

  //dummy function for calling delObjectAsync
  async delObjectAsync(id) {}

  getStateAsync(id) {
    try {
      if (PERSISTED_STATE_IDS.has(id)) {
        // Cache persisted state in memory after the first disk read so repeated
        // reads (HomeData, RoomMappings, TransportDiagnostics) do not re-read and
        // re-parse the file on every status lookup or command. setStateAsync and
        // deleteStateAsync keep this cache in sync with the persisted file.
        if (Object.prototype.hasOwnProperty.call(this.states, id)) {
          return this.states[id];
        }

        let loaded = null;
        try {
          loaded = this.readPersistedState(id);
        } catch (error) {
          if (!(error instanceof SyntaxError)) {
            throw error;
          }
          // Cut off mid-write by a version before 3.43.0, or damaged on disk.
          // Said once; the next save replaces it.
          this.log.warn(
            `The saved '${id}' is damaged and is ignored; it is read again from Roborock.`
          );
        }
        this.states[id] = loaded;
        return loaded;
      }

      return this.states[id];
    } catch (error) {
      if (error && error.code == "ENOENT") {
        return null;
      }
      this.log.error(`getStateAsync: ${error}`);
    }

    return null;
  }

  readPersistedState(id) {
    const persistPath = this.getPersistPath(id);
    if (fs.existsSync(persistPath)) {
      return JSON.parse(fs.readFileSync(persistPath, "utf8"));
    }

    const legacyPath = this.getLegacyPersistPath(id);
    if (legacyPath && fs.existsSync(legacyPath)) {
      const legacyState = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
      this.tryMigrateLegacyStateFile(id, legacyState, legacyPath, persistPath);
      return legacyState;
    }

    return null;
  }

  async setStateAsync(id, state) {
    // In memory first: what the robots and the account just said must reach
    // the tiles whether or not the disk takes it.
    this.states[id] = state;

    if (DEBOUNCED_PERSIST_IDS.has(id)) {
      // Chatty diagnostic states update on every received robot message
      // (every few seconds while cleaning). They are read from memory by
      // the settings UI; the on-disk copy only needs to survive restarts.
      // Debouncing their disk flush to once per minute turns one
      // SYNCHRONOUS write per robot message into at most one per minute
      // — a real win for event-loop latency and SD-card wear on
      // Raspberry Pi installs. Critical states (credentials, HomeData,
      // room caches) still persist immediately.
      this.schedulePersistFlush(id);
      return;
    }
    if (PERSISTED_STATE_IDS.has(id)) {
      this.persistNow(id, JSON.stringify(state, null, 2));
    }

    try {
      if (this.deviceNotify && (id == "HomeData" || id == "CloudMessage")) {
        this.deviceNotify(id, state);
      }
    } catch (error) {
      this.log.error(`setStateAsync: ${error}`);
    }
  }

  /**
   * UserData holds the cloud token and the rriot block (including the HMAC key
   * that signs every API request); HomeData holds every robot's localKey. Those
   * are exactly as sensitive as the AES key in src/crypto.ts, which is written
   * 0600, so these are too.
   *
   * @param {string} id
   * @param {string} contents
   */
  persistNow(id, contents) {
    try {
      this.writeSecurePersistFile(this.getPersistPath(id), contents);
      this._persistFailures?.delete(id);
    } catch (error) {
      if (/** @type {any} */ (error)?.code != "EACCES") {
        this.notePersistFailure(id, error);
        return;
      }
      try {
        const fallbackPath = path.join(
          this.forceTemporaryPersistPath(),
          `roborock.${id}`
        );
        this.writeSecurePersistFile(fallbackPath, contents);
        this.log.warn(
          `Write access denied for persistent state. Saved '${id}' in temporary path '${fallbackPath}'.`
        );
      } catch (fallbackError) {
        this.notePersistFailure(id, fallbackError);
      }
    }
  }

  async setStateChangedAsync(id, state) {
    await this.setStateAsync(id, state);
  }

  async deleteStateAsync(id) {
    try {
      if (PERSISTED_STATE_IDS.has(id)) {
        const persistPath = this.getPersistPath(id);
        if (fs.existsSync(persistPath)) {
          fs.unlinkSync(persistPath);
        }

        const legacyPath = this.getLegacyPersistPath(id);
        if (
          legacyPath &&
          legacyPath !== persistPath &&
          fs.existsSync(legacyPath)
        ) {
          fs.unlinkSync(legacyPath);
        }
      }

      delete this.states[id];
    } catch (error) {
      this.log.error(`deleteStateAsync: ${error}`);
    }
  }

  subscribeStates(id) {
    this.log.debug(`subscribeStates: ${id}`);
  }

  getPersistPath(id) {
    const basePath = this.resolvePersistBasePath();
    return path.join(basePath, `roborock.${id}`);
  }

  resolvePersistBasePath() {
    if (this.persistBasePath) {
      return this.persistBasePath;
    }

    const candidates = [];
    if (this.config.storagePath) {
      candidates.push(this.config.storagePath);
    }
    if (process.env.HOMEBRIDGE_STORAGE_PATH) {
      candidates.push(process.env.HOMEBRIDGE_STORAGE_PATH);
    }
    candidates.push(path.resolve(__dirname, "./data"));
    candidates.push(path.join(os.tmpdir(), "homebridge-roborock-vacuum"));

    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }

      try {
        const resolved = path.resolve(candidate);
        fs.mkdirSync(resolved, { recursive: true });
        fs.accessSync(resolved, fs.constants.W_OK);
        this.persistBasePath = resolved;
        return this.persistBasePath;
      } catch (error) {
        this.log.debug(
          `Persist path candidate '${candidate}' is not writable: ${error.message}`
        );
      }
    }

    return this.forceTemporaryPersistPath();
  }

  forceTemporaryPersistPath() {
    const emergencyPath = path.join(os.tmpdir(), "homebridge-roborock-vacuum");
    fs.mkdirSync(emergencyPath, { recursive: true });
    this.persistBasePath = emergencyPath;
    this.log.warn(`Using emergency temporary persist path '${emergencyPath}'.`);
    return this.persistBasePath;
  }

  getLegacyPersistPath(id) {
    if (this.config.storagePath) {
      return path.join(this.config.storagePath, `roborock.${id}`);
    }

    return path.resolve(__dirname, `./data/${id}`);
  }

  tryMigrateLegacyStateFile(id, state, legacyPath, persistPath) {
    if (!state || !legacyPath || !persistPath || legacyPath === persistPath) {
      return;
    }

    try {
      this.writeSecurePersistFile(persistPath, JSON.stringify(state, null, 2));
      this.log.info(
        `Migrated legacy '${id}' state file from '${legacyPath}' to '${persistPath}'.`
      );
    } catch (error) {
      this.log.debug(
        `Failed to migrate legacy '${id}' state file: ${error.message}`
      );
    }
  }

  parseSkipDevices(value) {
    if (!value) {
      return [];
    }
    if (Array.isArray(value)) {
      return value.map((entry) => `${entry}`.trim()).filter((entry) => entry);
    }
    if (typeof value === "string") {
      return value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry);
    }
    return [];
  }

  shouldSkipDevice(device, ignoredSet) {
    if (!device || !ignoredSet) {
      return false;
    }

    return [device.sn, device.duid]
      .filter((value) => value !== undefined && value !== null)
      .some((value) => ignoredSet.has(`${value}`.trim()));
  }

  getIgnoredDeviceSet() {
    // Cache on the raw config values; "|| []" fallbacks would mint a fresh
    // array per call and defeat identity-based invalidation.
    const rawIgnored = this.config.ignoredDevices;
    const rawSkip = this.config.skipDevices;

    if (
      this._ignoredSetCache &&
      this._ignoredSetCacheDeps &&
      this._ignoredSetCacheDeps.rawIgnored === rawIgnored &&
      this._ignoredSetCacheDeps.rawSkip === rawSkip
    ) {
      return this._ignoredSetCache;
    }

    const ignoredSet = new Set([
      ...(rawIgnored || []),
      ...this.parseSkipDevices(rawSkip),
    ]);
    this._ignoredSetCache = ignoredSet;
    this._ignoredSetCacheDeps = { rawIgnored, rawSkip };
    return ignoredSet;
  }

  normalizeArray(value) {
    return Array.isArray(value) ? value : [];
  }

  getStoredHomeData() {
    const homedata = this.getStateAsync("HomeData");

    if (homedata && typeof homedata.val == "string") {
      // HomeData is tens of kilobytes and this getter sits in hot paths
      // (every Matter attribute read and cluster build resolves device data
      // through it). Parse once per distinct payload instead of on every
      // call; callers never mutate the returned object.
      if (
        homedata.val === this._homeDataParseKey &&
        this._homeDataParsed !== undefined
      ) {
        return this._homeDataParsed;
      }

      const parsed = normalizeHomeData(JSON.parse(homedata.val));
      this._homeDataParseKey = homedata.val;
      this._homeDataParsed = parsed;
      return parsed;
    }

    return null;
  }

  getAllHomeDevices(homedata) {
    const homeDataSource = homedata || this.getStoredHomeData();
    if (!homeDataSource) {
      return [];
    }

    // Enforce the skip list at the source so every consumer — accessory
    // discovery (HomeKit and Matter), read paths, local-key refresh — sees a
    // consistent device set. Previously only the login-time runtime list was
    // filtered, so skipped robots still had accessories published for them
    // with no runtime behind them. The plugin UI reads the HomeData file
    // directly, so skipped robots remain visible there for re-enabling.
    const ignoredSet = this.getIgnoredDeviceSet();
    return this.normalizeArray(homeDataSource.devices)
      .concat(this.normalizeArray(homeDataSource.receivedDevices))
      .filter((device) => !this.shouldSkipDevice(device, ignoredSet));
  }

  getManagedHomeDevices(homedata) {
    return this.getAllHomeDevices(homedata).filter(
      (device) => device && device.duid
    );
  }

  getLocalKeyDevices(homedata) {
    return this.getManagedHomeDevices(homedata).filter(
      (device) => device.localKey
    );
  }

  async refreshLocalKeysFromHomeData(homedata) {
    const localKeyDevices = this.getLocalKeyDevices(homedata);
    const previousKeys =
      this.localKeys instanceof Map ? this.localKeys : new Map();
    const nextKeys = new Map(
      localKeyDevices.map((device) => [device.duid, device.localKey])
    );

    this.localKeys = nextKeys;

    for (const device of localKeyDevices) {
      const previousKey = previousKeys.get(device.duid);
      if (!previousKey || previousKey === device.localKey) {
        continue;
      }

      this.log.debug(
        `Roborock local key changed for ${device.name || device.duid}; resetting LAN TCP connection so local commands use the fresh credentials.`
      );
      if (typeof this.localConnector.resetClient == "function") {
        await this.localConnector.resetClient(device.duid, "local-key-changed");
      }

      const localIp = this.localDevices?.[device.duid];
      if (!this.isCloudOnlyModeEnabled() && localIp) {
        await this.localConnector.createClient(device.duid, localIp);
      }
    }

    for (const duid of previousKeys.keys()) {
      if (nextKeys.has(duid)) {
        continue;
      }

      if (typeof this.localConnector.resetClient == "function") {
        await this.localConnector.resetClient(duid, "missing-local-key");
      }
    }

    return localKeyDevices;
  }

  updateRoomMappingCache(duid, mapId, mappedRooms) {
    if (!duid) {
      return;
    }

    const normalizedMapId = Number(mapId);
    const roomMapId = Number.isFinite(normalizedMapId) ? normalizedMapId : null;
    const entry = this.ensureRoomMappingEntry(duid);
    const rooms = [];
    const seenSegments = new Set();

    for (const mappedRoom of this.normalizeArray(mappedRooms)) {
      if (!Array.isArray(mappedRoom) || mappedRoom.length < 2) {
        continue;
      }

      const segmentId = Number(mappedRoom[0]);
      const roomId = Number(mappedRoom[1]);
      if (!Number.isInteger(segmentId) || segmentId < 0) {
        continue;
      }
      if (seenSegments.has(segmentId)) {
        continue;
      }

      seenSegments.add(segmentId);
      rooms.push({
        segmentId,
        roomId: Number.isFinite(roomId) ? roomId : mappedRoom[1],
        mapId: roomMapId,
        name: this.roomIDs[mappedRoom[1]] || `Room ${mappedRoom[1]}`,
      });
    }

    entry.mapId = roomMapId;
    entry.currentMapId = roomMapId;
    entry.roomsByMap[this.getRoomMappingMapKey(roomMapId)] = rooms;
    entry.rooms = this.getFlattenedRoomMappings(entry);
    entry.updatedAt = new Date().toISOString();
    this.ensureMapListEntry(entry, roomMapId);
    this.persistRoomMappings();

    if (this.deviceNotify) {
      this.deviceNotify("RoomMapping", {
        duid,
        mapId: entry.mapId,
        rooms,
      });
    }
  }

  updateMapListCache(duid, mapInfo) {
    if (!duid) {
      return;
    }

    const maps = [];
    const seenMapIds = new Set();
    const mapEntries = Array.isArray(mapInfo)
      ? mapInfo
      : mapInfo && typeof mapInfo === "object"
        ? Object.values(mapInfo)
        : [];

    for (const map of mapEntries) {
      const mapRecord = map && typeof map === "object" ? map : null;
      const mapId = Number(mapRecord?.mapFlag);
      if (!Number.isInteger(mapId) || mapId < 0 || seenMapIds.has(mapId)) {
        continue;
      }

      const normalizedName =
        typeof mapRecord.name === "string" ? mapRecord.name.trim() : "";
      seenMapIds.add(mapId);
      maps.push({
        mapId,
        name: normalizedName || `Roborock Map ${mapId}`,
      });
    }

    const entry = this.ensureRoomMappingEntry(duid);
    if (maps.length > 0) {
      entry.maps = maps;
    }
    entry.updatedAt = new Date().toISOString();
    this.ensureMapListEntry(entry, entry.currentMapId ?? entry.mapId ?? null);
    this.persistRoomMappings();

    if (this.deviceNotify) {
      this.deviceNotify("RoomMapping", {
        duid,
        mapId: entry.mapId ?? null,
        rooms: this.getFlattenedRoomMappings(entry),
      });
    }
  }

  getRoomMappingsForDevice(duid) {
    if (this.isB01Device(duid)) {
      return this.getB01RoomCache(duid).map((room) => ({
        segmentId: room.roomId,
        mapId: 0,
        name: room.roomName || `Room ${room.roomId}`,
      }));
    }

    const mapping = this.roomMappings[duid];
    if (!mapping) {
      return [];
    }

    return this.getFlattenedRoomMappings(mapping).map((room) => ({ ...room }));
  }

  getRoomMappingsForMap(duid, mapId) {
    const mapping = this.roomMappings[duid];
    if (!mapping || !mapping.roomsByMap) {
      return [];
    }

    const rooms = mapping.roomsByMap[this.getRoomMappingMapKey(mapId)];
    return this.normalizeArray(rooms).map((room) => ({ ...room }));
  }

  getMapListForDevice(duid) {
    const mapping = this.roomMappings[duid];
    if (!mapping || !Array.isArray(mapping.maps)) {
      return [];
    }

    return mapping.maps.map((map) => ({ ...map }));
  }

  getCurrentMapIdForDevice(duid) {
    // B01/Q7 rooms are always fetched from the robot's CURRENT map (the
    // `cur` flag in service.get_map_list), and the cache exposes them under
    // the canonical mapId 0. Reporting 0 here keeps the Matter room-clean
    // flow from attempting a map switch (load_multi_map has no Q7
    // equivalent) before sending the segment command.
    if (this.isB01Device(duid)) {
      return 0;
    }

    const mapping = this.roomMappings[duid];
    if (!mapping) {
      return null;
    }

    return mapping.currentMapId ?? mapping.mapId ?? null;
  }

  getPersistedRoomMappings() {
    const cached = this.getStateAsync("RoomMappings");
    const value = cached?.val;

    if (!value) {
      return {};
    }

    try {
      return typeof value === "string" ? JSON.parse(value) : value;
    } catch (error) {
      this.log.debug(`Failed to parse persisted room mappings: ${error}`);
      return {};
    }
  }

  ensureRoomMappingEntry(duid) {
    const existing = this.roomMappings[duid] || {};
    if (!existing.roomsByMap) {
      existing.roomsByMap = {};
    }
    if (!Array.isArray(existing.maps)) {
      existing.maps = [];
    }

    this.roomMappings[duid] = existing;
    return existing;
  }

  ensureMapListEntry(entry, mapId) {
    if (mapId === null || mapId === undefined) {
      return;
    }

    if (!Array.isArray(entry.maps)) {
      entry.maps = [];
    }

    if (!entry.maps.some((map) => map.mapId === mapId)) {
      entry.maps.push({
        mapId,
        name: `Roborock Map ${mapId}`,
      });
    }
  }

  getFlattenedRoomMappings(mapping) {
    if (mapping.roomsByMap && typeof mapping.roomsByMap === "object") {
      return Object.values(mapping.roomsByMap).flatMap((rooms) =>
        this.normalizeArray(rooms)
      );
    }

    return this.normalizeArray(mapping.rooms);
  }

  getRoomMappingMapKey(mapId) {
    return mapId === null || mapId === undefined ? "none" : String(mapId);
  }

  persistRoomMappings() {
    void this.setStateAsync("RoomMappings", {
      val: JSON.stringify(this.roomMappings),
      ack: true,
    });
  }

  /**
   * Reconcile one robot's cloud-only transport markers with the mode as it is
   * configured right now.
   *
   * Enabling stamps every marker in CLOUD_ONLY_TRANSPORT_MARKERS. Disabling
   * clears exactly those fields that still hold the marker value, so a LAN
   * connection that came up in the meantime is never stomped, and a robot that
   * has no diagnostics yet is not given any.
   *
   * @param {string} duid
   * @param {boolean} cloudOnly
   */
  async syncCloudOnlyTransportMarkers(duid, cloudOnly) {
    if (!duid) {
      return;
    }

    if (cloudOnly) {
      await this.updateTransportDiagnostics(duid, {
        ...CLOUD_ONLY_TRANSPORT_MARKERS,
      });
      return;
    }

    const entry = this.getTransportDiagnostics()[duid];
    if (!entry || typeof entry != "object") {
      return;
    }

    const cleared = {};
    for (const [field, marker] of Object.entries(
      CLOUD_ONLY_TRANSPORT_MARKERS
    )) {
      if (entry[field] === marker) {
        cleared[field] = null;
      }
    }

    if (Object.keys(cleared).length) {
      await this.updateTransportDiagnostics(duid, cleared);
    }
  }

  getTransportDiagnostics() {
    const diagnostics = this.getStateAsync("TransportDiagnostics");
    if (diagnostics && typeof diagnostics.val == "string") {
      try {
        return JSON.parse(diagnostics.val);
      } catch (error) {
        this.log.debug(
          `Failed to parse transport diagnostics state: ${error.message}`
        );
      }
    }

    return {};
  }

  getRoborockDiagnostics() {
    const diagnostics = this.getStateAsync("RoborockDiagnostics");
    if (diagnostics && typeof diagnostics.val == "string") {
      try {
        return JSON.parse(diagnostics.val);
      } catch (error) {
        this.log.debug(
          `Failed to parse Roborock diagnostics state: ${error.message}`
        );
      }
    }

    return {};
  }

  async updateRoborockDiagnostics(duid, key, payload) {
    if (!duid || !key) {
      return;
    }

    const diagnostics = this.getRoborockDiagnostics();
    const currentEntry =
      diagnostics[duid] && typeof diagnostics[duid] === "object"
        ? diagnostics[duid]
        : {};

    diagnostics[duid] = {
      ...currentEntry,
      [key]: this.compactDiagnosticPayload(payload),
      updatedAt: new Date().toISOString(),
    };

    await this.setStateAsync("RoborockDiagnostics", {
      val: JSON.stringify(diagnostics),
      ack: true,
    });
  }

  recordRoborockDiagnosticMessage(source, message) {
    if (source !== "CloudMessage" && source !== "LocalMessage") {
      return;
    }

    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return;
    }

    const { duid, payload } = message;
    if (!duid || payload === undefined) {
      return;
    }

    const key =
      source === "CloudMessage" ? "lastCloudMessage" : "lastLocalMessage";
    void this.updateRoborockDiagnostics(String(duid), key, {
      source,
      receivedAt: new Date().toISOString(),
      payload,
    });
  }

  compactDiagnosticPayload(value, depth = 0) {
    if (value === null || value === undefined) {
      return value;
    }

    if (typeof value === "string") {
      return value.length > 500 ? `${value.slice(0, 500)}...` : value;
    }

    if (typeof value !== "object") {
      return value;
    }

    if (depth >= 3) {
      return Array.isArray(value) ? `[array:${value.length}]` : "[object]";
    }

    if (Array.isArray(value)) {
      const compactArray = value
        .slice(0, 8)
        .map((entry) => this.compactDiagnosticPayload(entry, depth + 1));
      if (value.length > compactArray.length) {
        compactArray.push(`[truncated:${value.length - compactArray.length}]`);
      }
      return compactArray;
    }

    const compactObject = {};
    const entries = Object.entries(value);
    let kept = 0;
    for (const [key, entryValue] of entries) {
      // A get_status payload runs to about 50 keys, and the first 30 are
      // mostly housekeeping — so the flat cap used to drop dock_error_status,
      // water_shortage_status and friends, i.e. exactly the fields a fault
      // report is about. Keep the cap for everything else, but never let it
      // truncate away the ones diagnostics exist to answer.
      if (kept >= DIAGNOSTIC_KEY_LIMIT && !DIAGNOSTIC_PRIORITY_KEYS.has(key)) {
        continue;
      }
      kept += 1;

      if (this.isSensitiveDiagnosticKey(key)) {
        compactObject[key] = "[redacted]";
        continue;
      }

      compactObject[key] = this.compactDiagnosticPayload(entryValue, depth + 1);
    }

    if (entries.length > Object.keys(compactObject).length) {
      compactObject.__truncatedKeys =
        entries.length - Object.keys(compactObject).length;
    }

    return compactObject;
  }

  isSensitiveDiagnosticKey(key) {
    return /token|localkey|local_key|password|secret|rriot|key/i.test(
      String(key)
    );
  }

  /**
   * Count a decoded MQTT message against the robot it came from.
   *
   * Called for every message the receiver could attribute AND decrypt, so the
   * counter means "the link delivered something real from this robot" — not
   * "a packet arrived". Undecodable messages log at error on their own and are
   * deliberately not counted: they would make a broken link look alive.
   *
   * The only reader is the cloud timeout text, which needs to tell silence
   * from an answer it could not match (#14). Keep it that cheap.
   *
   * @param {string} duid
   */
  noteCloudMessageReceived(duid) {
    if (!duid) {
      return;
    }

    if (!this._cloudMessageReceipts) {
      /** @type {Map<string, number>} */
      this._cloudMessageReceipts = new Map();
    }

    this._cloudMessageReceipts.set(
      duid,
      (this._cloudMessageReceipts.get(duid) || 0) + 1
    );
  }

  /**
   * @param {string} duid
   * @returns {number} Decoded MQTT messages seen from this robot since startup.
   */
  getCloudMessageReceiptCount(duid) {
    if (!duid || !this._cloudMessageReceipts) {
      return 0;
    }

    return this._cloudMessageReceipts.get(duid) || 0;
  }

  /**
   * Count an inbound MQTT frame that matched no known robot.
   *
   * Account-wide on purpose: attribution is what failed, so there is no robot
   * to file it under. The reader is the cloud timeout text, which needs this
   * to avoid concluding "the robot never answered" when the truth may be "the
   * robot answered on a topic we did not recognise" (#14).
   *
   * @param {string} [topic] The unmatched topic, accepted for callers that
   *   have it; deliberately not retained, as it can carry account identifiers.
   */
  noteUnattributedCloudMessage(topic) {
    this._unattributedCloudMessages =
      (this._unattributedCloudMessages || 0) + 1;
  }

  /**
   * @returns {number} Inbound MQTT frames since startup that matched no known
   *   robot.
   */
  getUnattributedCloudMessageCount() {
    return this._unattributedCloudMessages || 0;
  }

  async updateTransportDiagnostics(duid, patch) {
    if (!duid || !patch || typeof patch !== "object") {
      return;
    }

    const diagnostics = this.getTransportDiagnostics();
    const currentEntry =
      diagnostics[duid] && typeof diagnostics[duid] === "object"
        ? diagnostics[duid]
        : {};

    diagnostics[duid] = {
      ...currentEntry,
      ...patch,
      updatedAt: new Date().toISOString(),
    };

    await this.setStateAsync("TransportDiagnostics", {
      val: JSON.stringify(diagnostics),
      ack: true,
    });

    this.logTransportDiagnosticsChange(
      duid,
      currentEntry,
      diagnostics[duid],
      patch
    );
  }

  logTransportDiagnosticsChange(duid, previous, current, patch) {
    const message = this.buildTransportDiagnosticsLogMessage(
      duid,
      previous || {},
      current || {},
      patch || {}
    );

    if (message) {
      this.log.debug(message);
    }
  }

  buildTransportDiagnosticsLogMessage(duid, previous, current, patch) {
    const deviceLabel = this.formatDeviceForTransportLog(duid);
    const method =
      current.lastCommandMethod || patch.lastCommandMethod || "unknown method";

    const changed = (field) =>
      Object.prototype.hasOwnProperty.call(patch, field) &&
      previous[field] !== current[field];

    if (changed("tcpConnectionState")) {
      return this.describeTcpTransportChange(deviceLabel, current);
    }

    if (changed("isRemote") || changed("remoteReason")) {
      return this.describeRemoteTransportChange(deviceLabel, current);
    }

    if (changed("online")) {
      return current.online
        ? `Roborock reports ${deviceLabel} is online again; local transport can resume when TCP is connected.`
        : `Roborock reports ${deviceLabel} is offline; commands will wait or fall back to cloud when possible.`;
    }

    if (changed("localIp")) {
      return `Discovered local IP ${this.formatLocalIpForLog(current.localIp)} for ${deviceLabel}; LAN TCP connection can be attempted.`;
    }

    if (changed("localDiscoveryState")) {
      return this.describeLocalDiscoveryChange(deviceLabel, current);
    }

    if (changed("lastTransport") || changed("lastTransportReason")) {
      return this.describeTransportRouteChange(
        deviceLabel,
        previous,
        current,
        method
      );
    }

    return null;
  }

  describeTcpTransportChange(deviceLabel, current) {
    const ip = this.formatLocalIpForLog(current.localIp);
    const reason = this.describeTransportReason(current.lastTransportReason);

    switch (current.tcpConnectionState) {
      case "connecting":
        return `Opening local LAN TCP connection to ${deviceLabel}${ip ? ` at ${ip}` : ""}.`;
      case "connected":
        return `Local LAN TCP connected to ${deviceLabel}${ip ? ` at ${ip}` : ""}; commands can use local transport.`;
      case "disabled":
        return `Local LAN TCP disabled for ${deviceLabel}; using Roborock cloud transport because ${reason}.`;
      case "connect-failed":
        return `Local LAN TCP connection failed for ${deviceLabel}${ip ? ` at ${ip}` : ""}; ${reason}. Cloud transport will be used when available.`;
      case "disconnected":
        return `Local LAN TCP disconnected for ${deviceLabel}; cloud fallback will be used until local reconnects.`;
      case "error":
        return `Local LAN TCP error for ${deviceLabel}; ${reason}. Cloud fallback will be used when available.`;
      default:
        return `Local LAN TCP state for ${deviceLabel} changed to ${current.tcpConnectionState || "unknown"}.`;
    }
  }

  describeRemoteTransportChange(deviceLabel, current) {
    if (current.isRemote) {
      const reason = current.remoteReason || "remote-device";
      return `Using Roborock cloud transport for ${deviceLabel} because ${this.describeTransportReason(reason)}.`;
    }

    return `${deviceLabel} is no longer marked remote; local transport may be used when credentials and TCP are available.`;
  }

  describeLocalDiscoveryChange(deviceLabel, current) {
    if (current.localDiscoveryState === "disabled") {
      return `Local discovery disabled for ${deviceLabel}; using Roborock cloud transport because ${this.describeTransportReason(current.lastTransportReason)}.`;
    }

    if (current.localDiscoveryState === "not-discovered") {
      return `No local IP is cached for ${deviceLabel}; the plugin will use cloud transport until discovery succeeds.`;
    }

    return `Local discovery for ${deviceLabel} changed to ${current.localDiscoveryState || "unknown"}.`;
  }

  describeTransportRouteChange(deviceLabel, previous, current, method) {
    const reason = this.describeTransportReason(current.lastTransportReason);

    if (current.lastTransport === "local") {
      if (previous.lastTransport === "cloud") {
        return `Local transport recovered for ${deviceLabel}; using LAN TCP for ${method} because ${reason}.`;
      }

      return `Using local LAN transport for ${deviceLabel} (${method}) because ${reason}.`;
    }

    if (current.lastTransport === "cloud") {
      if (this.isCloudOnlyTransportReason(current.lastTransportReason)) {
        return `Using Roborock cloud transport for ${deviceLabel} (${method}) because ${reason}.`;
      }

      if (previous.lastTransport === "local") {
        return `Falling back from local LAN to Roborock cloud for ${deviceLabel} (${method}) because ${reason}.`;
      }

      return `Using Roborock cloud transport for ${deviceLabel} (${method}) because ${reason}.`;
    }

    if (current.lastTransport === "local-pending") {
      return `Preparing local LAN transport for ${deviceLabel}; waiting for TCP connection.`;
    }

    return null;
  }

  isCloudOnlyTransportReason(reason) {
    return [
      "cloud-only-mode",
      "cloud-only-mqtt-unavailable",
      "network-info-cloud-only",
      "cloud-only-method",
      "secure-command",
      "photo-command",
      "preferred-cloud-command",
      // Not a fallback from local: this dialect has no local to fall back from.
      b01Q7Adapter.B01_CLOUD_ONLY_REMOTE_REASON,
    ].includes(String(reason));
  }

  describeTransportReason(reason) {
    const reasons = {
      "cloud-only-mode": "cloud-only mode is enabled",
      "cloud-only-mqtt-unavailable":
        "cloud-only mode is enabled but Roborock cloud MQTT is unavailable",
      "cloud-only-method":
        "this request is only ever sent through the Roborock cloud, as python-roborock sends it",
      "cloud-request": "cloud transport was selected for this command",
      "device-offline": "Roborock currently reports the vacuum offline",
      "device-offline-during-connect":
        "Roborock reported the vacuum offline while opening the local TCP connection",
      "local-request": "an active LAN TCP connection is available",
      "local-socket-unavailable":
        "the local TCP socket was unavailable when the command was requested",
      "local-unavailable-fallback":
        "the local TCP socket was not connected when the command was requested",
      "missing-local-ip": "no local IP address is cached for this vacuum",
      "missing-local-key": "no local credential is cached for this vacuum",
      "mqtt-unavailable": "the Roborock cloud MQTT connection is unavailable",
      "network-info-cloud-only":
        "Roborock network information must be fetched through the cloud",
      "photo-command": "photo requests require Roborock cloud transport",
      "preferred-cloud-command":
        "Matter commands are configured to prefer Roborock cloud transport",
      "received-device":
        "the vacuum is shared into this account as a received device",
      "remote-device": "the vacuum is marked remote",
      "secure-command": "this secure command requires Roborock cloud transport",
      "tcp-connected": "the local TCP socket connected successfully",
      "tcp-connect-failed": "opening the local TCP socket failed",
      "tcp-disconnected": "the local TCP socket disconnected",
      "udp-broadcast-discovery": "UDP broadcast discovery found the vacuum",
      "marked-remote-after-connect-failure":
        "local TCP connection failed and the vacuum was marked remote",
      [LOCAL_MUTE_REMOTE_REASON]:
        "the vacuum stopped answering on its local TCP socket, so the plugin closed it and is reconnecting; the cloud is used until the vacuum answers on the LAN again",
      [b01Q7Adapter.B01_CLOUD_ONLY_REMOTE_REASON]:
        "this model speaks only Roborock's cloud protocol, which has no LAN control surface",
    };

    if (!reason) {
      return "no transport reason was recorded";
    }

    const normalizedReason = String(reason);

    if (normalizedReason.startsWith("tcp-error:")) {
      return `the local TCP socket reported ${normalizedReason.replace("tcp-error:", "").trim()}`;
    }

    return reasons[normalizedReason] || normalizedReason;
  }

  formatDeviceForTransportLog(duid) {
    const device = this.getAllHomeDevices().find(
      (entry) => entry && entry.duid === duid
    );
    const name = device?.name || "Roborock vacuum";
    return `${name} (${this.maskIdentifierForLog(duid)})`;
  }

  maskIdentifierForLog(value) {
    if (!value) {
      return "unknown";
    }

    const normalized = String(value);
    if (normalized.length <= 8) {
      return "[redacted]";
    }

    return `${normalized.slice(0, 4)}...${normalized.slice(-4)}`;
  }

  formatLocalIpForLog(value) {
    if (!value) {
      return "";
    }

    const parts = String(value).split(".");
    if (parts.length === 4) {
      return `${parts.slice(0, 3).join(".")}.x`;
    }

    return "local IP present";
  }

  getKnownProducts(homedata) {
    const homeDataSource = homedata || this.getStoredHomeData();
    return this.normalizeArray(homeDataSource?.products || this.products);
  }

  getDeviceAttribute(device, attribute) {
    if (!device) {
      return null;
    }

    const candidateKeys =
      attribute === "model"
        ? ["model", "productModel", "productCode", "modelId"]
        : [attribute];

    for (const key of candidateKeys) {
      const value = device[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
      if (value !== undefined && value !== null && value !== "") {
        return value;
      }
    }

    return null;
  }

  /**
   * Bring the Roborock side up: log in (or reuse the stored session), fetch
   * the home details, start the MQTT session and the periodic health check
   * and home-data refresh, create a runtime per robot and take the first
   * status. Called by the platform at launch and again by the one retry loop
   * (scheduleStartServiceRetry) after a failure at any stage. Every start
   * that succeeds ends in notifyReady(), so a retried start publishes the
   * robots exactly as the first one would have.
   */
  async startService() {
    // A deliberate start clears the shutdown latch: Homebridge restarts a
    // child bridge in-process, and a stopped adapter that is started again
    // must be allowed to retry. Its other callers, the retry timer and
    // restartService, read the latch immediately before calling, so a start
    // can never clear a latch set after whatever asked for it.
    this.stopped = false;
    const run = this.beginRun();
    this.log.info(`Connecting to your Roborock account…`);
    this.translations = require(
      `./i18n/${this.language || "en"}/translations.json`
    );

    // create new clientID if it doesn't exist yet
    let clientID = "";
    try {
      const storedClientID = await this.getStateAsync("clientID");
      if (storedClientID) {
        clientID = storedClientID.val?.toString() ?? "";
      } else {
        clientID = crypto.randomUUID();
        await this.setStateAsync("clientID", { val: clientID, ack: true });
      }
    } catch (error) {
      this.log.error(
        `Error while retrieving or setting clientID: ${error.message}`
      );
    }

    if (!this.config.username) {
      this.log.error("Email is missing!");
      return;
    }
    if (!this.config.password && !this.isValidUserData(this.userData)) {
      this.log.error("Password or valid token is missing!");
      return;
    }

    this.instance = clientID;

    // A custom server (#43) replaces the region for the login and the account
    // API; everything after the login follows the URLs its answer carries.
    // An invalid one stops here: falling back to Roborock's own servers would
    // send the account's email there.
    this.loginServer = this.baseURL;
    if (this.config.serverURL) {
      try {
        this.loginServer = roborockAuth.parseServerURL(this.config.serverURL);
      } catch (error) {
        this.log.error(
          `${/** @type {any} */ (error)?.message || error} The plugin stays idle until the custom server URL is fixed in the plugin settings.`
        );
        return;
      }
    }

    // Initialize the login API (which is needed to get access to the real API).
    this.loginApi = roborockAuth.createLoginApi({
      baseURL: this.loginServer,
      username: this.config.username,
      clientID,
      language: this.language,
      timeout: this.cloudRestTimeoutMs,
    });
    // api/v1/getUrlByEmail(email = ...)

    // A failed login must NEVER escape as an unhandled rejection: wrong
    // credentials or an unreachable Roborock cloud would otherwise send
    // Homebridge into a crash-restart loop. Credential errors stop here
    // with a clear message; transient/network errors retry with backoff
    // (Homebridge frequently boots before the network is up).
    let userdata;
    try {
      userdata = await this.getUserData(this.loginApi);
    } catch (error) {
      if (!this.isCurrentRun(run)) {
        return;
      }
      const message = error?.message || String(error);
      if (error?.retryInMs) {
        this.log.warn(message);
        this.armStartServiceRetry(error.retryInMs);
        return;
      }

      // A refusal that asking again cannot change stops here with what to
      // do about it; a sign-in block is waited out, because every attempt
      // counts against the limit that caused it. Retrying either on the
      // short loop would only repeat or deepen it.
      const refusal = error?.refusal;
      if (refusal?.later) {
        this.log.error(
          `Roborock refused the login (code ${refusal.code}): ${refusal.hint} The plugin tries again in ${AUTH_FAILURE_BACKOFF_MS / 3600000} hours.`
        );
        this.armStartServiceRetry(AUTH_FAILURE_BACKOFF_MS);
        return;
      }
      if (refusal || /username or password/i.test(message)) {
        this.log.error(
          `Roborock refused the login${refusal ? ` (code ${refusal.code})` : ""}: ${refusal ? refusal.hint : message} The plugin stays idle until that is fixed.`
        );
        return;
      }

      // The same loop as a failed home-details fetch: one policy, one timer
      // that shutdown clears, and a success at the end that publishes.
      this.scheduleStartServiceRetry(error);
      return;
    }
    // Shutdown, or a newer start, can land during any wait below; a start
    // that carried on built a new MQTT client and intervals on an adapter
    // that had moved on.
    if (!this.isCurrentRun(run)) {
      return;
    }
    if (!userdata) {
      this.log.error(
        "Login failed or requires 2FA. Please complete authentication in the Config UI."
      );
      return;
    }

    this.loginApi.defaults.headers.common["Authorization"] = userdata.token;
    const rriot = userdata.rriot;

    if (this.config.enableLocalServerFastRefresh === true) {
      if (this.getRequestPolicy().localServer) {
        this.log.info(
          "Local server fast refresh active: classic status 15s; live-map minimum gap 3s; device settings at least 5m apart (about 6m on the 3m background cycle). Schedule cache remains 5m; background refresh remains 3m."
        );
      } else {
        this.log.warn(
          "Local server fast refresh is inactive: a custom HTTPS server and a session using custom REST and MQTT endpoints are required. Standard refresh rates remain active."
        );
      }
    }

    // Initialize the real API.
    this.api = axios.create({
      baseURL: rriot.r.a,
      timeout: this.cloudRestTimeoutMs,
    });
    // Every request is signed over its path AND its body (see
    // lib/hawkSignature.js for the measured formula). Until 3.29.0 the body
    // slot was always signed empty, which was right for the bodiless GETs and
    // POSTs this plugin made and silently ruled out every write that carries
    // one — the cloud answers an unsigned body with 401.
    this.api.interceptors.request.use((config) => {
      try {
        if (this.api) {
          const url = new URL(this.api.getUri(config));
          hawkSignature.signAxiosRequest(rriot, url.pathname, config);
        }
      } catch (error) {
        this.log.error("Failed to initialize API. Error: " + error);
      }
      return config;
    });

    // Get home details.
    try {
      const homeId = await roborockAuth.getHomeId(this.loginApi);
      if (!this.isCurrentRun(run)) {
        return;
      }
      const homedataResult = await this.fetchHomeData(homeId);
      if (!this.isCurrentRun(run)) {
        return;
      }
      // Owned AND shared robots, room names, products and local keys, the
      // same way the periodic refresh applies them.
      const { localKeyDevices } = await this.applyHomeData(homedataResult);
      const managedDevicesForDiagnostics = this.devices;

      const cloudOnly = this.isCloudOnlyModeEnabled();
      if (cloudOnly) {
        this.log.info(
          "Roborock cloud-only mode is enabled; local LAN discovery and TCP connections will be skipped."
        );
      }

      for (const device of managedDevicesForDiagnostics) {
        if (cloudOnly) {
          await this.updateTransportDiagnostics(device.duid, {
            lastTransport: "cloud",
            localIp: null,
          });
        } else if (!device.localKey) {
          await this.updateTransportDiagnostics(device.duid, {
            lastTransport: "cloud",
            lastTransportReason: "missing-local-key",
          });
        }

        // Runs in BOTH directions: switching the mode off has to retract
        // the markers it wrote, or they stay on disk for good and the
        // device keeps reporting itself as cloud-only.
        await this.syncCloudOnlyTransportMarkers(device.duid, cloudOnly);
      }

      if (!this.isCurrentRun(run)) {
        return;
      }
      await this.rr_mqtt_connector.initUser(userdata);
      await this.rr_mqtt_connector.initMQTT_Subscribe();
      await this.rr_mqtt_connector.initMQTT_Message();

      // Perform a periodic MQTT health check. Reconnect only if needed.
      // A retried start reaches this line again; the timers of the
      // attempt that failed after it must not keep running beside these.
      if (this.reconnectIntervall) {
        this.clearInterval(this.reconnectIntervall);
      }
      if (this.homedataInterval) {
        this.clearInterval(this.homedataInterval);
      }
      this.reconnectIntervall = this.setInterval(async () => {
        this.log.debug(`Running MQTT health check.`);

        await this.rr_mqtt_connector.ensureConnected();
      }, 3600 * 1000);

      this.homedataInterval = this.setInterval(
        this.updateHomeData.bind(this),
        this.updateInterval * 1000,
        homeId
      );

      // LAN discovery listens for UDP broadcasts for a fixed window, so
      // awaiting it here used to stall startup for the full timeout with
      // the CPU idle. Its results are only needed at the merge below, and
      // the local keys it matches against are already loaded, so start it
      // now and let the home-data refresh, device creation and network
      // probes run inside that window instead.
      const localDiscovery = this.isCloudOnlyModeEnabled()
        ? Promise.resolve({})
        : this.localConnector.getLocalDevices().catch((error) => {
            this.log.debug(
              `LAN discovery failed; continuing with cloud transport: ${error?.message || error}`
            );
            return {};
          });

      await this.createDevices();
      if (!this.isCurrentRun(run)) {
        return;
      }

      // Cloud requests fail outright until the MQTT session is up, and
      // the very first ones (the per-robot network probe, then each
      // robot's initial poll) used to be issued a second after the
      // broker handshake started. Wait for the real signal instead of
      // hoping an unrelated delay covers it; a broker that never comes
      // up releases the wait and the requests fail as they would have.
      await this.rr_mqtt_connector.waitUntilConnected();
      if (!this.isCurrentRun(run)) {
        return;
      }

      // First on the wire once the session is up, because it is the one
      // request an Apple Home tile is waiting for: until a Q7's real
      // status lands, the tile shows the registration snapshot from the
      // Matter store. Started here rather than at the end of
      // createDevices() so the boot poll cannot precede the wait above.
      this.startB01StatusLoop();

      // Independent, so concurrent: the network probe feeds the LAN
      // attach that runs later in the background, and the first status
      // feeds the tile. Neither needs the other, and serially they were
      // two full round-trip waits where one is enough.
      await Promise.allSettled([
        this.getNetworkInfo(),
        this.initializeDeviceUpdates(),
      ]);
      if (!this.isCurrentRun(run)) {
        return;
      }

      this.bInited = true;
      // A success ends the retry chain and forgets the backoff, so a
      // later outage starts from one minute again rather than ten.
      if (this.startServiceRetryTimer) {
        this.clearTimeout(this.startServiceRetryTimer);
        this.startServiceRetryTimer = null;
      }
      this.startServiceRetryAttempts = 0;
      this.log.info(
        `Roborock connection ready; ${this.getVacuumList().length} robot(s) available.`
      );
      this.notifyReady();

      // LAN attach runs to completion in the background. Everything above
      // works over the cloud, and the transport layer already falls back
      // to it, so holding accessory registration hostage to a fixed-length
      // broadcast listen only delayed the Apple Home tiles.
      void this.attachLocalTransports(localDiscovery, localKeyDevices, run);
    } catch (error) {
      if (!this.isCurrentRun(run)) {
        return;
      }
      if (roborockAuth.isSessionRejected(error)) {
        await this.handleRejectedSession(error);
        return;
      }
      // Not an error with a stack: this catch is reached by Roborock
      // maintenance, a rate-limited response and plain DNS failure. The stack
      // tells the user nothing and the line used to end without saying what
      // now happens.
      this.log.debug(error?.stack || String(error));
      // A CACHED SESSION MEANS THIS PATH IS THE COMMON ONE, AND IT USED TO BE
      // TERMINAL.
      //
      // `getUserData` returns a stored session without touching the network,
      // so an install that has logged in once never reaches the login retry
      // above. It reaches `getHomeDetail` instead — and both `homedataInterval`
      // and `reconnectIntervall` are created AFTER that call, so a failure here
      // left the plugin with no MQTT client and not one timer that would ever
      // try again. A Pi that reboots after a power cut while the router is
      // still coming up registered nothing and sat idle until a human
      // restarted Homebridge.
      this.scheduleStartServiceRetry(error);
    }
  }

  /**
   * Room names for robots shared with this account. Their rooms belong to the
   * owner's home, which this account's home data does not carry, so they
   * would all read "Room <id>". `user/deviceshare/query/{duid}/rooms` has
   * them (python-roborock's get_shared_device_rooms, which reads `roomId` as
   * the id). Best effort: a robot whose rooms cannot be read keeps the
   * numbered names, as before.
   *
   * @param {{receivedDevices?: Array<{duid?: string}>}} homedata
   */
  async addSharedRobotRoomNames(homedata) {
    const shared = new Set(
      this.normalizeArray(homedata?.receivedDevices).map((d) => d?.duid)
    );
    for (const device of this.getManagedHomeDevices(homedata)) {
      if (!shared.has(device.duid) || !this.api) {
        continue;
      }
      try {
        const response = await this.api.get(
          `user/deviceshare/query/${device.duid}/rooms`
        );
        const rooms = response?.data?.success ? response.data.result : [];
        for (const room of this.normalizeArray(rooms)) {
          const id = room?.id ?? room?.roomId;
          if (id !== undefined && typeof room?.name === "string") {
            this.roomIDs[id] = room.name;
          }
        }
      } catch (error) {
        this.log.debug(
          `Could not read the room names of ${this.describeDevice(device.duid)}, which is shared with this account: ${/** @type {any} */ (error)?.message || error}`
        );
      }
    }
  }

  /**
   * Merge LAN-discovered robots and open their local TCP connections.
   *
   * Deliberately runs after startup has completed: local transport is an
   * optimisation over the cloud path, not a prerequisite for it.
   *
   * @param {Promise<Record<string, string>>} localDiscovery
   * @param {Array<{duid: string}>} localKeyDevices
   * @param {number} [run] the start this attach belongs to
   */
  async attachLocalTransports(
    localDiscovery,
    localKeyDevices,
    run = this.currentRun
  ) {
    if (this.isCloudOnlyModeEnabled()) {
      return;
    }

    try {
      const discoveredDevices = await localDiscovery;
      // Shutdown ends the discovery window early, and resolves it.
      if (!this.isCurrentRun(run)) {
        return;
      }

      // merge udp discovered devices with local devices found via mqtt
      Object.entries(discoveredDevices).forEach(([duid, ip]) => {
        if (!Object.prototype.hasOwnProperty.call(this.localDevices, duid)) {
          this.localDevices[duid] = ip;
        }
      });
      this.log.debug(`localDevices: ${JSON.stringify(this.localDevices)}`);

      // Only the robots on the account with a local key. Discovery hears
      // every robot on the LAN, and `localDevices` keeps every address ever
      // heard, so iterating it opened a socket to a robot just removed from
      // the account, or skipped in the settings, and pinged it for good.
      for (const device of this.normalizeArray(localKeyDevices)) {
        const duid = device.duid;
        if (!Object.prototype.hasOwnProperty.call(this.localDevices, duid)) {
          await this.updateTransportDiagnostics(duid, {
            localDiscoveryState: "not-discovered",
            lastTransportReason: "missing-local-ip",
          });
          continue;
        }
        const ip = this.localDevices[duid];

        await this.updateTransportDiagnostics(duid, {
          localIp: ip,
          localDiscoveryState: "discovered",
        });
        if (!this.isCurrentRun(run)) {
          return;
        }
        await this.localConnector.createClient(duid, ip);
      }
    } catch (error) {
      // Local transport is best-effort; the cloud path stays available.
      this.log.debug(
        `Local transport attach failed; continuing on cloud transport: ${error?.message || error}`
      );
    }
  }

  async stopService() {
    try {
      // Latched before anything is torn down, so a retry callback that fires
      // mid-shutdown reads it as already set.
      this.stopped = true;
      await this.clearTimersAndIntervals();
      // Timers were the only thing shutdown used to stop. Both transports
      // stayed open, so frames kept arriving into disposed accessories and
      // the process could only ever be killed rather than exit.
      this.rr_mqtt_connector?.disconnect?.();
      this.localConnector?.destroyAllClients?.();
      // Teardown publishes the final disconnected diagnostics. Flush after it
      // so that snapshot reaches disk and its debounce timer is cleared too.
      this.flushPendingPersistedStates();
      // The hour not yet over is reported too, and its timer cleared.
      this.transportTally?.flush();
      // Nothing is coming back for these, and leaving them means every
      // caller still awaiting one hangs until Homebridge is killed.
      for (const [messageID, pending] of this.pendingRequests) {
        try {
          this.clearTimeout(pending?.timeout);
          // `abandon`, not `reject`: the stored reject now tells the give-up
          // register the robot answered, and at shutdown nothing did.
          (pending?.abandon ?? pending?.reject)?.(
            new Error("Homebridge is shutting down.")
          );
        } catch {
          // A rejected pending request that nobody is listening to any more
          // is exactly what shutdown looks like; it must not stop the rest.
        }
        this.pendingRequests.delete(messageID);
      }
      // B01 map requests keep their own 20-second timer outside
      // pendingRequests. Left alone, it fired after shutdown and ran the
      // live-room failure handling against a stopped adapter.
      for (const [duid, pending] of this.pendingB01MapRequests ?? []) {
        this.clearTimeout(pending?.timeout);
        try {
          pending?.reject?.(new Error("Homebridge is shutting down."));
        } catch {
          // Same as above: nobody listening is what shutdown looks like.
        }
        this.pendingB01MapRequests.delete(duid);
      }
      this.bInited = false;
    } catch (e) {
      // Not through catchError, which stays quiet once `stopped` is set.
      this.log.error(
        `Stopping the Roborock connection failed: ${/** @type {any} */ (e)?.stack || e}`
      );
    }
  }

  /**
   * Schedule a debounced disk flush for a chatty persisted state. The
   * in-memory copy is already current; the trailing flush (unref'd so it
   * never keeps the process alive) writes the LATEST value at most once
   * per PERSIST_FLUSH_DEBOUNCE_MS.
   * @param {string} id
   */
  schedulePersistFlush(id) {
    if (!this._pendingPersistFlushes) {
      this._pendingPersistFlushes = new Map();
    }
    if (this._pendingPersistFlushes.has(id)) {
      return;
    }
    const timer = setTimeout(() => {
      this._pendingPersistFlushes.delete(id);
      this.persistStateToDisk(id);
    }, PERSIST_FLUSH_DEBOUNCE_MS);
    if (typeof timer?.unref === "function") {
      timer.unref();
    }
    this._pendingPersistFlushes.set(id, timer);
  }

  /**
   * Write a persisted state file so only the Homebridge user can read it, also
   * when an older version left it readable by everyone.
   * @param {string} filePath
   * @param {string} contents
   */
  writeSecurePersistFile(filePath, contents) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSafely(filePath, contents);
  }

  /**
   * A state that could not be saved still counts for as long as Homebridge
   * runs, so this is said once per state and then only at debug: a full or
   * read-only disk would otherwise add a line for every reading of the account.
   * @param {string} id
   * @param {any} error
   */
  notePersistFailure(id, error) {
    this._persistFailures = this._persistFailures ?? new Set();
    const known = this._persistFailures.has(id);
    this._persistFailures.add(id);
    const line = `Could not save '${id}' in the Homebridge storage folder: ${error?.message || error}. The plugin keeps running with it in memory; it will be read again from Roborock after a restart.`;
    if (known) {
      this.log.debug(line);
    } else {
      this.log.warn(line);
    }
  }

  /** Write the current in-memory value of a persisted state to disk now. */
  persistStateToDisk(id) {
    try {
      const state = this.states[id];
      if (state === undefined) {
        return;
      }
      const persistPath = this.getPersistPath(id);
      this.writeSecurePersistFile(persistPath, JSON.stringify(state, null, 2));
    } catch (error) {
      this.log.debug(
        `Debounced persist of '${id}' failed: ${error?.message || error}`
      );
    }
  }

  /** Flush all pending debounced persists immediately (shutdown path). */
  flushPendingPersistedStates() {
    if (!this._pendingPersistFlushes) {
      return;
    }
    for (const [id, timer] of this._pendingPersistFlushes) {
      clearTimeout(timer);
      this.persistStateToDisk(id);
    }
    this._pendingPersistFlushes.clear();
  }

  async getUserData(loginApi) {
    try {
      if (this.isValidUserData(this.userData)) {
        this.log.info("Using session from config.");
        return this.userData;
      }

      const cachedState = await this.getStateAsync("UserData");
      if (cachedState && cachedState.val) {
        try {
          const cached = JSON.parse(cachedState.val);
          if (this.isValidUserData(cached)) {
            this.userData = cached;
            this.log.info("Using cached session from disk.");
            return cached;
          }
        } catch (error) {
          this.log.warn("Cached session is invalid and will be ignored.");
        }
      }

      if (!this.config.password) {
        this.log.error("Password is missing and no valid token is available.");
        return null;
      }

      // The start retry has no attempt cap, so its logins are capped here,
      // at python-roborock's rates: an outage on the login endpoint used to
      // cost one password login every 10 minutes for as long as it lasted.
      const now = this.now();
      const waitMs = roborockAuth.loginWaitMs(this.passwordLogins, now);
      if (waitMs > 0) {
        const wait =
          waitMs >= 2 * 3600000
            ? `${Math.ceil(waitMs / 3600000)} hour(s)`
            : `${Math.ceil(waitMs / 60000)} minute(s)`;
        throw Object.assign(
          new Error(
            `The plugin has logged in to Roborock with your password as often as is safe for now (too many attempts get sign-in blocked for 7 days), so it tries again in ${wait}.`
          ),
          { retryInMs: waitMs }
        );
      }
      const loginResult = await roborockAuth.signedLogin(loginApi, {
        email: this.config.username,
        password: this.config.password,
        server: this.loginServer,
      });
      // Only a login Roborock answered counts toward its limits: an attempt
      // that died on the network or on a proxy's error page never reached
      // the server that blocks sign-ins, and counting it let a three-hour
      // outage use up the day's budget.
      if (typeof loginResult?.code === "number") {
        this.passwordLogins = this.passwordLogins
          .filter((at) => now - at < 24 * 60 * 60 * 1000)
          .concat(now);
      }

      if (loginResult && loginResult.code === 200 && loginResult.data) {
        this.userData = loginResult.data;
        await this.setStateAsync("UserData", {
          val: JSON.stringify(this.userData),
          ack: true,
        });
        return this.userData;
      }

      throw roborockAuth.loginRefusedError(loginResult);
    } catch (error) {
      if (error?.retryInMs) {
        // Nothing was sent, so there is nothing to judge.
        throw error;
      }
      this.log.error(`Error in getUserData: ${error.message}`);
      // DO NOT THROW AWAY THE CACHED SESSION BECAUSE DNS WAS NOT UP YET.
      //
      // This used to delete both stored states for any failure at all, with
      // no distinction between "Roborock rejected your password" and
      // "getaddrinfo EAI_AGAIN". On a boot where the router is still coming
      // up, that destroyed the only offline device-list snapshot the plugin
      // has — state it did not need to touch to recover.
      //
      // Only a refusal invalidates the stored session. A transport failure
      // means we learned nothing about whether the credentials are good.
      if (this.isCredentialRejection(error)) {
        await this.deleteStateAsync("HomeData");
        await this.deleteStateAsync("UserData");
      } else {
        this.log.debug(
          "Keeping the saved session: this looks like a network or Roborock-side failure rather than a credential rejection."
        );
      }
      throw error;
    }
  }

  /**
   * Did Roborock actually refuse these credentials, or did we simply fail to
   * ask?
   *
   * Errs towards keeping the session: an unrecognised failure is treated as
   * transport, because deleting a good session costs the user a re-login
   * while keeping a dead one costs one extra failed request.
   *
   * @param {any} error
   */
  isCredentialRejection(error) {
    // A login answer (loginRefusedError): only a known credential refusal.
    if (error?.refusal !== undefined) {
      return Boolean(error.refusal?.credentials);
    }
    const code = Number(error?.code ?? error?.status);
    if ([2012, 2008, 2018, 2010].includes(code)) {
      return true;
    }
    const message = String(error?.message || error).toLowerCase();
    if (
      /(^|[^a-z])(enotfound|eai_again|econnrefused|econnreset|etimedout|ehostunreach|enetunreach|socket hang up|network|timeout)/.test(
        message
      )
    ) {
      return false;
    }
    return /(login failed|invalid|unauthor|password|credential|token)/.test(
      message
    );
  }

  isValidUserData(userdata) {
    return userdata && userdata.token && userdata.rriot;
  }

  async getNetworkInfo() {
    // One round-trip per robot, all independent: probing them in parallel
    // turns N sequential cloud/LAN waits into one at startup. Failures are
    // already handled inside getParameter, but allSettled keeps a rejection
    // from one robot from skipping the others.
    await Promise.allSettled(
      this.devices
        .filter((device) => this.hasInitializedVacuum(device.duid))
        .map((device) =>
          this.vacuums[device.duid].getParameter(
            device.duid,
            "get_network_info"
          )
        )
    );
  }

  async createDevices() {
    const devices = this.devices;
    this.initializedVacuumDuids.clear();
    // A robot no longer on the account keeps no runtime. Its intervals were
    // cleared before this start; nothing may poll it again.
    for (const duid of Object.keys(this.vacuums)) {
      if (!devices.some((device) => device.duid === duid)) {
        delete this.vacuums[duid];
      }
    }

    for (const device of devices) {
      const duid = device.duid;
      const name = device.name;

      this.log.debug(`Creating device: ${name} with duid: ${duid}`);

      // B01/Q7 robots are cloud/MQTT-only: mark them remote up front so the
      // transport layer never attempts local TCP connections to them. The
      // reason travels with the mark so the report says "this protocol has no
      // LAN surface" rather than inventing a LAN connection that failed.
      if (b01Q7Adapter.isB01Protocol(device.pv)) {
        await this.markDeviceRemote(
          duid,
          b01Q7Adapter.B01_CLOUD_ONLY_REMOTE_REASON
        );
      }

      const robotModel = this.getProductAttribute(duid, "model");

      // model must start with "roborock.vacuum."
      if (!this.isSupportedVacuumModel(robotModel)) {
        this.log.warn(
          `Unsupported vacuum model '${robotModel || "unknown"}' for device ${this.describeDevice(duid)}; skipping initialization.`
        );
        continue;
      }

      this.vacuums[duid] = new vacuum_class(this, robotModel);
      this.initializedVacuumDuids.add(duid);
      this.vacuums[duid].name = name;
      this.vacuums[duid].features = new deviceFeatures(
        this,
        device.featureSet,
        device.newFeatureSet,
        duid
      );

      await this.vacuums[duid].features.processSupportedFeatures();

      await this.vacuums[duid].setUpObjects(duid);

      // sub to all commands of this robot
      this.subscribeStates("Devices." + duid + ".commands.*");
      this.subscribeStates("Devices." + duid + ".reset_consumables.*");
      this.subscribeStates("Devices." + duid + ".programs.startProgram");
      this.subscribeStates("Devices." + duid + ".deviceInfo.online");
    }

    // The B01 status loop is deliberately NOT started here. Its device gate
    // reads initializedVacuumDuids, which is only fully populated at this
    // point, so this looked like the earliest safe place — but the loop polls
    // immediately, and a B01 request is cloud-only by construction, and the
    // caller does not wait for the MQTT session until after this method
    // returns. The first status of every single startup was therefore refused
    // with "cloud unavailable". It is started by the caller instead, straight
    // after that wait.
  }

  async initializeDeviceUpdates() {
    this.log.debug(`initializeDeviceUpdates`);

    const devices = this.devices;
    // Each robot's first poll is a chain of round-trips to that robot alone.
    // Running the chains for different robots concurrently keeps a
    // multi-robot startup as fast as a single-robot one; the timers below are
    // still wired up in order, only the initial reads overlap.
    const initialPolls = [];

    for (const device of devices) {
      const duid = device.duid;
      if (!this.hasInitializedVacuum(duid)) {
        continue;
      }

      const robotModel = this.getProductAttribute(duid, "model");

      // The starter functions store the REAL interval handles on the vacuum
      // (self-clearing on restart). Historically the properties held the
      // starter functions themselves, so clearInterval() calls were no-ops
      // and the "restart when missing" check could never fire — one offline
      // flap killed polling forever.
      this.startMainUpdateInterval(duid, device.online);

      this.vacuums[duid].getStatusIntervall = () => {
        // B01/Q7 status is owned by the dedicated 15s loop; the per-device
        // tick would only burn cycles hitting the attempt throttle.
        if (this.isB01Device(duid)) {
          return null;
        }
        this.clearInterval(this.vacuums[duid].getStatusIntervalHandle);
        this.vacuums[duid].getStatusIntervalHandle = this.setInterval(
          this.getStatus.bind(this),
          CLASSIC_STATUS_TICK_MS,
          duid
        );
        return this.vacuums[duid].getStatusIntervalHandle;
      };

      if (device.online) {
        this.log.debug(`${duid} online. Starting getStatusIntervall.`);
        this.vacuums[duid].getStatusIntervall(); // actually start getStatusIntervall()
      }

      // THE TILE WAITS FOR NONE OF THIS, SO IT MUST NOT WAIT FOR ANY OF IT.
      //
      // `initializeDeviceUpdates` used to await the whole first parameter
      // cycle for every robot - 8 serial round-trips per classic robot, each
      // able to spend its full 10-second timeout on a robot that does not
      // answer locally - and only then did the caller set `bInited`, fire the
      // Homebridge callback, and register the Matter accessories. On a home
      // network that added a few seconds to startup. On a robot with a dead
      // local link it kept the vacuum out of Apple Home for over a minute
      // after every restart, for readings of consumable hours and carpet
      // mode that no tile displays.
      //
      // The cycle still runs once at start; it just runs behind the tiles.
      void this.updateDataMinimumData(
        duid,
        this.vacuums[duid],
        robotModel
      ).catch((error) => {
        this.log.debug(
          `Initial parameter cycle failed for ${this.describeDevice(duid)}: ${
            /** @type {any} */ (error)?.message || error
          }`
        );
      });

      // What the tile IS waiting for is one real status. The classic poller
      // is a plain interval, so its first tick used to land 15 seconds after
      // start and the tile showed the cloud snapshot until then; the B01 loop
      // already fires its first read immediately for exactly this reason.
      // Each robot's first status is awaited, in parallel across robots and
      // capped, so registration waits for fresh state but never for a robot
      // that will not answer.
      if (!this.isB01Device(duid)) {
        initialPolls.push(
          Promise.race([
            this.getStatus(duid),
            new Promise((resolve) => {
              const timer = setTimeout(resolve, INITIAL_STATUS_WAIT_CAP_MS);
              if (typeof timer?.unref === "function") {
                timer.unref();
              }
            }),
          ])
        );
      }
    }

    await Promise.allSettled(initialPolls);
  }

  getProductAttribute(duid, attribute) {
    const device = this.getVacuumDeviceData(duid);
    const deviceValue = this.getDeviceAttribute(device, attribute);
    if (deviceValue !== null) {
      return deviceValue;
    }

    const products = this.getKnownProducts();
    const productID = device?.productId;
    const product = products.find((entry) => entry.id == productID);

    if (!product) {
      return null;
    }

    const productValue = this.getDeviceAttribute(product, attribute);
    return productValue !== null ? productValue : null;
  }

  getVacuumSchemaCodes(duid) {
    const productId = this.getVacuumDeviceInfo(duid, "productId");
    const product = this.getProductData(productId);
    return this.normalizeArray(product?.schema)
      .map((schema) => schema?.code)
      .filter((code) => typeof code == "string" && code.trim());
  }

  hasVacuumSchemaCode(duid, codes) {
    const requestedCodes = Array.isArray(codes) ? codes : [codes];
    const schemaCodes = new Set(this.getVacuumSchemaCodes(duid));
    return requestedCodes.some((code) => schemaCodes.has(code));
  }

  hasVacuumFeature(duid, features) {
    const requestedFeatures = Array.isArray(features) ? features : [features];
    const featureList = this.vacuums[duid]?.features?.getFeatureList?.();
    if (!featureList) {
      return false;
    }

    return requestedFeatures.some((feature) => Boolean(featureList[feature]));
  }

  getMatterCleanModeCapabilities(duid) {
    // Q7-series (B01) robots use a manually filled water tank on the robot
    // with no electronic mop/water control, so Matter must never expose mop
    // modes for them regardless of what the generic cloud schema claims.
    // Suction (Q7 "wind") is controllable via the B01 adapter.
    if (this.isB01Device(duid)) {
      return {
        // Q7 robots mop with a manually filled tank: expose the mop/vacuum
        // mode switch, but never water-level status or control.
        canVacuum: true,
        canMop: true,
        canControlFanPower: true,
        // The B01 wire protocol defines five wind levels; level 5 is the
        // Max+ boost (v1 fan power 108 via the adapter translation).
        canMaxPlusFanPower: true,
        canControlWater: false,
      };
    }

    const canControlFanPower =
      this.hasVacuumSchemaCode(duid, "fan_power") ||
      this.getVacuumDeviceStatus(duid, "fan_power") !== "";
    const hasWaterModeSchema = this.hasVacuumSchemaCode(duid, [
      "water_box_mode",
      "water_box_custom_mode",
    ]);
    const hasMopSchema = this.hasVacuumSchemaCode(duid, [
      "mop_mode",
      "mop_forbidden_enable",
    ]);
    const hasMopFeature = this.hasVacuumFeature(duid, [
      "isSupportedWaterMode",
      "isShakeMopSetSupported",
      "isElectronicWaterBoxSupported",
      "isCleanRouteFastModeSupported",
      "isMopForbiddenSupported",
      "isShakeMopStrengthSupported",
      "isWaterBoxSupported",
    ]);

    return {
      canVacuum: true,
      canMop: hasWaterModeSchema || hasMopSchema || hasMopFeature,
      canControlFanPower,
      // Max+ (fan power 108) only where the upstream-vetted per-model
      // feature data confirms the level (e.g. S8 Pro Ultra) — field
      // reports with diagnostics exports extend the list.
      canMaxPlusFanPower: supportsMaxPlusFanPower(
        this.getProductAttribute(duid, "model")
      ),
      // Q7/B01 returns above, so it never gets SmartPlan.
      canSmartPlan: supportsSmartPlan(
        this.vacuums[duid]?.features?.featuresStr
      ),
      canControlWater:
        hasWaterModeSchema ||
        this.hasVacuumFeature(duid, [
          "isSupportedWaterMode",
          "isShakeMopSetSupported",
          "isElectronicWaterBoxSupported",
          "isShakeMopStrengthSupported",
        ]),
    };
  }

  supportsDustCollection(duid) {
    const dockType = Number(this.getVacuumDeviceStatus(duid, "dock_type"));
    // 20 (upstream `k1s_dock`, the a185 Qrevo CurvX) is here because its owner
    // confirmed the auto-empty in issue #6, not because upstream names the
    // code. 16 (Saros 10R) is here because python-roborock 7.35 tried start and
    // stop on one. Upstream names more; none of those has a report from a real
    // robot, so none of them is here. Keep this set and
    // `processDockType()` in step — a code in one but not the other is a dock
    // that either offers a switch it cannot drive or hides one it can.
    const autoEmptyDockTypes = new Set([1, 3, 5, 6, 7, 8, 9, 16, 20]);

    return (
      autoEmptyDockTypes.has(dockType) ||
      this.hasVacuumFeature(duid, "isDustCollectionSettingSupported") ||
      // A Q10 reports no dock type; it pushes its auto-empty setting
      // (dpDustSwitch) only when its dock can empty (b01Q10Adapter).
      (this.b01Family(duid) === b01Q7Adapter.B01_FAMILY.Q10 &&
        this.getLastKnownLiveStatus(duid)?.auto_dust_collection !== undefined)
    );
  }

  buildCommandOptions(options, extraDefaults = {}) {
    const waitForResult = Boolean(options.waitForResult);
    const commandOptions = waitForResult
      ? { ...extraDefaults, ...options, throwOnError: true }
      : { ...extraDefaults, ...options };

    return { waitForResult, commandOptions };
  }

  /**
   * The caller races this whole sequence against a single window and sends the
   * start command the moment it closes, so a command that is merely *started*
   * inside the window buys nothing. Each command therefore gets whatever is
   * left of the window rather than a fixed per-command timeout.
   *
   * @param {number | undefined} prepWindowMs The caller's window, if it has one.
   * @returns {{ timeoutFor: () => number | null }} `timeoutFor` returns the
   *   timeout to give the next command, or `null` when there is no time left —
   *   in which case the command must be skipped and reported, never sent. A
   *   non-positive `requestTimeoutMs` is not an override to messageQueueHandler:
   *   it silently restores that layer's own ten-second default, which is four
   *   times the whole window.
   */
  createMatterCleanModePrepBudget(prepWindowMs) {
    const windowMs = Number(prepWindowMs);
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      return { timeoutFor: () => MATTER_CLEAN_MODE_COMMAND_TIMEOUT_MS };
    }

    const deadline = Date.now() + windowMs - MATTER_CLEAN_MODE_PREP_MARGIN_MS;

    return {
      timeoutFor: () => {
        const remaining = deadline - Date.now();
        return remaining > 0
          ? Math.min(MATTER_CLEAN_MODE_COMMAND_TIMEOUT_MS, remaining)
          : null;
      },
    };
  }

  /**
   * Every way the prep can end without the robot having confirmed the mode the
   * user picked reports through here, at warn.
   *
   * At warn level on purpose. The clean is about to start and the Matter tile
   * will report the mode the user selected, so a silent partial apply leaves
   * the tile stating something the robot is not doing. That mismatch is exactly
   * what took two rounds of #8 to pin down, and the log is where the next
   * person will look. Reaching it from one place is what stops a new exit path
   * from being silent by omission — the "no water command detected" branch was
   * debug-only, and that is precisely the case where the mop ran anyway.
   *
   * It also returns what it reported, because the caller has to act on it and
   * previously could not: this method resolves normally on a partial apply, so
   * "sent and acknowledged" and "sent, unconfirmed, robot may keep its previous
   * settings" arrived at the caller as the same `undefined`. Measured in #8
   * (skmzwanke, Saros 10, 18 Aug 2026): the water mode went unconfirmed, the
   * robot kept mopping, and Apple Home was pinned to the Vacuum he had asked
   * for — so the plugin hid the very failure this warning announces.
   *
   * `cleanTypeConfirmed` answers only the question the caller needs to ask, and
   * an unconfirmed suction level does not disturb it: it is a level inside the
   * type, not the type.
   *
   * @param {string} duid
   * @param {string[]} unconfirmedSettings
   * @returns {{ unconfirmedSettings: string[], cleanTypeConfirmed: boolean }}
   */
  reportUnconfirmedMatterCleanModeSettings(
    duid,
    unconfirmedSettings,
    context = "before starting"
  ) {
    const reported = [...new Set(unconfirmedSettings)];
    const result = {
      unconfirmedSettings: reported,
      cleanTypeConfirmed: !reported.some((label) =>
        MATTER_CLEAN_TYPE_PREP_LABELS.has(label)
      ),
    };

    if (reported.length === 0) {
      return result;
    }

    this.log.warn(
      `Roborock did not confirm the ${reported.join(" and ")} for ${this.describeDevice(duid)} ${context}; the robot may keep its previous settings for this run, so the clean may not match the mode selected in your controller.`
    );

    return result;
  }

  /**
   * Make the robot match the clean mode the controller is displaying, before a
   * Matter-initiated start.
   *
   * Resolves rather than rejecting on a partial apply — the start command is
   * sent either way — so the resolved value is the only place the caller can
   * learn whether the user's clean TYPE actually landed.
   *
   * @param {string} duid
   * @param {{ cleanMode?: number, fanPower?: number, waterBoxMode?: number, mopRoute?: number }} settings
   * @param {Record<string, unknown>} [options]
   * @returns {Promise<{ unconfirmedSettings: string[], cleanTypeConfirmed: boolean }>}
   */
  async applyMatterCleanModeSettings(duid, settings, options = {}) {
    const {
      prepWindowMs,
      context = "before starting",
      ...commandInput
    } = options ?? {};
    const budget = this.createMatterCleanModePrepBudget(prepWindowMs);
    const { commandOptions } = this.buildCommandOptions(commandInput, {
      requestTimeoutMs: MATTER_CLEAN_MODE_COMMAND_TIMEOUT_MS,
    });
    const unconfirmedSettings = [];

    // Returns null when the window has closed. The caller must then skip the
    // command: sending it would hand the transport a timeout nobody is waiting
    // for, which is the shape of the original defect.
    const takeCommandOptions = (label) => {
      const requestTimeoutMs = budget.timeoutFor();
      if (requestTimeoutMs === null) {
        unconfirmedSettings.push(label);
        this.log.debug(
          `Matter clean mode ${label} for ${duid} was not sent: the prep window closed before its turn.`
        );
        return null;
      }

      return { ...commandOptions, requestTimeoutMs };
    };

    // Q7/B01: the robot has a native clean-type concept (vacuum / mop /
    // vacuum+mop via the `mode` property), so apply the Matter selection
    // directly. The v1-style workarounds (fan power OFF to fake mop-only,
    // water box modes) do not apply — Q7 water is a manual tank.
    if (this.isB01Device(duid)) {
      // These used to go through startCommand(), whose SIMPLE_VACUUM_COMMANDS
      // allow-list contains neither `set_clean_type` nor `set_custom_mode` —
      // so both fell through to `Command ... not found.` and nothing was ever
      // sent to the robot. Mathias' own Homebridge log has carried that line
      // since 2026-07-13. runMatterSettingCommand is the same path the classic
      // (non-B01) branch below already uses: it goes straight to
      // vacuum.command and reports unsupported results as errors.
      //
      // The value stays wrapped in an array on purpose. Matter clean mode 0 is
      // a valid selection (vacuum), and vacuum.command's default branch tests
      // `if (value && ...)` — a bare 0 is falsy and would silently be sent as
      // an empty parameter list, which b01Q7Adapter then drops entirely.
      // The clean type carries the user's choice on this dialect, so it goes
      // first and gets the window before the suction level, which is only a
      // level inside the chosen type.
      if (Number.isInteger(settings?.cleanMode)) {
        const cleanTypeOptions = takeCommandOptions("clean type");
        if (cleanTypeOptions) {
          try {
            await this.runMatterSettingCommand(
              duid,
              "set_clean_type",
              [settings.cleanMode],
              cleanTypeOptions
            );
          } catch (error) {
            this.rememberUnsupportedMatterSettingCommand(
              duid,
              "set_clean_type",
              error
            );
            unconfirmedSettings.push("clean type");
            this.log.debug(
              `B01 clean-type command failed for ${duid}; continuing with the start command. ${error.message || error}`
            );
          }
        }
      }

      const fanPower = settings?.fanPower;
      if (Number.isInteger(fanPower) && fanPower !== 105) {
        const fanOptions = takeCommandOptions("suction level");
        if (fanOptions) {
          try {
            await this.runMatterSettingCommand(
              duid,
              "set_custom_mode",
              [fanPower],
              fanOptions
            );
          } catch (error) {
            this.rememberUnsupportedMatterSettingCommand(
              duid,
              "set_custom_mode",
              error
            );
            unconfirmedSettings.push("suction level");
            this.log.debug(
              `B01 suction command failed for ${duid}; continuing with the start command. ${error.message || error}`
            );
          }
        }
      }

      return this.reportUnconfirmedMatterCleanModeSettings(
        duid,
        unconfirmedSettings,
        context
      );
    }

    // The water command goes first, and no failure below cancels a later
    // command.
    //
    // On a v1 robot the difference between "Vacuum" and "Vacuum and mop" IS
    // the water-box mode: selecting Vacuum sends water-box OFF. Fan power is a
    // suction level *within* the chosen mode. The fan command used to run
    // first and, on timeout, return — skipping the water command entirely. So
    // skmzwanke selected Vacuum in Apple Home, the fan command timed out after
    // two seconds, the water command was never sent, and his Saros 10 ran a
    // vacuum-and-mop over the room he had asked to be vacuumed (#8). A
    // cosmetic command that did not answer in time cancelled the one that
    // carried the user's actual choice.
    //
    // Dropping the early return cannot run the start command late: the caller
    // races this whole sequence against its own prep timeout, which is what
    // bounds the delay. The early return was buying latency protection that
    // was already paid for one level up.
    //
    // Ordering alone was not enough, though, and skmzwanke's 3.4.8 log shows
    // why: up to three commands are sent one after another, each with a
    // two-second timeout, inside a window of 2500 ms. The water command was
    // started but not finished when the window closed, so the start command
    // still overtook the command carrying his "vacuum only" choice and the
    // robot mopped. Sizing each command against what is LEFT of the window is
    // what makes the order matter — the mode-carrying command now gets the
    // window, and a cosmetic one that no longer fits is reported, not started.
    if (Number.isInteger(settings?.waterBoxMode)) {
      const waterCommands = this.getMatterWaterModeCommandCandidates(duid);

      if (waterCommands.length === 0) {
        // Reached only when the plugin believes water is controllable — i.e.
        // Apple Home is offering mop modes — but has no command left to send.
        // That is the user's clean mode silently not happening, so it reports.
        unconfirmedSettings.push("water mode");
        this.log.debug(
          `Matter clean mode requested water mode ${settings.waterBoxMode} for ${duid}, but no supported Roborock water command was detected.`
        );
      } else {
        const waterOptions = takeCommandOptions("water mode");
        if (waterOptions) {
          try {
            await this.runFirstMatterSettingCommand(
              duid,
              waterCommands,
              settings.waterBoxMode,
              waterOptions,
              budget
            );
          } catch (error) {
            unconfirmedSettings.push("water mode");
            this.log.debug(
              `Matter clean mode water commands failed for ${duid}; continuing with start command. ${error.message || error}`
            );
          }
        }
      }
    }

    // Sent only to leave SmartPlan or Custom, whose route the robot keeps
    // otherwise. After the water, which carries the clean type and keeps the
    // window (#8); before the suction level, which is a level inside it.
    if (Number.isInteger(settings?.mopRoute)) {
      const routeOptions = takeCommandOptions("mop route");
      if (routeOptions) {
        try {
          await this.runMatterSettingCommand(
            duid,
            "set_mop_mode",
            settings.mopRoute,
            routeOptions
          );
        } catch (error) {
          this.rememberUnsupportedMatterSettingCommand(
            duid,
            "set_mop_mode",
            error
          );
          unconfirmedSettings.push("mop route");
          this.log.debug(
            `Matter clean mode mop route command failed for ${duid}; continuing with start command. ${error.message || error}`
          );
        }
      }
    }

    if (
      Number.isInteger(settings?.fanPower) &&
      this.getMatterCleanModeCapabilities(duid).canControlFanPower
    ) {
      const fanLabel =
        settings.fanPower === MATTER_SMART_PLAN_FAN_POWER
          ? "SmartPlan"
          : "suction level";
      const fanOptions = takeCommandOptions(fanLabel);
      if (fanOptions) {
        try {
          await this.runMatterSettingCommand(
            duid,
            "set_custom_mode",
            settings.fanPower,
            fanOptions
          );
        } catch (error) {
          this.rememberUnsupportedMatterSettingCommand(
            duid,
            "set_custom_mode",
            error
          );
          unconfirmedSettings.push(fanLabel);
          this.log.debug(
            `Matter clean mode fan command failed for ${duid}; continuing with start command. ${error.message || error}`
          );
        }
      }
    }

    return this.reportUnconfirmedMatterCleanModeSettings(
      duid,
      unconfirmedSettings,
      context
    );
  }

  getMatterWaterModeCommandCandidates(duid) {
    const commands = [];

    if (this.hasVacuumSchemaCode(duid, "water_box_mode")) {
      commands.push("set_water_box_mode");
      commands.push("set_water_box_custom_mode");
    }

    if (
      this.hasVacuumSchemaCode(duid, "water_box_custom_mode") ||
      this.hasVacuumFeature(duid, [
        "isSupportedWaterMode",
        "isShakeMopSetSupported",
        "isElectronicWaterBoxSupported",
        "isShakeMopStrengthSupported",
      ])
    ) {
      commands.push("set_water_box_custom_mode");
    }

    if (
      commands.length === 0 &&
      this.getMatterCleanModeCapabilities(duid).canControlWater
    ) {
      commands.push("set_water_box_custom_mode");
    }

    return [...new Set(commands)].filter(
      (command) =>
        !this.matterUnsupportedSettingCommands.has(
          this.getMatterSettingCommandKey(duid, command)
        )
    );
  }

  async runFirstMatterSettingCommand(
    duid,
    commands,
    value,
    options = {},
    budget = null
  ) {
    let lastError = null;

    for (const [attempt, command] of commands.entries()) {
      // Each fallback costs another timeout out of the same window, so it is
      // re-sized here too. The first attempt keeps the timeout the caller
      // already budgeted for it.
      let attemptOptions = options;
      if (budget && attempt > 0) {
        const requestTimeoutMs = budget.timeoutFor();
        if (requestTimeoutMs === null) {
          this.log.debug(
            `Matter clean mode command ${command} was not tried for ${duid}: the prep window closed before the fallback's turn.`
          );
          break;
        }
        attemptOptions = { ...options, requestTimeoutMs };
      }

      try {
        await this.runMatterSettingCommand(
          duid,
          command,
          value,
          attemptOptions
        );
        return;
      } catch (error) {
        lastError = error;
        const canTryFallback =
          this.shouldRememberUnsupportedMatterCommand(error);
        if (canTryFallback) {
          this.rememberUnsupportedMatterSettingCommand(duid, command, error);
          this.log.debug(
            `Matter clean mode command ${command} failed for ${duid}; trying another water command if available. ${error.message || error}`
          );
          continue;
        }

        this.log.debug(
          `Matter clean mode command ${command} failed for ${duid}; not trying fallback commands before start. ${error.message || error}`
        );
        throw error;
      }
    }

    if (lastError) {
      throw lastError;
    }
  }

  /**
   * Whether the robot has the Q7 cleaning preferences: "Passes" (clean each
   * area once or twice) and "Route" (balanced or deep). Q7 family only. The
   * Q10 speaks another dialect, and v1 robots set their repeat per segment
   * clean rather than as a robot-wide default.
   * @param {string} duid
   * @returns {boolean}
   */
  supportsQ7CleanPreferences(duid) {
    return (
      this.isB01Device(duid) &&
      this.b01Family(duid) === b01Q7Adapter.B01_FAMILY.Q7
    );
  }

  /**
   * Set one Q7 cleaning preference on the robot, as the Roborock app does:
   * a robot-wide default that every later clean uses until it is changed
   * again. Resolves once the robot acknowledged the write; throws otherwise.
   *
   * @param {string} duid
   * @param {"cleanRepeat" | "cleanPath"} preference
   * @param {boolean} enabled true for two passes / Deep+ (tighter, overlapping passes)
   * @param {object} [options] command options, forwarded
   */
  async setQ7CleanPreference(duid, preference, enabled, options = {}) {
    if (!this.supportsQ7CleanPreferences(duid)) {
      throw new Error(
        `${this.describeDevice(duid)} has no Q7 cleaning preferences.`
      );
    }

    const command =
      preference === "cleanRepeat"
        ? "set_clean_repeat"
        : preference === "cleanPath"
          ? "set_clean_path_preference"
          : null;
    if (!command) {
      throw new Error(`Unknown Q7 cleaning preference: ${preference}`);
    }
    const field =
      preference === "cleanRepeat" ? "clean_repeat" : "clean_path_preference";
    const value = enabled ? 1 : 0;

    // runMatterSettingCommand only warns and returns when the connection is
    // still starting, and the caller would then record a write that was
    // never sent: the switch would show the new value, the robot the old.
    if (!this.isInited()) {
      throw new Error(
        `The Roborock connection for ${this.describeDevice(duid)} has not finished starting up, so the setting was not sent.`
      );
    }

    // Wrapped in an array for the same reason as set_clean_type: a bare 0 is
    // falsy, and vacuum.command would send it as an empty parameter list.
    await this.runMatterSettingCommand(duid, command, [value], {
      ...options,
      throwOnError: true,
    });

    // The robot acknowledged it: remember the value now so a read in the
    // next few seconds does not answer with the old one, then ask for a
    // fresh status so the poll confirms it from the robot's own word.
    this.rememberB01LiveStatus(duid, { [field]: value });
    void Promise.resolve()
      .then(() => this.refreshB01Status(duid, { force: true }))
      .catch(() => undefined);
  }

  /**
   * The robot's last reported Q7 cleaning preference, or null when it has
   * not reported one.
   * @param {string} duid
   * @param {"cleanRepeat" | "cleanPath"} preference
   * @returns {boolean | null}
   */
  getQ7CleanPreference(duid, preference) {
    const status = this._b01StatusState?.get(duid)?.lastV1Status;
    // Read from the B01 status cache only: these two fields exist nowhere
    // else, so the v1 fallbacks of getLastKnownLiveStatus have nothing to add.
    const field =
      preference === "cleanRepeat" ? "clean_repeat" : "clean_path_preference";
    const value = status?.[field];
    return value === 0 || value === 1 ? value === 1 : null;
  }

  async runMatterSettingCommand(duid, command, value, options = {}) {
    if (!this.isInited()) {
      this.log.warn(
        `Command for ${this.describeDevice(duid)} was dropped because the Roborock connection has not finished starting up. Try again in a few seconds.`
      );
      return;
    }

    const vacuum = this.vacuums[duid];
    if (!vacuum || typeof vacuum.command != "function") {
      throw new Error(
        `Vacuum ${this.describeDevice(duid)} is not initialized.`
      );
    }

    const result = await vacuum.command(duid, command, value, options);
    if (this.shouldRememberUnsupportedMatterCommand(result)) {
      throw new Error(
        `${command} returned unsupported result: ${JSON.stringify(result)}`
      );
    }
    return result;
  }

  getMatterSettingCommandKey(duid, command) {
    return `${duid}:${command}`;
  }

  rememberUnsupportedMatterSettingCommand(duid, command, error) {
    if (this.shouldRememberUnsupportedMatterCommand(error)) {
      this.matterUnsupportedSettingCommands.add(
        this.getMatterSettingCommandKey(duid, command)
      );
    }
  }

  shouldRememberUnsupportedMatterCommand(error) {
    const message = `${error?.message || error || ""}`.toLowerCase();
    return [
      "unsupported",
      "not supported",
      "unknown method",
      "unknown_method",
      "method not found",
      "invalid method",
      "unknown parameter",
    ].some((pattern) => message.includes(pattern));
  }

  /**
   * Self-healing capability detection for periodic poll commands: once a
   * robot definitively answers a request with an "unsupported"-class error,
   * the command is skipped for that device until the next restart (firmware
   * updates get a fresh probe). Timeouts and transport errors never count.
   * @param {string} duid @param {string} parameter
   */
  isPollCommandUnsupported(duid, parameter) {
    return this.unsupportedPollCommands.has(`${duid}:${parameter}`);
  }

  /**
   * @param {string} duid @param {string} parameter @param {unknown} error
   * @returns {boolean} true when the error was an unsupported-class answer
   * and has been remembered (the caller can stop treating it as a failure).
   */
  rememberUnsupportedPollCommand(duid, parameter, error) {
    if (!this.shouldRememberUnsupportedMatterCommand(error)) {
      return false;
    }
    const key = `${duid}:${parameter}`;
    if (!this.unsupportedPollCommands.has(key)) {
      this.unsupportedPollCommands.add(key);
      // `|| duid` used to put a raw 22-character id in front of the user
      // whenever the product lookup missed, and laundering it through a local
      // variable hid that from the log-naming rule.
      const model = this.getProductAttribute(duid, "model") || "unknown model";
      this.log.debug(
        `${this.describeDevice(duid)} (${model}) answered '${parameter}' with an unsupported-method error; that request is skipped for this robot until the next restart.`
      );
    }
    return true;
  }

  /**
   * Is it time to re-read a robot's slow-changing parameters?
   *
   * The first cycle after start always qualifies (nothing recorded yet), so a
   * fresh process still reads everything once - in the background, off the
   * startup critical path.
   *
   * @param {string} duid
   */
  isSlowParameterPollDue(duid) {
    const last = this.lastSlowParameterPollAt.get(duid) ?? 0;
    return Date.now() - last >= this.getRequestPolicy().slowParameterGapMs;
  }

  /** @param {string} duid */
  markSlowParameterPoll(duid) {
    this.lastSlowParameterPollAt.set(duid, Date.now());
  }

  /**
   * Forget a robot's slow-lane stamp so the next cycle re-reads everything.
   * Used when something the slow lane owns is known to have changed - a
   * schedule written from Apple Home, a diagnostics export asking for fresh
   * numbers.
   *
   * @param {string} duid
   */
  requestSlowParameterPoll(duid) {
    this.lastSlowParameterPollAt.delete(duid);
  }

  /**
   * Poll one v1 parameter, unless the robot speaks a dialect that has no
   * answer for it. Every periodic probe goes through here so the rule holds
   * for probes added later, not just the three that were reported.
   * @param {string} duid @param {any} vacuum @param {string} method
   * @param {boolean} isB01
   * @returns {Promise<any>}
   */
  async pollParameter(duid, vacuum, method, isB01) {
    if (isB01 && !b01Q7Adapter.canAnswerV1Method(method)) {
      const key = `${duid}:${method}`;
      if (!this.skippedDialectPolls.has(key)) {
        this.skippedDialectPolls.add(key);
        this.log.debug(
          `Not polling '${method}' for ${this.describeDevice(duid)}: the Q7/B01 dialect has no equivalent request, so the robot could only ever reject it.`
        );
      }
      return undefined;
    }

    if (this.unansweredMethods.shouldSkip(duid, method)) {
      return undefined;
    }

    // Claim this request, then just send it.
    //
    // Until 3.32.0 this wrapped the call in a try/catch and reported the
    // outcome itself. That never worked: `vacuum.getParameter` swallows its
    // own errors — its catch calls `catchError`, which only logs — and
    // resolves `undefined`. So the catch here was unreachable, every timeout
    // looked like a success, and `noteMethodAnswered` actively RESET the
    // counter on each failed poll. Measured: 20 consecutive timeouts produced
    // 0 entries in the register, and a robot that had finally been left alone
    // was told "answers get_room_mapping again" on the retry that timed out.
    //
    // The register is now fed by messageQueueHandler, the only place that
    // knows whether a reply arrived. All this has to do is say which requests
    // it is entitled to skip.
    this.unansweredMethods.govern(duid, method);
    return vacuum.getParameter(duid, method);
  }

  /**
   * A V1 request was answered over the cloud: python-roborock's
   * `HealthManager.on_success`. B01 replies and refusals do not get here, so
   * a Q7 answering every 15 seconds cannot hide a V1 robot's silence.
   *
   * @returns {void}
   */
  noteCloudReply() {
    this.cloudSessionHealth.consecutiveSilences = 0;
  }

  /**
   * A V1 cloud request timed out while MQTT reported itself connected.
   *
   * python-roborock's HealthManager exists for exactly this — "the MQTT
   * connection appears to be alive but no messages are being received" — and
   * restarts the session after 3 timeouts in a row, at most once every 30
   * minutes. This plugin only ever reconnected when mqtt.js said the link was
   * DOWN, so a session that stayed up and went quiet stayed quiet: CooperCGN's
   * log in #28 counts 574 cloud messages by 08:54 and 576 by 12:11, while his
   * robot started, paused and docked in between, and @pponce measured a
   * recreated session answering again within 369 ms (#27). Same rule here.
   *
   * @returns {boolean} whether a restart was started
   */
  noteCloudSilence() {
    if (this.stopped) {
      return false;
    }
    const health = this.cloudSessionHealth;
    health.consecutiveSilences += 1;
    if (health.consecutiveSilences < CLOUD_SILENCES_BEFORE_SESSION_RESTART) {
      return false;
    }
    const restarted = this.restartCloudSession(
      `${health.consecutiveSilences} cloud requests in a row went unanswered while the MQTT connection reported itself up`
    );
    if (restarted) health.consecutiveSilences = 0;
    return restarted;
  }

  /** @param {string} reason @returns {boolean} whether a restart was started */
  restartCloudSession(reason) {
    if (this.stopped) return false;
    const health = this.cloudSessionHealth;
    const now = Date.now();
    if (
      health.lastRestartAt !== 0 &&
      now - health.lastRestartAt < CLOUD_SESSION_RESTART_COOLDOWN_MS
    ) {
      return false;
    }
    health.lastRestartAt = now;
    this.log.info(
      `${reason}, so the plugin is starting a fresh MQTT session (at most once every 30 minutes). A request in flight at this moment may fail once.`
    );
    void Promise.resolve()
      .then(() => this.rr_mqtt_connector?.reconnectClient?.(true))
      .catch((error) => {
        this.log.debug(
          `Restarting the MQTT session failed: ${error?.message || error}`
        );
      });
    return true;
  }

  /**
   * One request outcome on one transport, for the hourly summary.
   *
   * @param {string} duid
   * @param {"local" | "cloud"} transport
   * @param {import("./lib/transportTally").Outcome} outcome
   * @returns {void}
   */
  noteTransportOutcome(duid, transport, outcome) {
    this.transportTally.note(duid, transport, outcome);
  }

  /**
   * The message layer saw a reply. Called for EVERY request, including
   * `get_status` and every command — the register ignores any pair no
   * skipping caller has claimed with `govern()`, so those can never be closed.
   *
   * @param {string} duid
   * @param {string} method
   * @returns {void}
   */
  noteRequestAnswered(duid, method) {
    // An answer, over either transport, is a sign of life.
    this.unreachableEpisodes?.close(duid);
    this.noteMethodAnswered(duid, method);
  }

  /**
   * The message layer saw a request die on its timer. Same filtering: only a
   * claimed pair is counted.
   *
   * @param {string} duid
   * @param {string} method
   * @param {unknown} error
   * @returns {void}
   */
  noteRequestUnanswered(duid, method, error) {
    this.noteMethodUnanswered(duid, method, error);
  }

  /**
   * A request answered: clear its silence, and say so if it had been left
   * alone.
   *
   * @param {string} duid
   * @param {string} method
   * @returns {void}
   */
  noteMethodAnswered(duid, method) {
    // Late replies are evidence about the CURRENT run of silences. One that
    // turned up hours ago must not make tonight's give-up line say "too slow"
    // (found in review).
    this.lateReplies?.resetMethod(duid, method);
    if (this.unansweredMethods.recordAnswer(duid, method)) {
      this.log.info(
        `${this.describeDevice(duid)} answers ${method} again; it is back in the normal poll cycle.`
      );
    }
  }

  /**
   * A request drew no answer. Counted per robot per method; once it is
   * conclusive the method is left alone for a while and said so once.
   *
   * @param {string} duid
   * @param {string} method
   * @param {unknown} error
   * @returns {boolean} whether the breaker opened on this failure
   */
  noteMethodUnanswered(duid, method, error) {
    // ONE SILENCE, ONE COUNT. The message layer reports every timeout it
    // sees, and the live-room fetches report their own failures too — for
    // the classic `get_map_v1` that was the same rejected request twice, so
    // 3 silent fetches counted as 6 and live-room tracking was given up on
    // halfway to the rule (CooperCGN's log in #28 shows both lines at the
    // same second). An error that has already been counted gives the same
    // answer again instead of a second count.
    if (!this._countedUnanswered) {
      /** @type {WeakMap<object, boolean>} */
      this._countedUnanswered = new WeakMap();
    }
    const errorKey = error !== null && typeof error === "object" ? error : null;
    if (errorKey && this._countedUnanswered.has(errorKey)) {
      return this._countedUnanswered.get(errorKey) === true;
    }

    const outcome = this.unansweredMethods.recordFailure(duid, method, error);
    if (errorKey && outcome.counted) {
      this._countedUnanswered.set(errorKey, outcome.opened);
    }
    if (!outcome.opened) {
      return false;
    }

    const hours = Math.round(outcome.retryInMs / (60 * 60 * 1000));
    // Into the diagnostics report too: "this robot stopped answering X" is
    // exactly the kind of fact a pasted report should carry, and it is
    // otherwise only visible in a log line that scrolled past hours ago.
    void this.updateRoborockDiagnostics(String(duid), "unansweredMethods", {
      recordedAt: new Date().toISOString(),
      open: this.unansweredMethods
        .describeOpen()
        .filter((entry) => entry.duid === duid)
        .map((entry) => ({
          method: entry.method,
          failures: entry.failures,
          retryInMinutes: Math.round(entry.retryInMs / 60000),
        })),
      // Same question, in the report people paste: was the reply discarded
      // here, or did it never arrive?
      discardedReplyFrames: describeDroppedFrames(duid),
    });
    // THE DIAGNOSIS, IN THE LINE PEOPLE ALREADY PASTE.
    //
    // 3.31.0 put the answer to "is the robot silent, or are we discarding its
    // reply?" behind a DEBUG log line. Debug is off by default, so the
    // measurement was invisible — on my own server it produced exactly
    // nothing, and a user in #24 went looking for it and found nothing
    // either. Both of us read that as evidence. It was not evidence; it was a
    // log level.
    //
    // A map reply arrives as a protocol-301 frame, and a frame this plugin
    // discards leaves the request to die on its timer — indistinguishable
    // from a robot that never answered. So say which one it was, here, at
    // info level, where the number cannot be missed.
    //
    // CORRECTED IN 3.35.0. The verdict below used to be the same sentence for
    // every method, built only from the protocol-301 (map) frame counter. For
    // `get_server_timer` or `get_consumable` that counter says nothing at all,
    // yet the line still told #24 and #28 that "the reply is not arriving at
    // all". And a map frame that arrived after its request had timed out was
    // counted as "discarded by the plugin — a bug here". Now: late replies
    // are counted per method (lib/lateReplies.js) and named first, and the
    // map-frame claim is made only about the map request.
    const lateReplies = this.lateReplies?.count(duid, method) ?? 0;
    const dropped = describeDroppedFrames(duid);
    const discardedByReason = Object.entries(dropped.byReason).filter(
      ([reason]) => reason !== "arrived-after-timeout"
    );
    const discarded = discardedByReason.reduce(
      (sum, [, count]) => sum + count,
      0
    );
    const isMapRequest = method === "get_map_v1";
    // CORRECTED AGAIN IN 3.38.0, and this half was worse than the one above:
    // the line accused this plugin of a bug on the strength of a counter whose
    // commonest reason means the opposite.
    //
    // `addressed-elsewhere` means the 301 frame named a DIFFERENT controller.
    // The endpoint is account-wide, not plugin-wide — the Roborock app open on
    // a phone, a second Homebridge, a voice skill, each has its own, and all
    // of them share the robot's MQTT topic. Their replies land here and are
    // dropped, which is correct; they were never ours. #28 was told "it is a
    // bug here, not on your robot" over 30 such frames while the app was open
    // during a scheduled clean.
    //
    // CORRECTED A THIRD TIME IN 3.39.0. 3.38.0 still called "dropped for
    // another controller, nothing ever accepted" a bug here, on the theory
    // that our endpoint might be wrong. It cannot be wrong on its own: the
    // endpoint sent in every request and the one checked on every reply are
    // the same value, so "nothing addressed to us" only says the robot sent
    // no map reply to this plugin — the very thing the line opens with. And
    // a frame that DOES carry our endpoint but cannot be used is not proof of
    // a bug either: the endpoint is derived from the account, so a second
    // Homebridge on the same Roborock account shares it, with another nonce.
    const addressedElsewhere = dropped.byReason["addressed-elsewhere"] || 0;
    const droppedThoughOurs = discarded - addressedElsewhere;
    let verdict;
    if (this.isB01Device(duid)) {
      // A B01 request goes on the wire under a translated name and its late
      // replies are not matched, so neither verdict below would be measured.
      verdict = "";
    } else if (lateReplies > 0) {
      verdict = ` ${lateReplies} repl${lateReplies === 1 ? "y" : "ies"} to ${method} did arrive, but only after the plugin had stopped waiting (10 seconds), so the robot IS answering, just too slowly to be used.`;
    } else if (isMapRequest && droppedThoughOurs > 0) {
      verdict = ` NOTE: ${droppedThoughOurs} map reply frame(s) carrying this plugin's endpoint were received and could not be used (${discardedByReason
        .filter(([reason]) => reason !== "addressed-elsewhere")
        .map(([reason, count]) => `${reason}: ${count}`)
        .join(
          ", "
        )}). A second Homebridge or another copy of this plugin logged in to the same Roborock account shares that endpoint and produces exactly this; if this is the only one, please report this line.`;
    } else if (isMapRequest && addressedElsewhere > 0) {
      verdict = ` ${addressedElsewhere} map reply frame(s) seen for this robot were addressed to a different controller on the same Roborock account — the Roborock app open on a phone does this — so discarding them is correct.${
        dropped.accepted > 0
          ? ` ${dropped.accepted} frame(s) addressed to this plugin have been accepted for this robot, so its replies can reach this plugin.`
          : ""
      } No reply to this plugin's own map request arrived.`;
    } else {
      verdict = ` No late reply to ${method} has arrived either${isMapRequest ? ", and no map reply frame was received and discarded" : ""}, so the reply is not arriving at all rather than arriving late or being lost on this side.`;
    }

    this.log.info(
      `${this.describeDevice(duid)} has not answered ${method} ${outcome.failures} times in a row, so the plugin stops asking for about ${hours} hour(s) and then tries once more. Everything else about this robot is unaffected, and one answer puts it straight back in the normal cycle. Each of those requests went out on a connection that stayed up until it timed out, so this is the robot or the Roborock cloud not replying, not a connection failure — those are reported separately.${verdict}`
    );
    return true;
  }

  startMainUpdateInterval(duid, online) {
    if (!this.hasInitializedVacuum(duid)) {
      return;
    }

    const robotModel = this.getProductAttribute(duid, "model");

    this.vacuums[duid].mainUpdateInterval = () => {
      this.clearInterval(this.vacuums[duid].mainUpdateIntervalHandle);
      this.vacuums[duid].mainUpdateIntervalHandle = this.setInterval(
        this.updateDataMinimumData.bind(this),
        this.updateInterval * 1000,
        duid,
        this.vacuums[duid],
        robotModel
      );
      return this.vacuums[duid].mainUpdateIntervalHandle;
    };
    if (online) {
      this.log.debug(`${duid} online. Starting mainUpdateInterval.`);
      this.vacuums[duid].mainUpdateInterval(); // actually start mainUpdateInterval()
    }
  }

  async onlineChecker(duid) {
    const homedataJSON = this.getStoredHomeData();

    // If the home data is not found or if its value is not a string, return false.
    if (homedataJSON) {
      const device = homedataJSON.devices.find((device) => device.duid == duid);
      const receivedDevice = homedataJSON.receivedDevices.find(
        (device) => device.duid == duid
      );

      // If the device is not found, return false.
      if (!device && !receivedDevice) {
        return false;
      }

      const onlineState = device?.online || receivedDevice?.online;
      await this.updateTransportDiagnostics(duid, {
        online: Boolean(onlineState),
      });
      return onlineState;
    } else {
      await this.updateTransportDiagnostics(duid, {
        online: false,
      });
      return false;
    }
  }

  /**
   * Marks a vacuum as reachable only over the Roborock cloud, recording WHY.
   *
   * Membership of `remoteDevices` cannot answer "why" on its own, and the two
   * reasons are not remotely alike. A B01/Q7 robot is marked at startup
   * because its dialect has no LAN request surface, so no local connection is
   * ever attempted; another robot is marked only after a local TCP connect
   * genuinely failed. The report used to state the second reason for both,
   * which sent a Q7 owner through an unpair, a plugin uninstall, a reinstall
   * and a fresh pairing chasing a LAN fault that could not exist (#7).
   *
   * Every caller therefore supplies its own reason. A caller that forgets one
   * degrades to the vague `remote-device`, which is merely uninformative —
   * never to a specific claim that is false.
   *
   * @param {string} duid
   * @param {string} reason
   */
  async markDeviceRemote(duid, reason) {
    if (!duid) {
      return;
    }

    const remoteReason = reason || UNEXPLAINED_REMOTE_REASON;
    this.remoteDevices.add(duid);
    this.remoteDeviceReasons.set(duid, remoteReason);

    await this.updateTransportDiagnostics(duid, {
      isRemote: true,
      remoteReason,
    });
  }

  /**
   * Drops the remote marker and the reason that went with it.
   *
   * @param {string} duid
   * @returns {boolean} whether the vacuum had been marked remote
   */
  clearRemoteDevice(duid) {
    this.remoteDeviceReasons.delete(duid);
    return this.remoteDevices.delete(duid);
  }

  /**
   * @param {string} duid
   * @returns {string} the recorded reason, or the vague default
   */
  getRemoteDeviceReason(duid) {
    return this.remoteDeviceReasons.get(duid) || UNEXPLAINED_REMOTE_REASON;
  }

  async isRemoteDevice(duid) {
    const homedataJSON = this.getStoredHomeData();

    if (homedataJSON) {
      const receivedDevice = homedataJSON.receivedDevices.find(
        (device) => device.duid == duid
      );
      const remoteDevice = this.remoteDevices.has(duid);

      if (receivedDevice || remoteDevice) {
        await this.updateTransportDiagnostics(duid, {
          isRemote: true,
          remoteReason: receivedDevice
            ? "received-device"
            : this.getRemoteDeviceReason(duid),
        });
        return true;
      }

      await this.updateTransportDiagnostics(duid, {
        isRemote: false,
        remoteReason: null,
      });
      return false;
    } else {
      await this.updateTransportDiagnostics(duid, {
        isRemote: false,
      });
      return false;
    }
  }

  async manageDeviceIntervals(duid) {
    if (!this.hasInitializedVacuum(duid)) {
      return false;
    }

    return this.onlineChecker(duid)
      .then((onlineState) => {
        const vacuum = this.vacuums[duid];
        if (!onlineState && vacuum.mainUpdateIntervalHandle) {
          this.clearInterval(vacuum.getStatusIntervalHandle);
          this.clearInterval(vacuum.mainUpdateIntervalHandle);
          vacuum.getStatusIntervalHandle = null;
          vacuum.mainUpdateIntervalHandle = null;
        } else if (onlineState && !vacuum.mainUpdateIntervalHandle) {
          // A robot that has just come back starts with clean counters.
          // Without this, `forgetDevice` had no call site at all: a robot
          // that was offline for hours kept the no-answer counts it collected
          // while it was unreachable, and because `shouldSkip` deliberately
          // KEEPS the counter when it lets one request through, a single
          // probe timing out during the reconnect — likely, while the robot
          // is still booting and its MQTT session re-establishing — closed
          // the method for another six hours. Coming back online is exactly
          // the moment the old evidence stops meaning anything.
          const forgotten = this.unansweredMethods.forgetDevice(duid);
          this.lateReplies.forgetDevice(duid);
          if (forgotten > 0) {
            this.log.debug(
              `${this.describeDevice(duid)} is back online; forgetting ${forgotten} unanswered-request counter(s) so it starts from a clean slate.`
            );
          }
          vacuum.getStatusIntervall();
          this.startMainUpdateInterval(duid, onlineState);
        }
        return onlineState;
      })
      .catch((error) => {
        this.log.error("startStopIntervals " + error);

        return false; // Make device appear as offline on error. Just in case.
      });
  }

  isSupportedVacuumModel(model) {
    return typeof model === "string" && model.startsWith("roborock.vacuum.");
  }

  hasInitializedVacuum(duid) {
    return this.initializedVacuumDuids.has(duid) && !!this.vacuums[duid];
  }

  async updateDataMinimumData(duid, vacuum, robotModel) {
    this.log.debug(`Latest data requested`);

    if (this.isSupportedVacuumModel(robotModel)) {
      // Q7-series robots speak the B01 dialect, where a good half of the v1
      // poll chain has no equivalent request at all. Asking anyway produced
      // an "unsupported" notice per robot per restart for a request the
      // plugin itself rejected before it ever reached the robot.
      const isB01 = b01Q7Adapter.isB01Protocol(
        await this.getRobotVersion(duid)
      );

      const refreshedServiceAreaRooms =
        await this.refreshMatterServiceAreaRoomMappings(duid, vacuum);

      if (!refreshedServiceAreaRooms) {
        await this.pollParameter(duid, vacuum, "get_room_mapping", isB01);
      }

      // Everything below this line is the slow lane. See
      // the slow-parameter policy for the cadence and the note above for why.
      if (!this.isSlowParameterPollDue(duid)) {
        return;
      }
      this.markSlowParameterPoll(duid);

      await this.pollParameter(duid, vacuum, "get_consumable", isB01);

      await this.pollParameter(duid, vacuum, "get_server_timer", isB01);

      await this.pollParameter(duid, vacuum, "get_timer", isB01);

      switch (robotModel) {
        case "roborock.vacuum.s4":
        case "roborock.vacuum.s5":
        case "roborock.vacuum.s5e":
        case "roborock.vacuum.a08":
        case "roborock.vacuum.a10":
        case "roborock.vacuum.a40":
        case "roborock.vacuum.a140":
        case "roborock.vacuum.a95":
        case "roborock.vacuum.a159":
        case "roborock.vacuum.ss07":
          //do nothing
          break;
        case "roborock.vacuum.s6":
          await this.pollParameter(duid, vacuum, "get_carpet_mode", isB01);
          break;
        case "roborock.vacuum.a27":
          await this.pollParameter(
            duid,
            vacuum,
            "get_dust_collection_switch_status",
            isB01
          );
          await this.pollParameter(duid, vacuum, "get_wash_towel_mode", isB01);
          await this.pollParameter(
            duid,
            vacuum,
            "get_smart_wash_params",
            isB01
          );
          await this.pollParameter(
            duid,
            vacuum,
            "app_get_dryer_setting",
            isB01
          );
          break;
        default: {
          // No dedicated poll profile for this model: derive it from the
          // robot's own capability bitmask when available instead of blindly
          // probing, and say so once — clearer than silent guessing for
          // newly released models (Saros 10, Q5 Max+, QX Revo Plus, ...).
          const featureList =
            this.vacuums[duid]?.features?.getFeatureList?.() || null;
          const carpetSupported = featureList
            ? Boolean(featureList.isCarpetSupported)
            : true;
          const waterBoxProbe =
            !isB01 ||
            b01Q7Adapter.canAnswerV1Method("get_water_box_custom_mode");
          // Keyed on the rendered line, not on the duid. Every value in it
          // is derived from the model, so a duid key printed the identical
          // sentence once per robot — and the sentence names no robot, so a
          // three-robot household could not tell which two it was about.
          // The key is the model-derived sentence ONLY. 3.6.0 keyed on the
          // whole rendered line and then appended the robot's name to it,
          // which made the key per-robot again and printed the duplicate it
          // was meant to remove. The robot name is added after the key is
          // taken, not before.
          const profileKey = `No dedicated poll profile for model '${robotModel}'; using ${featureList ? "capability-derived" : "generic"} polls (carpet=${carpetSupported ? "yes" : "no"}, water-box probe=${waterBoxProbe ? "yes" : "no, the Q7/B01 dialect has no such request"}). Requests the robot reports as unsupported are disabled automatically.`;
          if (!this.loggedPollProfiles.has(profileKey)) {
            this.loggedPollProfiles.add(profileKey);
            // At debug: it works, and a line that ends in "please open an
            // issue" on every start of a healthy robot reads as a fault.
            this.log.debug(
              `${profileKey} First seen on ${this.describeDevice(duid)}.`
            );
          }
          if (carpetSupported) {
            await this.pollParameter(duid, vacuum, "get_carpet_mode", isB01);
            await this.pollParameter(
              duid,
              vacuum,
              "get_carpet_clean_mode",
              isB01
            );
          }
          await this.pollParameter(
            duid,
            vacuum,
            "get_water_box_custom_mode",
            isB01
          );
        }
      }
    } else {
      this.log.warn(
        `Model lookup mismatch for ${this.describeDevice(duid)}: HomeData reports '${robotModel || "unknown"}', which does not look like a Roborock vacuum model string. Skipping the periodic data update for this device. If this is a real vacuum, please open a model report issue on GitHub with a diagnostics export from the plugin settings.`
      );
    }
  }

  async refreshMatterServiceAreaRoomMappings(duid, vacuum) {
    if (!this.config.enableMatterServiceArea) {
      return false;
    }

    // Room/map data on B01 (Q7-series) robots travels over the protobuf map
    // channel instead of the classic get_room_mapping flow.
    const robotVersion = await this.getRobotVersion(duid);
    if (b01Q7Adapter.isB01Protocol(robotVersion)) {
      // With a persisted room cache, Service Area can expose rooms
      // immediately; run the refresh in the background so a slow map channel
      // never delays startup or the caller.
      if (this.getB01RoomCache(duid).length > 0) {
        void this.refreshB01Rooms(duid).catch((error) => {
          this.log.debug(
            `Background B01 room refresh failed for ${duid}: ${error.message || error}`
          );
        });
        return true;
      }

      try {
        await this.refreshB01Rooms(duid);
        return true;
      } catch (error) {
        this.log.debug(
          `B01 room refresh failed for ${duid}: ${error.message || error}`
        );
        return false;
      }
    }

    // Same shape as the B01 branch above, for the same reason: with a room
    // list already persisted from an earlier run, Service Area can expose it
    // the moment the accessory registers, and the 2 round-trips that refresh
    // it run behind the tile instead of in front of it. Only a robot the
    // plugin has never seen rooms for is worth waiting on.
    const refresh = async () => {
      // Through pollParameter, not straight to getParameter. These two were
      // the only polls outside the register, and they are two of the seven
      // methods named in the 647 suppressed timeouts in #22/#24 — so the one
      // robot whose numbers motivated the rule was still being asked these
      // two every cycle regardless. `isB01` is false here: this branch is the
      // classic path, and the B01 branch above has its own.
      await this.pollParameter(duid, vacuum, "get_multi_maps_list", false);
      await this.pollParameter(duid, vacuum, "get_room_mapping", false);
      await this.cacheMissingMatterServiceAreaRoomMappings(duid, vacuum);
    };

    if (this.getRoomMappingsForDevice(duid).length > 0) {
      void refresh().catch((error) => {
        this.log.debug(
          `Background room refresh failed for ${duid}: ${error.message || error}`
        );
      });
      return true;
    }

    try {
      await refresh();
      return true;
    } catch (error) {
      this.log.debug(
        `Failed to refresh Matter Service Area room mappings for ${duid}: ${error.message || error}`
      );
      return false;
    }
  }

  async cacheMissingMatterServiceAreaRoomMappings(duid, vacuum) {
    const maps = this.getMapListForDevice(duid);
    if (maps.length < 2) {
      return;
    }

    const missingMaps = maps.filter(
      (map) =>
        this.getRoomMappingsForMap(duid, map.mapId).length === 0 &&
        this.shouldAttemptServiceAreaRoomMapRefresh(duid, map.mapId)
    );
    if (missingMaps.length === 0) {
      return;
    }

    const state = this.getCachedVacuumState(duid);
    if (this.isCleaning(state)) {
      this.log.debug(
        `Skipping Matter Service Area room-map refresh for ${duid}; robot is busy.`
      );
      return;
    }

    const originalMapId = this.getCurrentMapIdForDevice(duid);

    try {
      for (const map of missingMaps) {
        this.markServiceAreaRoomMapRefreshAttempt(duid, map.mapId);

        try {
          if (map.mapId === originalMapId) {
            await this.pollParameter(duid, vacuum, "get_room_mapping", false);
          } else {
            this.log.info(
              `Loading Roborock map '${map.name}' for ${this.describeDevice(duid)} to cache Matter Service Area rooms.`
            );
            await vacuum.command(duid, "load_multi_map", map.mapId, {
              throwOnError: true,
            });
          }
        } catch (error) {
          // A single slow/failed map switch must not abort the remaining maps
          // or skip restoring the original map below.
          this.log.debug(
            `Failed to load Roborock map '${map.name}' for ${duid} while caching Matter Service Area rooms: ${error.message || error}`
          );
          continue;
        }

        if (this.getRoomMappingsForMap(duid, map.mapId).length === 0) {
          this.log.info(
            `Roborock map '${map.name}' for ${this.describeDevice(duid)} did not return room mappings. It will appear in Matter once Roborock reports room segment IDs for that saved map.`
          );
        }
      }
    } finally {
      // Always try to put the robot back on the map it started on, even if a
      // load above timed out, so the refresh never leaves it on another map.
      await this.restoreServiceAreaOriginalMap(
        duid,
        vacuum,
        maps,
        originalMapId
      );
    }
  }

  shouldAttemptServiceAreaRoomMapRefresh(duid, mapId) {
    const key = this.getServiceAreaRoomMapRefreshKey(duid, mapId);
    const lastAttempt = this.serviceAreaRoomMapRefreshAttempts.get(key);

    return (
      lastAttempt === undefined ||
      this.now() - lastAttempt >= SERVICE_AREA_ROOM_MAP_REFRESH_TTL_MS
    );
  }

  markServiceAreaRoomMapRefreshAttempt(duid, mapId) {
    this.serviceAreaRoomMapRefreshAttempts.set(
      this.getServiceAreaRoomMapRefreshKey(duid, mapId),
      this.now()
    );
  }

  async restoreServiceAreaOriginalMap(duid, vacuum, maps, originalMapId) {
    if (originalMapId === null) {
      return;
    }

    const currentMapId = this.getCurrentMapIdForDevice(duid);
    if (currentMapId === null || currentMapId === originalMapId) {
      return;
    }

    const originalMap = maps.find((map) => map.mapId === originalMapId);
    this.log.info(
      `Restoring Roborock map '${originalMap?.name || originalMapId}' for ${this.describeDevice(duid)} after caching Matter Service Area rooms.`
    );

    try {
      await vacuum.command(duid, "load_multi_map", originalMapId, {
        throwOnError: true,
      });
    } catch (error) {
      this.log.warn(
        `Failed to restore Roborock map '${originalMap?.name || originalMapId}' for ${this.describeDevice(duid)} after caching Matter Service Area rooms: ${error.message || error}. The robot may stay on another saved map until the next refresh.`
      );
    }
  }

  getCachedVacuumState(duid) {
    const cachedState = this.getStateAsync(
      `Devices.${duid}.deviceStatus.state`
    );
    const cachedValue = Number(cachedState?.val);
    if (Number.isFinite(cachedValue)) {
      return cachedValue;
    }

    const deviceStatus = this.getVacuumDeviceInfo(duid, "deviceStatus");
    const homeDataValue = Number(deviceStatus?.state);
    return Number.isFinite(homeDataValue) ? homeDataValue : null;
  }

  getServiceAreaRoomMapRefreshKey(duid, mapId) {
    return `${duid}:${mapId}`;
  }

  /**
   * Try `startService` again after a failure that left nothing running, at
   * the login stage or the home-details stage alike.
   *
   * Backoff doubles from 1 minute to a 10-minute ceiling and then keeps
   * going, deliberately without an attempt cap: the failure this recovers
   * from is "the network was not ready yet", and the device it runs on is
   * unattended. Giving up would mean a human has to notice. One timer at a
   * time, unref'd so it can never hold Homebridge open, and cleared on
   * shutdown. The retried start publishes the robots itself (notifyReady).
   *
   * @param {unknown} [error]
   */
  scheduleStartServiceRetry(error) {
    if (this.startServiceRetryTimer || this.bInited || this.stopped) {
      return;
    }
    this.startServiceRetryAttempts = (this.startServiceRetryAttempts || 0) + 1;
    const delay = Math.min(
      60000 * Math.pow(2, this.startServiceRetryAttempts - 1),
      600000
    );
    this.log.warn(
      `Could not connect to your Roborock account: ${
        /** @type {any} */ (error)?.message || error
      }. This is almost always a temporary Roborock cloud or network problem. Retrying in ${Math.round(
        delay / 60000
      )} minute(s); the robots appear in Apple Home as soon as it succeeds, without a restart.`
    );
    this.armStartServiceRetry(delay);
  }

  /**
   * Arm the one retry timer, unless one is armed or the adapter is stopped.
   *
   * @param {number} delay ms
   */
  armStartServiceRetry(delay) {
    if (this.startServiceRetryTimer || this.stopped) {
      return;
    }
    const timer = setTimeout(() => {
      this.startServiceRetryTimer = null;
      // `bInited` alone let a cleared-too-late timer restart a shut-down
      // adapter: after stopService it is false, which used to read as
      // "still needs starting".
      if (this.bInited || this.stopped) {
        return;
      }
      this.log.info(
        `Retrying the Roborock connection (attempt ${this.startServiceRetryAttempts + 1}).`
      );
      void Promise.resolve(this.startService()).catch((retryError) => {
        this.log.debug(
          `Roborock connection retry failed: ${
            /** @type {any} */ (retryError)?.message || retryError
          }`
        );
        this.scheduleStartServiceRetry(retryError);
      });
    }, delay);
    if (typeof timer?.unref === "function") {
      timer.unref();
    }
    this.startServiceRetryTimer = timer;
  }

  /**
   * Roborock no longer accepts the session (getHomeDetail code 2010).
   *
   * python-roborock raises RoborockInvalidCredentials for this answer and Home
   * Assistant starts re-authentication; nothing retries with the same session.
   * This plugin used to: every 10 minutes for good, under a "temporary
   * problem" label, never trying the configured password because the stored
   * session always won — and at runtime MQTT kept reconnecting every second
   * with credentials derived from it.
   *
   * So the dead session is dropped everywhere it could be picked up again
   * (memory, which also holds the copy from the plugin settings, and disk),
   * the cloud side stops using it (the refresh, the hourly MQTT check, MQTT
   * itself), and then:
   * - with a password configured, one fresh login, and the start runs again
   *   with the new session; at most once per AUTH_FAILURE_BACKOFF_MS,
   *   python's maximum back-off after an authorisation failure, because each
   *   login counts against Roborock's sign-in limits (9004 blocks sign-in for
   *   7 days);
   * - without one, one error that says what to do. Nothing in this process
   *   could make the session good again, so nothing retries.
   *
   * Also the entry point for any other place that learns the session is dead.
   *
   * @param {unknown} error the rejection
   */
  async handleRejectedSession(error) {
    if (this.stopped) {
      return;
    }
    const reason = /** @type {any} */ (error)?.message || String(error);

    this.userData = null;
    await this.deleteStateAsync("UserData");
    for (const interval of ["homedataInterval", "reconnectIntervall"]) {
      if (this[interval]) {
        this.clearInterval(this[interval]);
        this[interval] = null;
      }
    }
    this.rr_mqtt_connector?.disconnect?.();

    if (!this.config.password) {
      this.log.error(
        `${reason}, so the plugin has stopped using the Roborock cloud. To continue, log out and log in again in the plugin settings, then restart the Roborock bridge.`
      );
      return;
    }

    const sinceLastLogin =
      this.now() - (this.lastSessionReloginAt ?? -Infinity);
    if (sinceLastLogin < AUTH_FAILURE_BACKOFF_MS) {
      const waitMs = AUTH_FAILURE_BACKOFF_MS - sinceLastLogin;
      this.log.error(
        `${reason}, ${Math.round(sinceLastLogin / 60000)} minute(s) after the plugin last logged in with your password. It logs in again in ${Math.ceil(waitMs / 3600000)} hour(s); if this keeps happening, log out and log in again in the plugin settings.`
      );
      this.bInited = false;
      this.armStartServiceRetry(waitMs);
      return;
    }

    this.lastSessionReloginAt = this.now();
    this.log.warn(
      `${reason}; logging in again with the password from the plugin settings.`
    );
    await this.restartService();
  }

  /**
   * After a failed cloud read, ask the account API whether the session is
   * still good, which is the question python-roborock asks to decide that a
   * session is dead. A failed read alone does not say: the network may be
   * down, or the IoT API may refuse for its own reasons.
   *
   * @param {unknown} error what the read failed with
   * @returns {Promise<unknown>} the rejection, or null when the session is
   *   fine or the question could not be answered
   */
  async findSessionRejection(error) {
    if (roborockAuth.isSessionRejected(error)) {
      return error;
    }
    if (!this.loginApi) {
      return null;
    }
    try {
      await roborockAuth.getHomeId(this.loginApi);
      return null;
    } catch (check) {
      return roborockAuth.isSessionRejected(check) ? check : null;
    }
  }

  /**
   * Shutdown: what a start armed, and the local transport's own timers.
   */
  clearTimersAndIntervals() {
    this.clearRunTimers();
    this.localConnector.clearLocalDevicedTimeout();
  }

  /**
   * Stop what a start armed: its retry, the hourly MQTT check, the home-data
   * refresh, the MQTT startup watchdog, every robot's polling and the B01
   * status loop. A restart stops only these. The local sockets belong to
   * their robots, not to a start: one still up keeps its keep-alive across a
   * restart, which used to stop it for good (the start that followed found
   * the socket connected and left it alone).
   */
  clearRunTimers() {
    if (this.startServiceRetryTimer) {
      this.clearTimeout(this.startServiceRetryTimer);
      this.startServiceRetryTimer = null;
    }
    if (this.reconnectIntervall) {
      this.clearInterval(this.reconnectIntervall);
    }
    if (this.homedataInterval) {
      this.clearInterval(this.homedataInterval);
    }

    // The MQTT startup watchdog is armed in initMQTT_Subscribe and would
    // otherwise survive shutdown and fire into a torn-down adapter.
    this.rr_mqtt_connector?.clearInitialConnectTimeout?.();

    for (const duid in this.vacuums) {
      this.clearInterval(this.vacuums[duid].getStatusIntervalHandle);
      this.clearInterval(this.vacuums[duid].mainUpdateIntervalHandle);
      this.vacuums[duid].getStatusIntervalHandle = null;
      this.vacuums[duid].mainUpdateIntervalHandle = null;
    }

    if (this.b01StatusLoopHandle) {
      this.clearInterval(this.b01StatusLoopHandle);
      this.b01StatusLoopHandle = null;
    }
  }

  /**
   * Read the home snapshot: `v2/user/homes/{id}`, the endpoint startup has
   * always used. The refresh used to read v1, whose device list can differ,
   * so comparing the two would have seen changes that were not there.
   *
   * Roborock occasionally answers 200 with an envelope that carries no
   * `result` (maintenance windows, rate limiting). That is an error here, so
   * it can never be stored over the cached device list on disk and turn a
   * transient cloud hiccup into a persistent failure.
   *
   * @param {string | number} homeId
   */
  async fetchHomeData(homeId) {
    const response = await this.api.get(`v2/user/homes/${homeId}`);
    const homedata = response?.data?.result;
    if (!homedata) {
      // Both callers say what happens next; this says only what went wrong.
      throw new Error(`the cloud returned no home data for home ${homeId}`);
    }
    return homedata;
  }

  /**
   * Make one home snapshot the plugin's view of the account: products, the
   * robot list (owned and shared), room names, the room labels already cached
   * for each robot's maps, local keys, and the stored copy. Startup and the
   * periodic refresh both apply a snapshot through here, so the refresh is no
   * longer a partial copy of the startup that stored room names it never
   * applied.
   *
   * The room labels are rewritten BEFORE the snapshot is stored, because
   * storing it is what tells the Matter accessories to republish (their
   * Service Area included).
   *
   * @param {Record<string, any>} homedata
   * @param {{refresh?: boolean}} [options] `refresh`: the reading of a
   *   periodic refresh, the only kind that can confirm a removal
   * @returns {Promise<{localKeyDevices: Array<{duid: string}>, added: string[], removed: string[], renamed: string[]}>}
   *   robot names added, removed and renamed relative to the previous list
   */
  async applyHomeData(homedata, { refresh = false } = {}) {
    homedata = this.keepRobotsNotYetGone(normalizeHomeData(homedata), refresh);
    const before = new Map(
      this.normalizeArray(this.devices).map((device) => [
        device.duid,
        device.name,
      ])
    );

    this.products = homedata.products;
    this.devices = this.getManagedHomeDevices(homedata);
    // Merged into, never emptied: a reading without rooms used to make the
    // robot's next room report name every room "Room <id>" in Apple Home
    // until a reading with rooms came. A room's id keeps its last name.
    for (const room of this.normalizeArray(homedata.rooms)) {
      if (room && room.id !== undefined) {
        this.roomIDs[room.id] = room.name;
      }
    }
    await this.addSharedRobotRoomNames(homedata);
    this.log.debug(`RoomIDs debug: ${JSON.stringify(this.roomIDs)}`);
    this.relabelRoomMappings();

    const localKeyDevices = await this.refreshLocalKeysFromHomeData(homedata);
    await this.setStateAsync("HomeData", {
      val: JSON.stringify(homedata),
      ack: true,
    });

    const after = new Map(
      this.devices.map((device) => [device.duid, device.name])
    );
    const name = (duid, names) => names.get(duid) || duid;
    return {
      localKeyDevices,
      added: [...after.keys()]
        .filter((duid) => !before.has(duid))
        .map((duid) => name(duid, after)),
      removed: [...before.keys()]
        .filter((duid) => !after.has(duid))
        .map((duid) => name(duid, before)),
      renamed: [...after.keys()].filter(
        (duid) => before.has(duid) && before.get(duid) !== after.get(duid)
      ),
    };
  }

  /**
   * One reading of the account does not remove a robot. A robot this process
   * has and a reading lacks is carried over from the previous snapshot, with
   * its product, until two refreshes in a row (an interval apart) have
   * lacked it; a reading that lists no robot at all removes nothing. A
   * start's own reading never confirms a removal: the restart after a refresh
   * reads again within a second, so one bad answer lasting a few seconds was
   * enough to unregister a robot's Apple Home accessories, which come back
   * as new ones without their rooms, names and automations. Additions and
   * renames still apply at once.
   *
   * @param {Record<string, any>} homedata
   * @param {boolean} refresh whether this is a periodic refresh's reading
   * @returns {Record<string, any>} the reading with those robots kept
   */
  keepRobotsNotYetGone(homedata, refresh) {
    const previous = this.devices ? this.getStoredHomeData() : null;
    if (!previous) {
      return homedata;
    }
    const listed = new Set(
      this.normalizeArray(homedata.devices)
        .concat(this.normalizeArray(homedata.receivedDevices))
        .map((device) => device?.duid)
    );
    const counts = refresh && listed.size > 0;
    const kept = {
      ...homedata,
      devices: [...this.normalizeArray(homedata.devices)],
      receivedDevices: [...this.normalizeArray(homedata.receivedDevices)],
      products: [...this.normalizeArray(homedata.products)],
    };
    if (!this.missedReadings) {
      /** @type {Map<string, number>} duid -> refreshes in a row that lacked it */
      this.missedReadings = new Map();
    }
    for (const list of ["devices", "receivedDevices"]) {
      for (const device of this.normalizeArray(previous[list])) {
        const duid = device?.duid;
        if (!duid || listed.has(duid)) {
          continue;
        }
        const misses = (this.missedReadings.get(duid) ?? 0) + (counts ? 1 : 0);
        if (misses >= 2) {
          this.missedReadings.delete(duid);
          continue;
        }
        this.missedReadings.set(duid, misses);
        this.log.debug(
          `${device.name || duid} is missing from this reading of your Roborock account; it is kept until two refreshes in a row lack it.`
        );
        kept[list].push(device);
        const productId = device.productId;
        if (!kept.products.some((product) => product?.id == productId)) {
          const product = this.normalizeArray(previous.products).find(
            (entry) => entry?.id == productId
          );
          if (product) {
            kept.products.push(product);
          }
        }
      }
    }
    for (const duid of listed) {
      this.missedReadings.delete(duid);
    }
    return kept;
  }

  /**
   * Give every cached room its current name from `roomIDs`. The cache keeps
   * the name it was given when the robot reported the room, so a room renamed
   * in the app kept its old name until the robot reported its rooms again.
   */
  relabelRoomMappings() {
    let changed = false;
    for (const mapping of Object.values(this.roomMappings || {})) {
      for (const rooms of Object.values(mapping?.roomsByMap || {})) {
        for (const room of this.normalizeArray(rooms)) {
          const current = this.roomIDs[room?.roomId];
          if (typeof current === "string" && current && room.name !== current) {
            room.name = current;
            changed = true;
          }
        }
      }
      if (mapping?.roomsByMap) {
        mapping.rooms = this.getFlattenedRoomMappings(mapping);
      }
    }
    if (changed) {
      this.persistRoomMappings();
    }
  }

  /**
   * Run the whole start again on the session in hand: the same path as a
   * retried start, so a robot added to or removed from the account, or a new
   * session, ends with a runtime for exactly the robots on the account and a
   * ready signal that publishes them.
   *
   * Its callers get here after a wait (a refresh's reading, a rejected
   * session's cleanup). A shutdown that landed in that wait is final: the
   * start would clear the latch and bring a stopped adapter back.
   */
  async restartService() {
    if (this.stopped) {
      return;
    }
    await this.startService();
  }

  /**
   * Make a new start the current one. Every start is a run: the platform's,
   * a retry and a restart alike. Shutdown and the next start end the run
   * before it, and a run checks isCurrentRun after every wait, so a start
   * overtaken by either stops at its next step instead of building an MQTT
   * client, arming polling, opening LAN sockets or publishing robots on an
   * adapter that has moved on. What the previous run armed is stopped here,
   * so no start can leave the last one's polling running beside its own (the
   * 6-hour re-login retry started without that, and every robot was polled
   * twice from then on).
   *
   * @returns {number} the new run
   */
  beginRun() {
    this.currentRun += 1;
    this.bInited = false;
    this.clearRunTimers();
    return this.currentRun;
  }

  /**
   * @param {number} run a run from beginRun
   * @returns {boolean} whether it is still the run to carry on
   */
  isCurrentRun(run) {
    return !this.stopped && run === this.currentRun;
  }

  /**
   * The periodic refresh: read the home snapshot, apply it, and act on what
   * changed. A renamed robot is published again (the platform's discovery
   * updates names); a robot added or removed restarts the start sequence.
   *
   * @param {string | number} homeId
   */
  async updateHomeData(homeId) {
    // The refresh belongs to the start that armed it; see beginRun.
    const run = this.currentRun;
    if (!this.isCurrentRun(run)) {
      return;
    }
    this.log.debug(`Updating HomeData with homeId: ${homeId}`);
    if (this.api) {
      try {
        const homedata = await this.fetchHomeData(homeId);

        // A refresh still on the wire when Homebridge stops lands here after
        // stopService, and superviseDeviceIntervals would start the polling
        // loops again against transports that are already closed.
        if (!this.isCurrentRun(run)) {
          return;
        }
        this.superviseDeviceIntervals();
        const change = await this.applyHomeData(homedata, { refresh: true });
        this.log.debug(`homedata successfully updated`);
        if (!this.isCurrentRun(run)) {
          return;
        }

        if (change.added.length > 0 || change.removed.length > 0) {
          const parts = [
            change.added.length ? `added: ${change.added.join(", ")}` : "",
            change.removed.length
              ? `removed: ${change.removed.join(", ")}`
              : "",
          ].filter(Boolean);
          this.log.info(
            `The robots on your Roborock account changed (${parts.join("; ")}); reconnecting so each robot on the account has a runtime and appears in Apple Home.`
          );
          await this.restartService();
        } else if (change.renamed.length > 0) {
          this.notifyReady();
        }
      } catch (error) {
        const rejection = await this.findSessionRejection(error);
        if (rejection && this.isCurrentRun(run)) {
          await this.handleRejectedSession(rejection);
          return;
        }
        // Not fatal, and usually the network (a nightly outage reads
        // "getaddrinfo EAI_AGAIN"): nothing the robots need is lost.
        const reason = error instanceof Error ? error.message : String(error);
        this.log.warn(
          `The robot list could not be refreshed from Roborock's cloud (${reason}). The robots already known keep working; the next refresh tries again.`
        );
      }
    }
  }

  // ioBroker object-tree builders. Homebridge has no object database, so
  // these are no-ops kept only because deviceFeatures.js and vacuum.js call them.
  async createStateObjectHelper() {}
  async createCommand() {}
  async createDeviceStatus() {}
  async createDockingStationObject() {}
  async createConsumable() {}
  async createResetConsumables() {}
  async createCleaningRecord() {}
  async createCleaningInfo() {}
  async createBaseRobotObjects() {}
  async createBasicVacuumObjects() {}
  async createBasicWashingMachineObjects() {}

  async startCommand(duid, command, parameters, options = {}) {
    if (!this.isInited()) {
      this.log.warn(
        `Command for ${this.describeDevice(duid)} was dropped because the Roborock connection has not finished starting up. Try again in a few seconds.`
      );
      return;
    }

    // Matter/HomeKit controllers can send commands immediately after a bridge
    // restart, before Roborock login and createDevices() have populated
    // this.vacuums. Fail with a classifiable error instead of a raw TypeError
    // so callers can log a clear "still starting up" message and recover.
    if (!this.vacuums[duid]) {
      // The thrown message keeps the "is not initialized" phrase because
      // isDeviceNotReadyError() matches on it. The line a user reads is built
      // separately and names the robot — passing the Error's message straight
      // to log.warn put a raw 22-character duid in front of them, and hid it
      // from the naming rule by laundering it through an Error.
      const notReadyError = new Error(
        `Roborock device ${duid} is not initialized yet; the plugin is still starting up or the device is missing from the account.`
      );
      notReadyError.code = "ROBOROCK_DEVICE_NOT_READY";
      if (options.waitForResult || options.throwOnError) {
        throw notReadyError;
      }

      this.log.warn(
        `${this.describeDevice(duid)} is not ready yet; the plugin is still starting up, or the robot is missing from your Roborock account. Try again in a few seconds.`
      );
      return;
    }

    const { waitForResult, commandOptions } = this.buildCommandOptions(options);

    if (SIMPLE_VACUUM_COMMANDS.has(command)) {
      const commandPromise = this.vacuums[duid].command(
        duid,
        command,
        parameters,
        commandOptions
      );
      if (waitForResult) {
        await commandPromise;
      }
    } else {
      this.log.warn(`Command ${command} not found.`);
    }
  }

  isCleaning(state) {
    switch (state) {
      case 4: // Remote Control
      case 5: // Cleaning
      case 6: // Returning Dock
      case 7: // Manual Mode
      case 11: // Spot Cleaning
      case 15: // Docking
      case 16: // Go To
      case 17: // Zone Clean
      case 18: // Room Clean
      case 26: // Going to wash the mop
        return true;
      default:
        return false;
    }
  }

  async getRobotVersion(duid) {
    const device = this.getAllHomeDevices().find(
      (device) => device.duid == duid
    );
    if (device) {
      return device.pv;
    }

    return "Error in getRobotVersion. Version not found.";
  }

  getRequestId() {
    // Wrap without handing out the same id twice: the previous version
    // returned 0 at the wrap AND on the following call, colliding two
    // pending requests every 10,000 messages.
    if (this.idCounter >= 9999) {
      this.idCounter = 0;
    }
    return this.idCounter++;
  }

  async catchError(error, attribute, duid, model) {
    if (error) {
      const errorText = error.toString();

      // stopService rejects every request still waiting, so a poll that was
      // on the wire when Homebridge stopped used to end the log with
      // "Failed to execute … Homebridge is shutting down" at error level.
      if (this.stopped) {
        this.log.debug(errorText);
        return;
      }

      // Methods without a B01/Q7 equivalent are an expected condition on
      // those robots, not a failure; keep the log calm.
      if (
        error &&
        typeof error === "object" &&
        error.code === "B01_METHOD_UNSUPPORTED"
      ) {
        this.log.debug(errorText);
        return;
      }

      // A refusal the robot spelled out is a fact about that robot, not a
      // plugin failure: nothing on our side went wrong, so there is no stack
      // worth printing, and the same robot will keep saying the same thing on
      // every poll. Say it once so the owner learns why a feature is missing,
      // then keep quiet. (Issue #22: a Saros 10R refuses `get_server_timer`
      // with "Not FCC robot", which 3.21.3 rendered as an ERROR plus a
      // ten-frame stack trace twice per poll cycle, indefinitely.)
      if (
        error &&
        typeof error === "object" &&
        error.code === METHOD_REFUSED_CODE
      ) {
        if (!this._reportedMethodRefusals) {
          this._reportedMethodRefusals = new Set();
        }
        const seenKey = `${duid || "unknown"}:${attribute || "unknown"}`;
        if (this._reportedMethodRefusals.has(seenKey)) {
          this.log.debug(errorText);
        } else {
          this._reportedMethodRefusals.add(seenKey);
          this.log.warn(
            `${this.describeDevice(duid)} (${model || "unknown model"}) refuses ${attribute}: ${error.message}. This is the robot's own answer, not a plugin failure; it will not be reported again this session.`
          );
        }
        return;
      }

      const transientErrorKind =
        (typeof error === "object" && error?.transientKind) ||
        this.getTransientErrorKind(errorText);
      // Some callers only pass a message (no attribute/duid). Do not render
      // "Failed to execute undefined on robot undefined (unknown model)" for
      // those; log the message as-is instead.
      const hasContext = attribute !== undefined || duid !== undefined;
      const message = hasContext
        ? `Failed to execute ${attribute} on robot ${this.describeDevice(duid)} (${model || "unknown model"}): ${error}`
        : String(error);

      // A ROBOT OFF THE NETWORK IS ONE EVENT (lib/unreachableEpisodes.js).
      // A request neither transport answered is the robot's absence, not a
      // fault in either transport: it opens the episode with one plain
      // warning. While the episode is open, the failures it causes are told
      // at debug; the hourly transport line still counts every one.
      if (
        duid !== undefined &&
        typeof error === "object" &&
        error?.robotSilentOnBothTransports === true &&
        this.unreachableEpisodes?.covers(duid) === false &&
        this.unreachableEpisodes.open(duid, "both-silent")
      ) {
        this.log.warn(
          `${this.describeDevice(duid)} answered ${attribute} neither on the LAN nor over the cloud, so it has probably dropped off the network (Wi-Fi, power or a restart). Until it answers again, the failures this causes are logged at debug; the hourly line counts them.`
        );
        this.log.debug(message);
        return;
      }
      if (
        transientErrorKind &&
        ROBOT_UNREACHABLE_KINDS.has(transientErrorKind) &&
        duid !== undefined &&
        this.unreachableEpisodes?.covers(duid)
      ) {
        this.log.debug(
          `${message} (${this.describeDevice(duid)} is or was off the network, which has already been reported.)`
        );
        return;
      }

      if (transientErrorKind) {
        const throttledWarning = this.getThrottledTransientWarning(
          transientErrorKind,
          attribute,
          duid,
          model,
          message
        );

        if (throttledWarning) {
          this.log.warn(throttledWarning);
        } else {
          this.log.debug(
            `Suppressed transient ${transientErrorKind} warning for ${attribute} on robot ${duid} (${model || "unknown model"}): ${error}`
          );
        }
      } else {
        this.log.error(
          hasContext
            ? `Failed to execute ${attribute} on robot ${this.describeDevice(duid)} (${model || "unknown model"}): ${error.stack || error}`
            : String(error.stack || error)
        );
      }
    }
  }

  getTransientErrorKind(errorText) {
    const text = String(errorText || "");

    if (/timed out after \d+ seconds/.test(text)) {
      if (text.includes("Local request")) {
        return "local timeout";
      }
      if (text.includes("Cloud request")) {
        return "cloud timeout";
      }
      return "timeout";
    }

    // `messageQueueHandler.sendRequest` declines to put a request on the wire
    // when the transport it would need is not there. It writes its own calm
    // debug line at the refusal site, so the rejection describes a transport
    // condition, not a plugin failure — logging it as an error with a stack
    // trace once per poll buried real problems whenever a robot dropped off
    // the Roborock cloud. Each reason keeps its own kind so that one outage
    // does not silence the reporting of another.
    // Kept as a fallback for a refusal that arrives as a plain string — the
    // reason normally travels on the error as `transientKind`, which is what
    // the caller above prefers. Matching on prose is what made a wording
    // change able to turn a calm transport condition back into an error with
    // a stack trace once per poll.
    if (/Not sending method .+ request\./.test(text)) {
      if (text.includes("is offline")) {
        return "device offline";
      }
      if (
        /cloud connection is not available|Cloud connection not available/.test(
          text
        )
      ) {
        return "cloud unavailable";
      }
      if (/No local connection to|Local connection not available/.test(text)) {
        return "local connection unavailable";
      }

      return "transport unavailable";
    }

    if (text.includes("retry")) {
      return "retry";
    }

    if (text.includes("locating")) {
      return "locating";
    }

    return null;
  }

  getThrottledTransientWarning(kind, attribute, duid, model, message) {
    if (this.errorLogThrottleMs <= 0) {
      return null;
    }

    const now = this.now();
    const key = [kind, duid, model || "unknown model"].join("|");
    const previous = this.errorLogThrottle.get(key);

    if (!previous || now - previous.lastLoggedAt >= this.errorLogThrottleMs) {
      const suppressedCount = previous?.suppressedCount || 0;
      const suppressedAttributes = previous?.suppressedAttributes || {};
      this.errorLogThrottle.set(key, {
        lastLoggedAt: now,
        suppressedCount: 0,
        suppressedAttributes: {},
      });

      const throttleNote = ` Future transient ${kind} warnings for this robot will be logged at most once every ${this.formatThrottleDuration(this.errorLogThrottleMs)}; an hourly line counts every request per transport.`;
      const summaryNote =
        suppressedCount > 0
          ? ` ${suppressedCount} similar warning(s) across ${this.formatSuppressedAttributes(suppressedAttributes)} were suppressed.`
          : "";

      return `${message}${summaryNote}${throttleNote}`;
    }

    previous.suppressedCount = (previous.suppressedCount || 0) + 1;
    previous.suppressedAttributes = previous.suppressedAttributes || {};
    previous.suppressedAttributes[attribute || "unknown command"] =
      (previous.suppressedAttributes[attribute || "unknown command"] || 0) + 1;
    this.errorLogThrottle.set(key, previous);
    return null;
  }

  formatSuppressedAttributes(attributes) {
    const entries = Object.entries(attributes || {});

    if (entries.length === 0) {
      return "this robot";
    }

    return entries
      .map(([attribute, count]) => `${attribute} (${count})`)
      .join(", ");
  }

  formatThrottleDuration(durationMs) {
    if (durationMs >= 60 * 1000) {
      return `${Math.round(durationMs / (60 * 1000))} minutes`;
    }

    return `${Math.max(1, Math.round(durationMs / 1000))} seconds`;
  }

  async app_start(duid, options) {
    await this.startCommand(duid, "app_start", null, options);
  }

  async app_stop(duid, options) {
    await this.startCommand(duid, "app_stop", null, options);
  }

  async app_pause(duid, options) {
    await this.startCommand(duid, "app_pause", null, options);
  }

  async app_charge(duid, options) {
    await this.startCommand(duid, "app_charge", null, options);
  }

  async app_start_collect_dust(duid, options) {
    await this.startCommand(duid, "app_start_collect_dust", null, options);
  }

  async find_me(duid, options) {
    await this.startCommand(duid, "find_me", null, options);
  }

  async app_segment_clean_by_ids(duid, segments, options = {}) {
    await this.startCommand(
      duid,
      "app_segment_clean_by_ids",
      {
        segments,
        repeat: options.repeat,
      },
      options
    );
  }

  /**
   * CONTINUE a paused room clean, rather than starting a new one (#28).
   *
   * `app_start` resumes a paused FULL clean, which is why it has always been
   * the answer to Matter's Resume. On a paused ROOM clean it does something
   * else entirely: it starts a fresh whole-home run. CooperCGN measured both
   * halves on his own robot — full cleans continue as expected, a paused room
   * clean restarts as a full one — which matters more than a tidy tile,
   * because his automation pauses on an opened door and his robot has already
   * driven out of one and down a flight of stairs.
   *
   * Roborock's own verb for this is `resume_segment_clean`. It has been in
   * `deviceFeatures.js` since the library was imported and had never been
   * sent from anywhere.
   *
   * @param {string} duid
   * @param {object} [options]
   * @returns {Promise<void>}
   */
  async resume_segment_clean(duid, options) {
    await this.startCommand(duid, "resume_segment_clean", null, options);
  }

  /**
   * CONTINUE a paused zone clean. The zone counterpart of
   * resume_segment_clean: `in_cleaning` 2 is Roborock's "zone clean not
   * complete" (python-roborock `RoborockInCleaning`), and `app_start` on it
   * starts a whole-home run, exactly as it does on a paused room clean.
   *
   * @param {string} duid
   * @param {object} [options]
   * @returns {Promise<void>}
   */
  async resume_zoned_clean(duid, options) {
    await this.startCommand(duid, "resume_zoned_clean", null, options);
  }

  /**
   * Whether this robot can be told to continue a paused room clean.
   *
   * Classic v1 robots can, and so can a Q10: dpResume (205) continues any
   * paused task (python-roborock `resume_clean`, verified live). The Q7
   * dialect has no measured verb for it: room cleaning there is
   * `service.set_room_clean` with a `ctrl_value`, and the only three values
   * read out of the protocol are STOP 0, START 1 and PAUSE 2
   * (`b01Q7Adapter.js`). There may well be a continue value — nobody has seen
   * one, and a guessed control code sent to a paused robot is how the play
   * button breaks for every Q7 owner at once. So a Q7 keeps today's behaviour.
   *
   * @param {string} duid
   * @returns {boolean}
   */
  supportsSegmentResume(duid) {
    return (
      !this.isB01Device(duid) ||
      this.b01Family(duid) === b01Q7Adapter.B01_FAMILY.Q10
    );
  }

  async load_multi_map(duid, mapId, options = {}) {
    await this.startCommand(duid, "load_multi_map", mapId, options);
  }

  async getServerTimers(duid, options = {}) {
    if (!this.vacuums[duid]) {
      throw new Error(
        `Vacuum ${this.describeDevice(duid)} is not initialized.`
      );
    }

    return await this.vacuums[duid].getServerTimers(duid, options);
  }

  /**
   * Turn a cloud schedule answer into legible lines, or nothing.
   *
   * Wrapped because it decorates a diagnostic that rides on a live poll: a
   * decoder that threw would cost more than the reading it produces. The
   * decoder itself is pure and already declines shapes it does not recognise,
   * so an unrecognised route simply yields no extra lines.
   *
   * @param {unknown} payload unwrapped route answer
   * @returns {string[]} headline plus one line per schedule, or an empty array
   */
  describeCloudScheduleAnswer(payload) {
    try {
      return summariseCloudSceneSchedules(payload);
    } catch {
      return [];
    }
  }

  /**
   * Pluck the one response header that says which methods a resource takes.
   *
   * The reporter's 3.25.1 reading is why this exists: `GET user/scene/{id}`
   * came back `400` carrying `"Request method 'GET' is not supported"`. That
   * sentence is a servlet container's way of saying the path IS mapped, just
   * not for the verb we asked with — so the resource exists and something
   * else reaches it. Which verb that is belongs in the `Allow` header, and a
   * probe that keeps the body but drops the headers is the same defect as
   * 3.25.1's, one field over.
   *
   * Deliberately ONE header rather than the block. Response headers carry
   * `set-cookie` and session material; a diagnostic that printed the lot
   * would leak more than it measures. `Allow` is the answer and the only
   * thing taken.
   *
   * @param {unknown} headers axios response headers — an `AxiosHeaders`
   *   instance in production, a plain object in tests
   * @returns {string | undefined} the header value, or nothing when absent
   */
  readAllowedMethods(headers) {
    if (!headers || typeof headers !== "object") {
      return undefined;
    }

    /** @type {unknown} */
    let value;
    const accessor = /** @type {{get?: unknown}} */ (headers).get;
    if (typeof accessor === "function") {
      try {
        value = accessor.call(headers, "allow");
      } catch {
        value = undefined;
      }
    }

    if (value === undefined || value === null) {
      const match = Object.entries(headers).find(
        ([key]) => key.toLowerCase() === "allow"
      );
      value = match?.[1];
    }

    if (value === undefined || value === null || value === "") {
      return undefined;
    }

    return Array.isArray(value) ? value.join(", ") : String(value);
  }

  /**
   * Read one candidate cloud schedule route, record it, and log what came back.
   *
   * Extracted so that every route — the two candidates, the singular scene
   * resource probed after them, and the OPTIONS question asked of that same
   * resource — shares one error path. It never throws: this rides along on a
   * live poll, and a route that does not exist is a measurement rather than a
   * fault, so a failure is recorded and logged at debug level instead of
   * surfacing.
   *
   * @param {string} duid robot the reading belongs to
   * @param {{label: string, path: string, method?: string}} route label to
   *   file it under, the path to read, and the safe method to read it with
   *   (`get` unless stated)
   * @param {Record<string, unknown>} results accumulator, written in place
   * @returns {Promise<void>}
   */
  async probeOneCloudScheduleRoute(duid, route, results) {
    const method = route.method === "options" ? "options" : "get";
    const verb = method.toUpperCase();

    try {
      const response = await this.api[method](route.path);
      // Roborock wraps most answers in `{api,result,status,success}`. Keep
      // the envelope only when there is no `result` to unwrap, so the log
      // shows the payload rather than the wrapper.
      const payload =
        response?.data?.result === undefined
          ? response?.data
          : response.data.result;

      // Decode BEFORE compacting. `compactDiagnosticPayload` caps strings at
      // 500 characters and arrays at 8 entries; measured on the real scenes
      // answer, that cut every schedule mid-task and would drop a ninth
      // schedule entirely. The raw answer is the only place the measurement
      // is intact.
      const decoded = this.describeCloudScheduleAnswer(payload);

      // An OPTIONS answer says nothing in its body — the whole reading is the
      // `Allow` header — so keep it on the success path too, not only on a
      // refusal.
      const allow = this.readAllowedMethods(response?.headers);

      results[route.label] = {
        path: route.path,
        method: verb,
        ok: true,
        response: payload,
        allow,
        schedules: decoded.length > 0 ? decoded : undefined,
      };

      this.log.debug(
        `Roborock cloud schedule probe for ${this.describeDevice(duid)} — ${verb} ${route.path} answered: ${JSON.stringify(
          this.compactDiagnosticPayload(payload)
        )}${
          allow === undefined
            ? ""
            : ` — the resource allows: ${this.compactDiagnosticPayload(allow)}`
        }`
      );

      if (decoded.length > 0) {
        const [headline, ...entries] = decoded;
        this.log.debug(
          `Roborock cloud schedule probe for ${this.describeDevice(duid)} — ${route.path} carries ${headline}:`
        );
        for (const entry of entries) {
          this.log.debug(
            `Roborock cloud schedule probe for ${this.describeDevice(duid)} —   ${entry}`
          );
        }
      }
    } catch (error) {
      const status = error?.response?.status;
      const message =
        error instanceof Error ? error.message : String(error ?? "");

      // The status alone does not measure the route, and the reporter's answer
      // is why: `user/scene/{id}` came back `400`, not `404`. A 404 would have
      // ruled the resource out; a 400 says the server routed the request and
      // then rejected it, and only its own body says whether that is "no such
      // route", "wrong method" or "that scene is not yours". Axios flattens all
      // of it into `Request failed with status code 400`, which carries nothing.
      //
      // So keep the body. It goes through the same compaction and redaction as
      // a successful answer, because an error envelope is no more ours to print
      // blindly than a successful one.
      const body = error?.response?.data;
      const describedBody =
        body === undefined ? undefined : this.compactDiagnosticPayload(body);

      // And keep the headers' one useful field for the same reason. The
      // refusal we went to this trouble for was "Request method 'GET' is not
      // supported", which names the verb that failed and not the ones that
      // would work; `Allow` is where a servlet puts those.
      const allow = this.readAllowedMethods(error?.response?.headers);

      results[route.label] = {
        path: route.path,
        method: verb,
        ok: false,
        status: status ?? null,
        error: message,
        body: describedBody,
        allow,
      };

      this.log.debug(
        `Roborock cloud schedule probe for ${this.describeDevice(duid)} — ${verb} ${route.path} failed${
          status ? ` with HTTP ${status}` : ""
        }: ${message}${
          describedBody === undefined
            ? ""
            : ` — the server said: ${JSON.stringify(describedBody)}`
        }${
          allow === undefined
            ? ""
            : ` — the resource allows: ${this.compactDiagnosticPayload(allow)}`
        }`
      );
    }
  }

  /**
   * Ask the Roborock CLOUD where a robot's schedules live (#22).
   *
   * Some newer robots decline the device-side `get_server_timer` outright —
   * a Saros 10R (`roborock.vacuum.a144`) answers `-10007 "Not FCC robot"` on
   * every attempt, while the legacy `get_timer` honestly answers `[]`. Both
   * answers are true: that robot has no DEVICE-side timers. Its owner
   * demonstrably has three daily schedules in the app, under the robot's own
   * Schedule screen, so they are held server-side on routes the device
   * protocol knows nothing about.
   *
   * This is a MEASUREMENT, not a feature. It reads the two candidate routes
   * and prints what came back, so the next release can map a real payload
   * instead of a guess. Deliberately constrained:
   *
   * - **Debug only.** Silent for every installation that has not asked for it.
   * - **Safe methods only — GET and OPTIONS.** Nothing here can change a
   *   schedule. OPTIONS carries no body: it asks a resource which methods it
   *   accepts, which is how you find a write target without attempting one.
   *   (Until 3.29.0 the Hawk interceptor also signed every body empty, so a
   *   write could not even have authenticated; it signs bodies now, and the
   *   writes live in `updateCloudSceneParam` / `setCloudSceneEnabled`, each
   *   behind its own `Allow` gate.)
   * - **Once per robot per session,** so a poll cadence cannot turn it into
   *   traffic.
   * - **Never throws.** A probe that breaks startup would be worse than the
   *   missing feature it investigates.
   *
   * @param {string} duid Robot to probe.
   * @returns {Promise<Record<string, unknown> | undefined>} Per-route outcome,
   *   or `undefined` when the probe did not run.
   */
  async probeCloudScheduleRoutes(duid) {
    if (!duid || !this.config?.debug || !this.api) {
      return undefined;
    }

    if (!this._probedCloudScheduleRoutes) {
      this._probedCloudScheduleRoutes = new Set();
    }

    if (this._probedCloudScheduleRoutes.has(duid)) {
      return undefined;
    }

    this._probedCloudScheduleRoutes.add(duid);

    // Route names and shapes cross-checked against python-roborock's
    // `get_schedules` and `get_scenes`. Our own `executeScene` already talks to
    // `user/scene/{id}/execute` on this same client, which is what makes the
    // base URL and the leading-slash convention here a measured fact rather
    // than a hope.
    const routes = [
      { label: "schedules", path: `user/devices/${duid}/jobs` },
      { label: "scenes", path: `user/scene/device/${duid}` },
    ];

    /** @type {Record<string, unknown>} */
    const results = {};

    for (const route of routes) {
      await this.probeOneCloudScheduleRoute(duid, route, results);
    }

    // A HomeKit switch over these schedules has to WRITE, and the only write
    // route measured on this client is `user/scene/{id}/execute`, which RUNS a
    // scene rather than enabling one. The reporter's off-and-on measurement
    // narrowed what such a write would have to change — the `enabled` flag
    // inside the TIMER trigger, not the scene-level one — but not where to
    // send it, and a guessed write endpoint against a live account does not
    // fail politely.
    //
    // So measure the one thing that costs nothing: whether the singular scene
    // resource answers at all. A REST resource that answers GET is the only
    // defensible candidate for a later write, its answer is the payload shape
    // such a write would have to send back, and a 404 rules it out for free.
    //
    // Exactly one scene, deliberately: this is a shape measurement, not an
    // inventory, and an account with nine schedules must not become nine
    // requests. It stays inside the once-per-robot-per-session guard above.
    const [firstSchedule] = parseCloudSceneSchedules(
      /** @type {{response?: unknown}} */ (results.scenes)?.response
    );

    if (firstSchedule) {
      const scenePath = `user/scene/${firstSchedule.id}`;

      await this.probeOneCloudScheduleRoute(
        duid,
        { label: "scene", path: scenePath },
        results
      );

      // The reading that arrived is why this second question exists. That GET
      // came back `400` saying `"Request method 'GET' is not supported"` —
      // which is not "no such route". A servlet only says that when the path
      // IS mapped and the verb is not, so the singular scene resource exists
      // and some other method reaches it. Naming that method is exactly the
      // thing still missing: we know WHAT a write would have to change (the
      // `enabled` flag inside the TIMER trigger) and not WHERE to send it.
      //
      // OPTIONS is how a resource is asked that question without attempting
      // an answer. It is defined as safe, it carries no body, and it cannot
      // alter a schedule — so it is the one step toward a write that does not
      // require the guess this thread has twice refused to make.
      await this.probeOneCloudScheduleRoute(
        duid,
        { label: "sceneMethods", path: scenePath, method: "options" },
        results
      );

      // And that question was answered: the resource allows DELETE and
      // OPTIONS. It is an answer, and not one of the two the thread's own
      // decision rule anticipated. The singular scene resource takes exactly
      // one method that changes anything, and it destroys a schedule rather
      // than toggling one — so there is no write here to put behind a HomeKit
      // switch, and a destructive verb aimed at a stranger's live account to
      // see what happens is not a measurement this project will take.
      //
      // That rules out the resource, not the feature. Our own `executeScene`
      // reaches `user/scene/{id}/execute`, so sub-resources under a scene id
      // demonstrably exist and carry verbs the scene itself does not. Whether
      // one of them is the toggle is the last question this instrument can
      // ask, and it is asked WITH CONTROLS, because on its own an `Allow`
      // header proves nothing:
      //
      //   - `user/scene` — the collection, where a REST API most often keeps
      //     an update;
      //   - `user/scene/{id}/enable` — the literal candidate for the nested
      //     flag the reporter's app flips;
      //   - `user/scene/device/{duid}` — the POSITIVE control. This run has
      //     ALREADY read it successfully, so it is mapped beyond doubt. If
      //     OPTIONS cannot describe even that, the instrument does not see
      //     routes and every other answer in this set is noise. It is also
      //     why the control is this route and not `/execute`: a control must
      //     not be a path whose real verb runs a robot.
      //   - a path that cannot exist — the NEGATIVE control. If THAT comes
      //     back with an Allow header, the server answers everything and no
      //     positive here means anything.
      //
      // Together they bound the search rather than extend it: this round
      // either names a route or shows that no later round would.
      //
      // Asking costs nothing that could alter a schedule, and that is
      // measured rather than assumed: the OPTIONS of the scene resource came
      // back with an EMPTY body and an Allow header, which is a servlet
      // container answering the request itself instead of handing it to the
      // handler behind the path.
      //
      // `param` joined the list in 3.29.0, after the answer to the round above
      // came back (PUT on `enable`, controls clean) and the owner's own
      // account was used to measure what each verb does: `enable` flips the
      // scene-level flag, `param` is where the app's schedule switch lives.
      for (const candidate of [
        { label: "sceneCollectionMethods", path: "user/scene" },
        { label: "sceneEnableMethods", path: `${scenePath}/enable` },
        { label: "sceneParamMethods", path: `${scenePath}/param` },
        {
          label: "mappedRouteControl",
          path: `user/scene/device/${duid}`,
        },
        {
          label: "absentRouteControl",
          path: `${scenePath}/${ABSENT_ROUTE_PROBE_SEGMENT}`,
        },
      ]) {
        await this.probeOneCloudScheduleRoute(
          duid,
          { ...candidate, method: "options" },
          results
        );
      }
    }

    await this.updateRoborockDiagnostics(
      String(duid),
      "lastCloudScheduleProbe",
      results
    );

    return results;
  }

  async updateServerTimer(duid, timerId, enabled, options = {}) {
    if (!this.vacuums[duid]) {
      throw new Error(
        `Vacuum ${this.describeDevice(duid)} is not initialized.`
      );
    }

    return await this.vacuums[duid].updateServerTimer(
      duid,
      timerId,
      enabled,
      options
    );
  }

  /**
   * Whether an `Allow` header names a given method.
   *
   * Parsed rather than string-matched: `Allow: DELETE,OPTIONS` contains the
   * text "OPTIONS" and also the text "DELETE", and a substring test on a
   * header like `PUT,OPTIONS` would answer yes to "UT". The gates that decide
   * whether a write is sent are built on this, so it splits the list and
   * compares whole tokens.
   *
   * @param {unknown} allow the header value, as `readAllowedMethods` returns it
   * @param {string} verb method to look for, case-insensitively
   * @returns {boolean} true only when the header is present and names it
   */
  allowHeaderNames(allow, verb) {
    if (typeof allow !== "string" || allow === "") {
      return false;
    }

    const wanted = verb.trim().toUpperCase();

    return allow
      .split(",")
      .map((part) => part.trim().toUpperCase())
      .includes(wanted);
  }

  /**
   * Read the app's Routines ("scenes") that belong to one robot.
   *
   * `user/scene/device/{duid}` is the route the reporter's three schedules in
   * #22 turned out to live on, the route python-roborock, openHAB, Hubitat and
   * ioBroker all read, and the one this plugin's debug probe has read since
   * 3.23.0. Timer-driven scenes are the app's schedules; the rest are its
   * manually run Routines. Both come back here, raw, for the callers that
   * know which they want.
   *
   * Throws rather than returning an empty list on failure: an empty answer is
   * a fact ("no routines") that a caller may act on by removing switches, and
   * a failed read must never look like that fact.
   *
   * @param {string} duid robot the scenes belong to
   * @returns {Promise<Array<Record<string, unknown>>>} scenes, in cloud order
   */
  async getCloudScenes(duid) {
    if (!this.api) {
      throw new Error("The Roborock cloud API is not initialised yet.");
    }
    if (!duid) {
      throw new Error("A robot id is required to read its routines.");
    }

    const response = await this.api.get(`user/scene/device/${duid}`);
    const envelope = response?.data;

    if (envelope?.success === false) {
      throw new Error(
        `user/scene/device answered ${JSON.stringify(this.compactDiagnosticPayload(envelope))}`
      );
    }

    const result = envelope?.result;
    if (!Array.isArray(result)) {
      throw new Error(
        `user/scene/device did not answer with a list (${typeof result}).`
      );
    }

    return result.filter(
      (scene) => scene && typeof scene === "object" && !Array.isArray(scene)
    );
  }

  /**
   * Ask a cloud scene sub-resource whether it takes the verb we are about to
   * send, and remember a yes for the rest of the session.
   *
   * This is the runtime half of the gate promised in #22: no write is sent
   * to a route until that route's own `Allow` header has named the verb.
   * OPTIONS is a safe method with no body, so asking costs nothing that could
   * alter a schedule. The answer is per route, not per scene — the servlet
   * maps `user/scene/{id}/param` once — so one yes per sub-resource per
   * session is enough, and a no is not cached: the next attempt asks again,
   * because a transient failure to answer must not lock a route out for
   * hours.
   *
   * @param {string | number} sceneId any scene on the account, used to form the path
   * @param {string} subResource `param` or `enable`
   * @param {string} verb the method the write will use
   * @returns {Promise<{allowed: boolean, allow: string | undefined}>}
   */
  async cloudSceneRouteAllows(sceneId, subResource, verb) {
    if (!this._cloudSceneRoutesAllowing) {
      this._cloudSceneRoutesAllowing = new Map();
    }

    const cacheKey = `${subResource}:${verb.toUpperCase()}`;
    const cached = this._cloudSceneRoutesAllowing.get(cacheKey);
    if (cached) {
      return { allowed: true, allow: cached };
    }

    if (!this.api) {
      return { allowed: false, allow: undefined };
    }

    const path = `user/scene/${sceneId}/${subResource}`;
    let allow;
    try {
      const response = await this.api.options(path);
      allow = this.readAllowedMethods(response?.headers);
    } catch (error) {
      // A refusal still carries the header that matters, when it carries
      // anything: `Allow` on a 4xx is how a servlet says "not that verb".
      allow = this.readAllowedMethods(error?.response?.headers);
    }

    const allowed = this.allowHeaderNames(allow, verb);
    if (allowed) {
      this._cloudSceneRoutesAllowing.set(cacheKey, allow);
    }

    this.log.debug(
      `Roborock cloud scene route ${path} ${
        allowed ? "offers" : "does not offer"
      } ${verb.toUpperCase()} (Allow: ${allow ?? "absent"}).`
    );

    return { allowed, allow };
  }

  /**
   * Replace a cloud scene's `param` — the app's own edit, reproduced.
   *
   * Measured 5 Sep 2026 on the owner's account: a JSON body holding the param
   * object answers `{"status":"ok","success":true}`, the server re-creates the
   * triggers under new ids and leaves the action byte for byte. The caller
   * builds the object with `buildSceneParamWithTimersEnabled`, which carries
   * everything through except the one flag it changes, because this write
   * REPLACES the param and anything not sent is gone.
   *
   * Gated on the route's `Allow` header first; throws a plain sentence when
   * the route does not offer PUT, so a switch reverts with a reason instead
   * of a stack trace.
   *
   * @param {string | number} sceneId
   * @param {Record<string, unknown>} param the complete param object to store
   * @returns {Promise<void>}
   */
  async updateCloudSceneParam(sceneId, param) {
    if (!this.api) {
      throw new Error("The Roborock cloud API is not initialised yet.");
    }
    if (!param || typeof param !== "object" || Array.isArray(param)) {
      throw new Error("A scene param must be an object.");
    }

    const gate = await this.cloudSceneRouteAllows(
      sceneId,
      CLOUD_SCENE_PARAM_ROUTE,
      CLOUD_SCENE_WRITE_VERB
    );
    if (!gate.allowed) {
      throw new Error(
        `The Roborock cloud does not offer ${CLOUD_SCENE_WRITE_VERB} on user/scene/{id}/${CLOUD_SCENE_PARAM_ROUTE} (Allow: ${gate.allow ?? "absent"}); the schedule was left as it is.`
      );
    }

    const response = await this.api.put(
      `user/scene/${sceneId}/${CLOUD_SCENE_PARAM_ROUTE}`,
      JSON.stringify(param),
      { headers: { "Content-Type": "application/json" } }
    );

    this.assertCloudWriteSucceeded(
      response,
      `user/scene/${sceneId}/${CLOUD_SCENE_PARAM_ROUTE}`
    );
  }

  /**
   * Switch a cloud scene on or off at scene level.
   *
   * Measured 5 Sep 2026 on the owner's account: `PUT user/scene/{id}/enable`
   * with the FORM body `enabled=true|false` answers `success:true` and flips
   * the scene's own `enabled` field, leaving the timer's nested flag alone.
   * A JSON body on the same route answers `400 parameter.error`, which is
   * why this one is a form.
   *
   * This is not the flag the app flips for its schedule switch (that is the
   * TIMER trigger's, via `updateCloudSceneParam`), but a scene disabled here
   * never fires, so enabling a schedule has to make sure this flag is on too.
   *
   * @param {string | number} sceneId
   * @param {boolean} enabled
   * @returns {Promise<void>}
   */
  async setCloudSceneEnabled(sceneId, enabled) {
    if (!this.api) {
      throw new Error("The Roborock cloud API is not initialised yet.");
    }

    const gate = await this.cloudSceneRouteAllows(
      sceneId,
      CLOUD_SCENE_ENABLE_ROUTE,
      CLOUD_SCENE_WRITE_VERB
    );
    if (!gate.allowed) {
      throw new Error(
        `The Roborock cloud does not offer ${CLOUD_SCENE_WRITE_VERB} on user/scene/{id}/${CLOUD_SCENE_ENABLE_ROUTE} (Allow: ${gate.allow ?? "absent"}); the routine was left as it is.`
      );
    }

    const response = await this.api.put(
      `user/scene/${sceneId}/${CLOUD_SCENE_ENABLE_ROUTE}`,
      hawkSignature.formBody({ enabled: Boolean(enabled) }),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
    );

    this.assertCloudWriteSucceeded(
      response,
      `user/scene/${sceneId}/${CLOUD_SCENE_ENABLE_ROUTE}`
    );
  }

  /**
   * Run a cloud scene now — the app's "Routine" play button.
   *
   * `POST user/scene/{id}/execute` is the one scene write every open-source
   * client agrees on (python-roborock, Home Assistant, openHAB, Hubitat,
   * ioBroker), and the one this plugin has carried since its ioBroker days.
   * No `Allow` gate here: the route is established, and OPTIONS on it was
   * measured to answer `POST,OPTIONS` on 5 Sep 2026.
   *
   * @param {string | number} sceneId
   * @returns {Promise<void>}
   */
  async executeCloudScene(sceneId) {
    if (!this.api) {
      throw new Error("The Roborock cloud API is not initialised yet.");
    }

    const response = await this.api.post(`user/scene/${sceneId}/execute`);
    this.assertCloudWriteSucceeded(response, `user/scene/${sceneId}/execute`);
  }

  /**
   * The cloud wraps a write's answer as `{api,result,status,success}`; a 200
   * with `success:false` is still a refusal and must not pass as done.
   *
   * @param {unknown} response axios response
   * @param {string} path for the message
   * @returns {void}
   */
  assertCloudWriteSucceeded(response, path) {
    const envelope = /** @type {{data?: unknown}} */ (response)?.data;
    const success = /** @type {{success?: unknown}} */ (envelope)?.success;
    if (success === false) {
      throw new Error(
        `${path} answered ${JSON.stringify(this.compactDiagnosticPayload(envelope))}`
      );
    }
  }

  async getStatus(duid, options = {}) {
    try {
      if (!this.vacuums[duid]) {
        this.log.debug(
          `Skipping status refresh for ${this.describeDevice(duid)}; the Roborock device runtime is not initialized yet.`
        );
        return;
      }

      const robotVersion = await this.getRobotVersion(duid);
      if (b01Q7Adapter.isB01Protocol(robotVersion)) {
        await this.refreshB01Status(duid, options);
        return;
      }

      const attribute = options.force ? "force" : "state";
      const parameterOptions = options.preferCloud
        ? { preferCloud: true }
        : undefined;
      if (parameterOptions) {
        await this.vacuums[duid].getParameter(
          duid,
          "get_status",
          attribute,
          parameterOptions
        );
        return;
      }

      await this.vacuums[duid].getParameter(duid, "get_status", attribute);
    } catch (error) {
      this.catchError(error, "getStatus", duid);
    }
  }

  /**
   * The freshest status this robot has actually reported, if the dedicated B01
   * poll loop has already had a successful answer for it.
   *
   * The loop keeps this so a later full cluster rebuild can prefer it over the
   * slower HomeData snapshot. It is exposed because the accessory that needs it
   * may not exist yet at the moment it arrives: discovery runs in the
   * startService callback, so a live frame can be dropped twice over in silence
   * — `notifyVacuumByDuid` finds no accessory for the duid, and
   * `updateMatterStateFromMessage` returns early while `registered` is false —
   * with nothing to redeliver it afterwards. Reading it back is what lets a
   * newly usable accessory start from the robot's real status instead of the
   * pairing-day snapshot.
   *
   * A classic robot has the same gap: startup waits for its first
   * `get_status` before the accessories register, and that reply was dropped
   * the same way. Its last reply is kept by its vacuum. `null` means nothing
   * is known, never a value.
   *
   * @param {string} duid
   * @returns {Record<string, unknown> | null}
   */
  getLastKnownLiveStatus(duid) {
    return (
      this._b01StatusState?.get(duid)?.lastV1Status ||
      this.vacuums[duid]?.lastStatusReply?.get(duid) ||
      null
    );
  }

  /**
   * Ask a Q10 to push its full status (dpRequestDps), at most once a minute.
   *
   * A Q10 has no status read: the dialect sends no reply. It does push its
   * datapoints, on change and on this request, and the push path reads them
   * (onB01DatapointPush). The request is fire-and-forget, so it resolves to
   * nothing, publishes nothing and is never counted as a failed read; a
   * request the cloud could not carry is only noted at debug level.
   *
   * @param {string} duid
   * @param {{force?: boolean}} [options]
   * @returns {Promise<null>}
   */
  async requestB01Q10StatusPush(duid, options = {}) {
    if (!this._b01Q10StatusRequestAt) {
      this._b01Q10StatusRequestAt = new Map();
    }
    const gapMs = options.force
      ? B01_STATUS_FORCED_GAP_MS
      : B01_Q10_STATUS_REQUEST_GAP_MS;
    if (Date.now() - (this._b01Q10StatusRequestAt.get(duid) || 0) < gapMs) {
      return null;
    }
    this._b01Q10StatusRequestAt.set(duid, Date.now());

    if (!this._b01Q10StatusNoticed) {
      this._b01Q10StatusNoticed = new Set();
    }
    if (!this._b01Q10StatusNoticed.has(duid)) {
      this._b01Q10StatusNoticed.add(duid);
      this.log.info(
        `${this.describeDevice(duid)} speaks the B01 Q10 dialect, which has no status read, so its state comes from the datapoints it pushes. The plugin asks it to push a full status once a minute.`
      );
    }

    try {
      await this.messageQueueHandler.sendRequest(
        duid,
        b01Q10Adapter.REQUEST_STATUS_PUSH,
        {}
      );
    } catch (error) {
      this.log.debug(
        `The Q10 status request for ${this.describeDevice(duid)} was not sent: ${error?.message || error}`
      );
    }
    return null;
  }

  /**
   * Say once per robot that its B01 model names neither dialect family, and
   * what that means for the user. Every request to it is refused at the send
   * choke point; this is the one line that explains why.
   *
   * @param {string} duid
   */
  noteB01FamilyUnknown(duid) {
    if (!this._b01FamilyUnknownNoticed) {
      this._b01FamilyUnknownNoticed = new Set();
    }
    const model = this.getProductAttribute(duid, "model");
    const key = `${duid}:${model}`;
    if (this._b01FamilyUnknownNoticed.has(key)) {
      return;
    }
    this._b01FamilyUnknownNoticed.add(key);
    this.log.info(
      `${this.describeDevice(duid)} speaks the B01 protocol, but its model (${model ? `'${model}'` : "missing from the Roborock home data"}) is neither a Q7 (sc*) nor a Q10 (ss*), so the plugin cannot tell which of the two B01 dialects it speaks and sends it nothing. Its tile follows the Roborock cloud snapshot, and commands from Apple Home fail until the model is known. python-roborock refuses such a model too; please report the model in issue #19.`
    );
  }

  /**
   * Name a Q7 work status the adapter has no translation for, once per robot
   * and code. The answer is published without a state rather than as Idle, so
   * this line is the only place the number shows up.
   *
   * @param {string} duid
   * @param {unknown} status
   */
  noteUnknownB01WorkStatus(duid, status) {
    if (!this._b01UnknownWorkStatuses) {
      this._b01UnknownWorkStatuses = new Set();
    }
    const key = `${duid}:${status}`;
    if (this._b01UnknownWorkStatuses.has(key)) {
      return;
    }
    this._b01UnknownWorkStatuses.add(key);
    this.log.info(
      `${this.describeDevice(duid)} reports work status ${status}, which this plugin has no translation for, so its tile keeps the last known state. If it persists, please report the number and what the Roborock app shows.`
    );
  }

  /**
   * Follow a Q7's `current_map_id` from its status. A change means the robot
   * switched maps, so the room list (room ids are per map) and the map id the
   * live-room fallback asks for are both stale: the cached id is dropped and
   * the rooms are refreshed at once rather than at the next 6-hour refresh.
   *
   * The status id is used only as this signal. The map asked for is still the
   * one `service.get_map_list` marks current, because nothing documents that
   * the two numberings are the same.
   *
   * @param {string} duid
   * @param {{currentMapId?: unknown}} refreshState
   * @param {unknown} currentMapId
   */
  noteB01CurrentMapId(duid, refreshState, currentMapId) {
    if (currentMapId === undefined || currentMapId === null) {
      return;
    }
    const previous = refreshState.currentMapId;
    refreshState.currentMapId = currentMapId;
    if (previous === undefined || previous === currentMapId) {
      return;
    }
    this.log.info(
      `${this.describeDevice(duid)} switched maps (${previous} -> ${currentMapId}); refreshing its rooms.`
    );
    this._b01MapIds?.delete(duid);
    void this.refreshB01Rooms(duid, { force: true }).catch((error) => {
      this.log.debug(
        `Room refresh after a map switch failed for ${duid}: ${error?.message || error}`
      );
    });
  }

  /**
   * The id of the map a Q7 marks current, from `service.get_map_list`, asked
   * once and then reused until the robot reports a map switch.
   *
   * @param {string} duid
   * @returns {Promise<number | null>}
   */
  async b01CurrentMapId(duid) {
    if (!this._b01MapIds) {
      this._b01MapIds = new Map();
    }
    if (this._b01MapIds.has(duid)) {
      return this._b01MapIds.get(duid);
    }
    const mapListData = await this.messageQueueHandler.sendRequest(
      duid,
      "get_map_list",
      {}
    );
    // Acknowledged here, not after the map upload: a robot that answers the
    // list in 200 ms must not have its counter held open by a silent upload.
    this.noteMethodAnswered(duid, "get_map_list");
    const mapId = b01Q7Adapter.findCurrentMapId(mapListData);
    if (mapId !== null) {
      this._b01MapIds.set(duid, mapId);
    }
    return mapId;
  }

  async refreshB01Status(duid, options = {}) {
    // A Q10 (`ss*`) is never sent a status READ: the dialect has no reply,
    // so a read could only be refused, and a refused read counted as a
    // failure warned about a healthy robot every few minutes (#14). It is
    // asked to push instead, and what it pushes is read on the push path.
    if (this.b01Family(duid) === b01Q7Adapter.B01_FAMILY.Q10) {
      return this.requestB01Q10StatusPush(duid, options);
    }
    if (this.b01Family(duid) === null) {
      this.noteB01FamilyUnknown(duid);
      return null;
    }

    // Q7/B01 status snapshot via prop.get, mapped to v1-shaped fields and
    // dispatched on the existing live-message path so the Matter accessory
    // updates exactly like it does for classic robots.
    //
    // Classic robots' 15-second status tick relies on getParameter's internal
    // throttling; this path, ticked every 15 seconds by the B01 loop, must
    // throttle itself or every tick becomes a cloud request. Periodic
    // refreshes are paced by the adaptive cadence below, forced refreshes
    // (post-command, robot pushes) at most every 1.5s, and concurrent callers
    // share one in-flight request.
    if (!this._b01StatusState) {
      this._b01StatusState = new Map();
    }
    let refreshState = this._b01StatusState.get(duid);
    if (!refreshState) {
      refreshState = {
        lastAttemptAt: 0,
        inflight: null,
        consecutiveFailures: 0,
        failureWarned: false,
      };
      this._b01StatusState.set(duid, refreshState);
    }

    if (refreshState.inflight) {
      return refreshState.inflight;
    }

    // Throttle on ATTEMPTS, not successes: a robot or cloud that stops
    // answering must not turn the 15-second poll tick into a retry storm.
    // Adaptive cadence: while the robot is actively working (cleaning,
    // returning, docking) every 15s loop tick is allowed through so state
    // transitions reach Matter controllers within seconds; at rest the
    // conservative cadence below applies.
    const isActive = B01_ACTIVE_V1_STATES.has(refreshState.lastKnownV1State);
    // 45s while idle was the dominant part of the delay before a run showed
    // up at all: a clean started from the Roborock app or a schedule is
    // invisible to the plugin until the next poll gets through. 25s halves
    // that worst case for one extra request per robot per minute while
    // parked, which is negligible next to the active cadence.
    const minimumGapMs = options.force
      ? B01_STATUS_FORCED_GAP_MS
      : isActive
        ? B01_STATUS_ACTIVE_GAP_MS
        : B01_STATUS_IDLE_GAP_MS;
    if (Date.now() - refreshState.lastAttemptAt < minimumGapMs) {
      return null;
    }
    refreshState.lastAttemptAt = Date.now();

    refreshState.inflight = (async () => {
      try {
        const data = await this.messageQueueHandler.sendRequest(
          duid,
          "get_status",
          []
        );
        // python-roborock refuses a prop.get answer that is not an object
        // (b01_q7_channel.find_response). Read as an empty status it would
        // publish nothing true and reset the failure streak, so it is a
        // failed read like any other.
        if (data === null || typeof data !== "object" || Array.isArray(data)) {
          throw new Error(
            `The robot answered the status read without a status (${JSON.stringify(data)}).`
          );
        }
        const v1Status = b01Q7Adapter.mapStatusToV1(data, this.b01Family(duid));
        if (v1Status.state === undefined && data.status !== undefined) {
          this.noteUnknownB01WorkStatus(duid, data.status);
        }
        this.noteB01CurrentMapId(duid, refreshState, data.current_map_id);
        // A run that has just started is the moment the user is watching, and
        // it was also the slowest: the live-room fetch below rides its own
        // throttle, counted from the last attempt, so the first room of a run
        // could wait a further gap on top of the poll that noticed the robot
        // at all. Clearing the stamp on the idle -> active transition makes
        // that first fetch immediate; the throttle still paces every fetch
        // after it.
        const wasFetching = B01_LIVE_ROOM_FETCH_V1_STATES.has(
          refreshState.lastKnownV1State
        );
        const isFetching = B01_LIVE_ROOM_FETCH_V1_STATES.has(v1Status.state);
        if (isFetching && !wasFetching) {
          const liveState = this._b01LiveRoomState?.get(duid);
          if (liveState) {
            liveState.lastAttemptAt = 0;
          }
        }
        // An answer without a known work status leaves the last known one
        // standing, here as on the tile.
        this.rememberB01LiveStatus(duid, v1Status);

        if (refreshState.consecutiveFailures > 0) {
          // ANNOUNCE A RECOVERY ONLY FROM A FAILURE THE LOG ANNOUNCED.
          //
          // The attempts themselves are debug-level until the 10th, so a
          // single transient miss that healed on the next tick used to
          // produce an info line reporting a recovery from something the
          // user had never been told about. On a robot with a flaky link
          // that is a steady drip of good news about invisible bad news.
          //
          // The counterpart matters just as much: a streak that DID reach
          // the warning must still get its closing line, or the log's last
          // word on the channel stays "broken" long after it healed.
          const announce = refreshState.failureWarned;
          refreshState.failureWarned = false;
          (announce ? this.log.info : this.log.debug).call(
            this.log,
            `B01 status for ${this.describeDevice(duid)} recovered after ${refreshState.consecutiveFailures} failed attempt(s) (the attempts themselves are debug-level).`
          );
        }
        refreshState.consecutiveFailures = 0;

        if (!refreshState.firstSuccessLogged) {
          refreshState.firstSuccessLogged = true;
          this.log.info(
            `B01 status online for ${this.describeDevice(duid)}: state=${v1Status.state ?? "unknown"}, battery=${v1Status.battery ?? "?"}%, charging=${v1Status.charge_status === undefined ? "unknown" : v1Status.charge_status === 1 ? "yes" : "no"}.`
          );
        }

        // Template args are evaluated even when debug logging is off, and
        // this line runs on every successful poll — gate the stringify.
        if (this.config.debug) {
          this.log.debug(
            `B01 status for ${duid}: ${JSON.stringify(data)} -> ${JSON.stringify(v1Status)}`
          );
        }

        if (this.deviceNotify) {
          this.deviceNotify("CloudMessage", { duid, payload: [v1Status] });
        }

        if (B01_LIVE_ROOM_FETCH_V1_STATES.has(v1Status.state)) {
          // Fire-and-forget: the live-room refresh has its own throttle and
          // single-flight guard, and a map fetch failure must never disturb
          // the status flow.
          void this.refreshB01LiveRoom(duid).catch(() => undefined);
        } else if (B01_LIVE_ROOM_CLEAR_V1_STATES.has(v1Status.state)) {
          this.clearB01LiveRoom(duid);
        }

        return v1Status;
      } catch (error) {
        refreshState.consecutiveFailures += 1;
        const message = error?.message || String(error);
        if (refreshState.consecutiveFailures % 10 === 0) {
          refreshState.failureWarned = true;
          this.log.warn(
            `B01 status has failed ${refreshState.consecutiveFailures} times in a row for ${this.describeDevice(duid)}. Last error: ${message}`
          );
        } else {
          this.log.debug(
            `B01 status attempt ${refreshState.consecutiveFailures} failed for ${duid}: ${message}`
          );
        }
        return null;
      } finally {
        refreshState.inflight = null;
      }
    })();

    return refreshState.inflight;
  }

  /**
   * Re-check every robot's polling intervals, from the home-data refresh.
   *
   * THIS USED TO SKIP EVERY CLASSIC ROBOT, AND THAT WAS A DEAD END IT COULD
   * NOT COME BACK FROM.
   *
   * `manageDeviceIntervals` stops both intervals when the robot reads as
   * offline and restarts them when it reads as online. The restart half was
   * unreachable for a classic robot, because the only other caller sits
   * inside the `get_status` handler — i.e. it only runs when a status poll
   * SUCCEEDS, and `getStatusIntervalHandle` is the one thing that drives
   * those polls. Once the intervals were cleared, nothing was left alive to
   * notice the robot had come back.
   *
   * `onlineChecker` reads the cached home-data snapshot, which lags by up to
   * one refresh, so the trigger was ordinary: robot drops off wifi, comes
   * back, its LAN socket reconnects first, the next local poll succeeds, the
   * stale snapshot still says offline, both intervals die. From then on the
   * Apple Home tile froze on the last known state until the user pressed a
   * button or restarted Homebridge.
   *
   * This runs on the home-data cadence, which is exactly the clock that
   * decides `onlineChecker`'s answer, so a robot that comes back is picked up
   * on the same tick that notices it. The B01 status loop stays B01-only —
   * that is a different mechanism and it is started unconditionally below.
   */
  superviseDeviceIntervals() {
    this.startB01StatusLoop();

    for (const duid of this.initializedVacuumDuids) {
      void this.manageDeviceIntervals(duid).catch(() => undefined);
    }
  }

  /**
   * The supervisor's name from when it covered only B01 robots: they never
   * enter the v1 getParameter flow that normally restarts device intervals
   * after an offline period, so one online flap would kill their status
   * polling forever. superviseDeviceIntervals now covers every robot.
   * @deprecated Kept so existing callers and tests keep working.
   */
  superviseB01DeviceIntervals() {
    this.superviseDeviceIntervals();
  }

  /**
   * Dedicated status loop for B01/Q7 robots, independent of the fragile
   * per-device v1 interval machinery. Ticks every B01_STATUS_TICK_MS (15s)
   * and asks getStatus for every initialized B01 device; the attempt
   * throttle in refreshB01Status keeps requests at least 12s apart while the
   * robot is working and 25s apart at rest, which on a 15s tick lets every
   * tick through while working and every other tick at rest. Idempotent:
   * safe to call from the HomeData supervisor, which revives the loop if
   * anything cleared it.
   */
  startB01StatusLoop() {
    if (this.b01StatusLoopHandle) {
      return;
    }

    const hasB01Device = [...this.initializedVacuumDuids].some((duid) =>
      this.isB01Device(duid)
    );
    if (!hasB01Device) {
      return;
    }

    // The gaps are minimums between reads, so on a fixed tick a read lands on
    // the first tick past each gap.
    this.log.info(
      `Starting the dedicated B01/Q7 status loop (a status read every ${(Math.ceil(B01_STATUS_ACTIVE_GAP_MS / B01_STATUS_TICK_MS) * B01_STATUS_TICK_MS) / 1000}s while a robot works, every ${(Math.ceil(B01_STATUS_IDLE_GAP_MS / B01_STATUS_TICK_MS) * B01_STATUS_TICK_MS) / 1000}s at rest).`
    );
    const pollAllB01 = (options) => {
      for (const duid of this.initializedVacuumDuids) {
        if (this.isB01Device(duid)) {
          void this.getStatus(duid, options).catch(() => undefined);
        }
      }
    };

    // First poll immediately: after a restart the Matter store holds the
    // registration snapshot (HomeData fallback), and the sooner the real
    // values land, the sooner controllers receive a genuine change report.
    //
    // But only into a cloud session that is actually up. A B01 request is
    // cloud-only, so one issued before the MQTT session is established is
    // refused before it reaches the wire — and a refused attempt still stamps
    // the attempt throttle, which pushes the retry past the 15s tick and into
    // the one at 30s. Skipping the attempt costs nothing and buys both: no
    // spurious "recovered after 1 failed attempt(s)" line, and a first real
    // status at the next tick instead of the one after it.
    //
    // A connector that cannot answer the question is treated as usable, so a
    // caller without a live connector keeps the behaviour it always had.
    const cloudSessionUp =
      typeof this.rr_mqtt_connector?.isConnected === "function"
        ? this.rr_mqtt_connector.isConnected()
        : true;
    if (cloudSessionUp) {
      pollAllB01({ force: true });
    } else {
      this.log.debug(
        "Holding the first B01/Q7 status poll until the Roborock cloud session is up; the loop tick will take it."
      );
    }
    this.b01StatusLoopHandle = this.setInterval(pollAllB01, B01_STATUS_TICK_MS);
  }

  getB01RoomCache(duid) {
    const stored = this.getStateAsync("B01Rooms");
    if (stored && typeof stored.val === "string") {
      try {
        const all = JSON.parse(stored.val);
        const rooms = all?.[duid];
        return Array.isArray(rooms) ? rooms : [];
      } catch {
        return [];
      }
    }
    return [];
  }

  async setB01RoomCache(duid, rooms) {
    const stored = this.getStateAsync("B01Rooms");
    let all = {};
    if (stored && typeof stored.val === "string") {
      try {
        all = JSON.parse(stored.val) || {};
      } catch {
        all = {};
      }
    }
    all[duid] = rooms;
    await this.setStateAsync("B01Rooms", {
      val: JSON.stringify(all),
      ack: true,
    });
    this.endFirstB01RoomWaits(duid);
  }

  /**
   * Wait, at most B01_FIRST_ROOMS_WAIT_MS, for the first room list of an
   * online B01 robot that has none yet, before its Matter accessory is
   * created. Homebridge fixes an accessory's clusters when it registers it,
   * so a robot registered without rooms shows none until Homebridge restarts;
   * a Q7's room read at start (refreshMatterServiceAreaRoomMappings) and a
   * Q10's map push usually answer within a second or two.
   *
   * @param {string} duid
   * @returns {Promise<void>}
   */
  waitForFirstB01Rooms(duid) {
    if (!this._b01FirstRoomWaited) {
      this._b01FirstRoomWaited = new Map();
    }
    // One wait per robot per process: discovery starts every robot's wait
    // at once, and the robot's own registration then joins it instead of
    // waiting again.
    const started = this._b01FirstRoomWaited.get(duid);
    if (started) {
      return started;
    }
    if (
      !this.config.enableMatterServiceArea ||
      !this.isB01Device(duid) ||
      !this.getVacuumDeviceInfo(duid, "online") ||
      this.getB01RoomCache(duid).length > 0
    ) {
      return Promise.resolve();
    }
    if (!this._b01FirstRoomWaits) {
      this._b01FirstRoomWaits = new Map();
    }
    const waits = this._b01FirstRoomWaits.get(duid) || new Set();
    this._b01FirstRoomWaits.set(duid, waits);
    const waiting = new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        waits.delete(end);
        resolve();
      };
      const timer = setTimeout(end, B01_FIRST_ROOMS_WAIT_MS);
      timer.unref?.();
      waits.add(end);
    });
    this._b01FirstRoomWaited.set(duid, waiting);
    return waiting;
  }

  /**
   * End the waits for a robot's first rooms: a list arrived, or the room
   * read has concluded without one.
   * @param {string} duid
   */
  endFirstB01RoomWaits(duid) {
    for (const end of [...(this._b01FirstRoomWaits?.get(duid) || [])]) {
      end();
    }
  }

  /**
   * Fetch and cache the Q7 room list: map list -> current map id ->
   * service.upload_by_mapid -> MAP_RESPONSE (protocol 301) -> AES-ECB/zlib
   * decode -> SCMap protobuf -> {roomId, roomName}. Rooms rarely change, so
   * refreshes are throttled to once per 6 hours unless forced.
   *
   * The 6-hour stamp is written only on SUCCESS, which is right for the happy
   * path and was the whole story for a refresh that cannot succeed: a robot
   * that never completes one never closes the throttle either, so it is asked
   * again by every periodic poll. Both cases below exist to bound that.
   * @param {string} duid
   * @param {{force?: boolean}} [options]
   * @returns {Promise<any[]>}
   */
  async refreshB01Rooms(duid, options = {}) {
    // A Q10 is never sent the Q7 map reads: its dialect cannot answer them,
    // and a refusal that never succeeds would never stamp the throttle below
    // either, repeating on every poll.
    if (this.b01Family(duid) === b01Q7Adapter.B01_FAMILY.Q10) {
      // A Q10's rooms arrive in the map it pushes (onB01MapFrame). One that
      // has none yet is asked to push; the answer fills the cache.
      if (this.getB01RoomCache(duid).length === 0) {
        await this.requestB01Q10StatusPush(duid, { force: true });
      }
      return this.getB01RoomCache(duid);
    }
    if (this.b01Family(duid) !== b01Q7Adapter.B01_FAMILY.Q7) {
      return this.getB01RoomCache(duid);
    }

    if (!this._b01RoomRefreshAt) {
      this._b01RoomRefreshAt = new Map();
    }
    const lastAt = this._b01RoomRefreshAt.get(duid) || 0;
    if (!options.force && Date.now() - lastAt < B01_ROOM_REFRESH_GAP_MS) {
      return this.getB01RoomCache(duid);
    }

    if (!this._b01RoomRefreshFailures) {
      this._b01RoomRefreshFailures = new Map();
    }
    const failureState = this._b01RoomRefreshFailures.get(duid);
    if (
      !options.force &&
      failureState &&
      Date.now() - failureState.lastAttemptAt <
        roomRefreshRetryGapMs(failureState.consecutiveFailures)
    ) {
      return this.getB01RoomCache(duid);
    }

    try {
      // A room refresh re-reads the map list: it is what notices a new map.
      this._b01MapIds?.delete(duid);
      const mapId = await this.b01CurrentMapId(duid);
      if (mapId === null) {
        // A reply arrived, so the channel is up; there is simply no map yet.
        // That is not a failure and must not accrue a backoff, or a robot
        // still building its first map would be asked ever more rarely
        // precisely while the answer is about to become available.
        this._b01RoomRefreshFailures.delete(duid);
        this.log.debug(`No B01 map available yet for ${duid}; rooms deferred.`);
        this.endFirstB01RoomWaits(duid);
        return this.getB01RoomCache(duid);
      }

      const { rooms } = await this.sendB01MapRequest(duid, mapId);

      this._b01RoomRefreshFailures.delete(duid);
      this._b01RoomRefreshAt.set(duid, Date.now());
      await this.setB01RoomCache(duid, rooms);
      this.announceB01Rooms(duid, rooms);
      return rooms;
    } catch (error) {
      this._b01RoomRefreshFailures.set(duid, {
        lastAttemptAt: Date.now(),
        consecutiveFailures: (failureState?.consecutiveFailures || 0) + 1,
      });
      this.endFirstB01RoomWaits(duid);
      throw error;
    }
  }

  /**
   * The key a Q7 encrypts its map frames with (python-roborock
   * create_map_key: serial and model).
   * @param {string} duid
   * @returns {Buffer}
   */
  b01MapKey(duid) {
    return b01Q7Adapter.createMapKey(
      this.getVacuumDeviceInfo(duid, "sn"),
      this.getProductAttribute(duid, "model")
    );
  }

  /**
   * Every protocol-301 frame from a B01 robot, decoded once and routed by
   * what it is.
   *
   * A Q7 sends two kinds of map frame and they answer different questions.
   * The live map (mapType 0) is pushed while it cleans and carries where the
   * robot is now; it feeds the live room whether or not anything was asked.
   * Any other type is a saved map, which `service.upload_by_mapid` returns:
   * room names and outlines, and a pose that is a placeholder ("a saved map
   * carries no live pose", python-roborock b01_map_parser). Only a saved map
   * settles a pending map request, because that is what it asked for.
   *
   * Until this existed, whichever 301 frame arrived first settled the request
   * and its pose was read as the robot's position. That is the field's "226 of
   * 227 fetches carried a placeholder": the saved map, nearly every time, and
   * now and then a live push that happened to arrive first. Every other live
   * push went through the classic map parser and was counted as a frame for
   * another controller.
   *
   * @param {string} duid
   * @param {Buffer} rawPayload
   * @returns {boolean} whether the frame settled a pending request
   */
  onB01MapFrame(duid, rawPayload) {
    const family = this.b01Family(duid);
    if (family === b01Q7Adapter.B01_FAMILY.Q10) {
      // A Q10 pushes its current map after dpRequestDps; its rooms are read
      // from it (b01Q10Adapter.parseQ10MapRooms). Trace and record packets
      // carry no rooms and are not read.
      try {
        const packet = b01Q10Adapter.parseQ10MapRooms(rawPayload);
        if (packet) {
          void this.noteB01MapRooms(duid, packet.rooms, { announce: true });
        }
      } catch (error) {
        this.log.debug(
          `A Q10 map packet from ${this.describeDevice(duid)} could not be read: ${error?.message || error}`
        );
      }
      return false;
    }
    if (family !== b01Q7Adapter.B01_FAMILY.Q7) {
      return false;
    }
    const pending = this.pendingB01MapRequests?.get(duid);

    let parsed;
    try {
      parsed = b01Q7Adapter.parseScMapLiveState(
        b01Q7Adapter.decodeMapPayload(rawPayload, this.b01MapKey(duid))
      );
    } catch (error) {
      // The robot did answer; what it sent could not be read. Said as such,
      // never as a robot that did not answer.
      const message = `A map frame from ${this.describeDevice(duid)} arrived but could not be decoded: ${error?.message || error}`;
      if (!pending) {
        this.log.debug(message);
        return false;
      }
      this.settleB01MapRequest(
        duid,
        pending,
        Object.assign(new Error(message), { unansweredRequest: false })
      );
      return true;
    }

    // Rooms come from the saved map. A live frame is for the position: what
    // it lists is not known to be every room, by name, so it names rooms
    // only for a robot whose saved rooms are not known yet, and it never
    // postpones the saved-map read that replaces them.
    const live = parsed.mapType === b01Q7Adapter.B01_LIVE_MAP_TYPE;
    if (
      parsed.rooms.length > 0 &&
      (!live || this.getB01RoomCache(duid).length === 0)
    ) {
      void this.noteB01MapRooms(duid, parsed.rooms, { live });
    }

    if (live) {
      if (pending) {
        pending.liveFrames += 1;
      }
      this.applyB01LiveFrame(duid, parsed);
      return false;
    }

    if (!pending) {
      this.log.debug(
        `A saved map (map type ${parsed.mapType}) from ${this.describeDevice(duid)} arrived with no map request waiting.`
      );
      return false;
    }
    this.settleB01MapRequest(duid, pending, null, parsed);
    return true;
  }

  /**
   * Settle a pending `service.upload_by_mapid` request, once.
   * @param {string} duid
   * @param {any} entry
   * @param {Error | null} error
   * @param {any} [parsed]
   */
  settleB01MapRequest(duid, entry, error, parsed) {
    if (this.pendingB01MapRequests?.get(duid) !== entry) {
      return;
    }
    this.clearTimeout(entry.timeout);
    this.pendingB01MapRequests.delete(duid);
    if (error) {
      entry.reject(error);
    } else {
      entry.resolve(parsed);
    }
  }

  /**
   * Keep the room-name cache in step with the rooms a map frame carries, and
   * for a saved map postpone the scheduled room refresh. Written only on
   * change: the cache is persisted.
   * @param {string} duid
   * @param {Array<{roomId: number, roomName: string}>} rooms
   * @param {{announce?: boolean, live?: boolean}} [options] `announce`: log
   *   a changed list, as a room refresh does (the only source of a Q10's
   *   rooms); `live`: from a Q7 live frame, which settles no room refresh
   */
  async noteB01MapRooms(duid, rooms, options = {}) {
    if (!options.live) {
      if (!this._b01RoomRefreshAt) {
        this._b01RoomRefreshAt = new Map();
      }
      this._b01RoomRefreshAt.set(duid, Date.now());
    }
    if (JSON.stringify(this.getB01RoomCache(duid)) === JSON.stringify(rooms)) {
      return;
    }
    await this.setB01RoomCache(duid, rooms);
    if (options.announce) {
      this.announceB01Rooms(duid, rooms);
    }
  }

  /**
   * The robot's rooms at info when they are new to this run or have changed.
   * A Q7's are read again every few hours, and the same list 13 times in two
   * days told nobody anything.
   * @param {string} duid
   * @param {Array<{roomId: number, roomName?: string}>} rooms
   */
  announceB01Rooms(duid, rooms) {
    this._announcedB01Rooms = this._announcedB01Rooms ?? new Map();
    const names = rooms
      .map((room) => `${room.roomName || "?"} (${room.roomId})`)
      .join(", ");
    const line = `B01 rooms for ${this.describeDevice(duid)}: ${names || "none reported"}.`;
    if (this._announcedB01Rooms.get(duid) === names) {
      this.log.debug(line);
      return;
    }
    this._announcedB01Rooms.set(duid, names);
    this.log.info(line);
  }

  /**
   * Ask a Q7 for its current saved map (`service.upload_by_mapid`). Resolves
   * with the decoded map once a saved map arrives (see onB01MapFrame); a live
   * frame that arrives meanwhile goes to the live room instead.
   *
   * @param {string} duid
   * @param {number} mapId
   * @returns {Promise<ReturnType<typeof b01Q7Adapter.parseScMapLiveState>>}
   */
  async sendB01MapRequest(duid, mapId) {
    if (!this.pendingB01MapRequests) {
      this.pendingB01MapRequests = new Map();
    }
    const existing = this.pendingB01MapRequests.get(duid);
    if (existing) {
      return existing.promise;
    }

    await this.rr_mqtt_connector.waitUntilReady?.();

    const messageID = b01Q7Adapter.createB01MessageId();
    const timestamp = Math.floor(Date.now() / 1000);
    const payload = await this.message.buildPayload(
      duid,
      101,
      messageID,
      b01Q7Adapter.B01_MAP_UPLOAD_METHOD,
      { map_id: mapId },
      false,
      false
    );
    const roborockMessage = await this.message.buildRoborockMessage(
      duid,
      101,
      timestamp,
      payload
    );
    if (!roborockMessage) {
      throw new Error(
        `Failed to build the B01 map request for ${this.describeDevice(duid)}.`
      );
    }

    const concurrent = this.pendingB01MapRequests.get(duid);
    if (concurrent) return concurrent.promise;

    let entry;
    const promise = new Promise((resolve, reject) => {
      entry = { resolve, reject, timeout: undefined, liveFrames: 0 };
    });
    entry.promise = promise;
    this.pendingB01MapRequests.set(duid, entry);
    const onTimeout = () => {
      // Live frames during the wait mean the robot is talking; it sent no
      // saved map. That is not a robot that did not answer, and saying so
      // tells the field which kind of frame a request gets back.
      const error =
        entry.liveFrames > 0
          ? Object.assign(
              new Error(
                `${this.describeDevice(duid)} sent ${entry.liveFrames} live map frame(s) (map type 0) but no saved map within 20s of the B01 map request.`
              ),
              { unansweredRequest: false, liveFramesArrived: true }
            )
          : Object.assign(
              new Error(
                `B01 map request timed out after 20s for ${this.describeDevice(duid)}.`
              ),
              {
                unansweredRequest: true,
                transportWasUp: this.rr_mqtt_connector.isConnected(),
              }
            );
      this.settleB01MapRequest(duid, entry, error);
    };
    // Refused by mqtt.js (the link dropped): fail now as a transport refusal,
    // which the give-up register does not count, rather than after 20 s as a
    // robot that did not answer.
    try {
      this.rr_mqtt_connector.sendMessage(duid, roborockMessage, () => {
        this.settleB01MapRequest(
          duid,
          entry,
          refusal(
            "cloud unavailable",
            `The Roborock cloud connection was lost before the B01 map request for ${this.describeDevice(duid)} could be sent, so it was not sent.`
          )
        );
      });
    } catch (error) {
      this.settleB01MapRequest(duid, entry, error);
    }
    if (this.pendingB01MapRequests.get(duid) === entry) {
      entry.timeout = this.setTimeout(onTimeout, 20000);
      entry.timeout.unref?.();
    }
    return promise;
  }

  /**
   * Say once per Q10 robot that its live room does not come from this loop.
   *
   * Once per robot for the same reason the status loop says it once: during a
   * clean this is reached every ten seconds, and a line repeated that often
   * stops being read.
   *
   * @param {string} duid
   * @returns {void}
   */
  noteB01Q10LiveRoomNotAttempted(duid) {
    if (!this._b01Q10LiveRoomNoticed) {
      this._b01Q10LiveRoomNoticed = new Set();
    }
    if (this._b01Q10LiveRoomNoticed.has(duid)) {
      return;
    }
    this._b01Q10LiveRoomNoticed.add(duid);
    this.log.info(
      `${this.describeDevice(duid)} speaks the B01 Q10 dialect, whose live-room position travels in a map format this plugin does not read yet, so no room is reported during a clean. This is tracked in issue #19.`
    );
  }

  /**
   * The live-room bookkeeping for one B01 robot, created on first use.
   * @param {string} duid
   */
  b01LiveRoomStateFor(duid) {
    if (!this._b01LiveRoomState) {
      this._b01LiveRoomState = new Map();
    }
    let liveState = this._b01LiveRoomState.get(duid);
    if (!liveState) {
      liveState = {
        lastAttemptAt: 0,
        inflight: null,
        consecutiveFailures: 0,
        current: null,
        lastLiveFrameAt: 0,
      };
      this._b01LiveRoomState.set(duid, liveState);
    }
    return liveState;
  }

  /**
   * The fallback that asks for a map while a Q7 cleans, when it has pushed no
   * live map recently.
   *
   * The live room comes from the live map frames the robot pushes
   * (onB01MapFrame -> applyB01LiveFrame), with no request at all. This asks
   * only when none has arrived for B01_LIVE_FRAME_FRESH_MS of a run: the
   * answer refreshes the rooms and outlines, and any live frame the robot
   * sends meanwhile places it. The saved map it answers with is never read as
   * a position. Throttled on attempts (min 10 s gap, backing off on failure),
   * single-flight per device, and disabled with enableLiveRoomTracking=false.
   *
   * @param {string} duid
   * @returns {Promise<{segmentId: number, roomName: string, at: number} | null>}
   */
  async refreshB01LiveRoom(duid) {
    if (this.config.enableLiveRoomTracking === false) {
      return null;
    }
    // A Q10's live position comes in its own map format, which this plugin
    // does not read yet, and an unknown family is not spoken to at all.
    if (this.b01Family(duid) === b01Q7Adapter.B01_FAMILY.Q10) {
      this.noteB01Q10LiveRoomNotAttempted(duid);
      return null;
    }
    if (this.b01Family(duid) === null) {
      return null;
    }

    const liveState = this.b01LiveRoomStateFor(duid);
    if (liveState.inflight) {
      return liveState.inflight;
    }
    if (Date.now() - liveState.lastLiveFrameAt < B01_LIVE_FRAME_FRESH_MS) {
      return liveState.current;
    }
    if (
      Date.now() - liveState.lastAttemptAt <
      // Not the local-server preset's shorter gap (#48): a Q7's fallback
      // request uploads its saved map, which carries no live position.
      liveRoomFetchGapMs(liveState.consecutiveFailures)
    ) {
      return liveState.current;
    }
    // A robot that has stopped answering the map request is not asked again
    // every ten seconds of every clean. Measured before this existed: 95
    // failures in a row on my own a70, 225 twelve days earlier, 40 on the
    // a75 in #9.
    if (
      this.unansweredMethods.shouldSkip(duid, "get_map_list") ||
      this.unansweredMethods.shouldSkip(
        duid,
        b01Q7Adapter.B01_MAP_UPLOAD_METHOD
      )
    ) {
      return liveState.current;
    }
    this.unansweredMethods.govern(duid, "get_map_list");
    this.unansweredMethods.govern(duid, b01Q7Adapter.B01_MAP_UPLOAD_METHOD);
    liveState.lastAttemptAt = Date.now();

    liveState.inflight = (async () => {
      try {
        // The map id is asked once, not on every attempt (see
        // b01CurrentMapId and noteB01CurrentMapId).
        const mapId = await this.b01CurrentMapId(duid);
        if (mapId === null) {
          return liveState.current;
        }

        // And count the second leg on its own. `sendB01MapRequest` has its
        // own 20-second timeout and its own method on the wire; recording it
        // as get_map_list would close a channel the robot answers, and point
        // the diagnostics at the wrong request.
        let savedMap;
        try {
          savedMap = await this.sendB01MapRequest(duid, mapId);
        } catch (error) {
          if (this.stopped) {
            return liveState.current;
          }
          if (error?.liveFramesArrived) {
            // The robot answered with live frames, which placed it already.
            this.noteMethodAnswered(duid, b01Q7Adapter.B01_MAP_UPLOAD_METHOD);
            this.noteLiveRoomFetchRecovered(duid, liveState);
            return liveState.current;
          }
          this.noteLiveRoomFetchFailed(
            duid,
            liveState,
            error,
            b01Q7Adapter.B01_MAP_UPLOAD_METHOD
          );
          return liveState.current;
        }
        this.noteMethodAnswered(duid, b01Q7Adapter.B01_MAP_UPLOAD_METHOD);
        this.noteLiveRoomFetchRecovered(duid, liveState);
        liveState.savedGeometry = savedMap;

        // The remaining line, said once per run: the saved map placed nobody,
        // and its map type is in the line so one clean shows which kind of
        // frame this robot answers a map request with.
        if (!liveState.current && !liveState.savedMapReported) {
          liveState.savedMapReported = true;
          const pose = savedMap.pose
            ? `, its pose ${formatMapCoordinate(savedMap.pose.x)},${formatMapCoordinate(savedMap.pose.y)}${savedMap.pose.update !== undefined ? ` (update flag ${savedMap.pose.update})` : ""}`
            : "";
          // At debug: it is usually over within seconds.
          this.log.debug(
            `Live room for ${this.describeDevice(duid)}: no live map (map type 0) has arrived from the robot in the last ${B01_LIVE_FRAME_FRESH_MS / 1000}s of this run, and the map it returns on request is a saved map (map type ${savedMap.mapType}${pose}) that carries no live position, so no room is reported until the robot pushes one.`
          );
        }
        return liveState.current;
      } catch (error) {
        this.noteLiveRoomFetchFailed(duid, liveState, error, "get_map_list");
        return liveState.current;
      } finally {
        liveState.inflight = null;
      }
    })();

    return liveState.inflight;
  }

  /**
   * Place a cleaning Q7 from a live map frame it pushed.
   *
   * A live frame normally carries its own outlines; one that does not is
   * matched against the outlines of the last saved map, which share its cell
   * space. On a room CHANGE the cached last v1 status is re-broadcast so the
   * Matter accessory rebuilds its Service Area cluster promptly (unchanged
   * clusters are suppressed by confirmed-publish diffing).
   *
   * @param {string} duid
   * @param {ReturnType<typeof b01Q7Adapter.parseScMapLiveState>} parsed
   */
  applyB01LiveFrame(duid, parsed) {
    if (this.config.enableLiveRoomTracking === false) {
      return;
    }
    const liveState = this.b01LiveRoomStateFor(duid);
    liveState.lastLiveFrameAt = Date.now();
    // A frame that arrives after the run ended (docking, charging) does not
    // move the robot back into a room the status loop has just cleared.
    const v1State = this._b01StatusState?.get(duid)?.lastKnownV1State;
    if (!B01_LIVE_ROOM_FETCH_V1_STATES.has(v1State)) {
      return;
    }

    const geometry =
      parsed.roomChains.length === 0 && liveState.savedGeometry
        ? { ...liveState.savedGeometry, pose: parsed.pose }
        : parsed;
    const resolution2 = b01Q7Adapter.describeLiveRoomResolution(geometry);
    const roomId = resolution2.roomId;

    if (roomId === null) {
      // A placeholder pose is not the robot failing to be in a room, so it
      // does not join the count that says how long the robot has gone
      // unplaced. It is said once per run at a level the user sees, then held
      // at debug.
      if (resolution2.reason === "pose-placeholder") {
        const placeholderMessage = `Live room for ${this.describeDevice(duid)}: ${B01_LIVE_ROOM_MISS_REASONS[resolution2.reason]} (map type ${parsed.mapType}, ${resolution2.outlineCount} room outline(s) in the map${resolution2.cell ? `, position cell ${Math.round(resolution2.cell.x)},${Math.round(resolution2.cell.y)}` : ""}${parsed.pose?.update !== undefined ? `, pose update flag ${parsed.pose.update}` : ""}${describeOutlineBounds(resolution2)}).`;
        if (!liveState.placeholderReported) {
          liveState.placeholderReported = true;
          this.log.info(placeholderMessage);
        } else {
          this.log.debug(placeholderMessage);
        }
        return;
      }

      liveState.unresolvedPoseCount = (liveState.unresolvedPoseCount || 0) + 1;
      const message = `Live room for ${this.describeDevice(duid)}: ${B01_LIVE_ROOM_MISS_REASONS[resolution2.reason]} (attempt ${liveState.unresolvedPoseCount} this run, ${resolution2.outlineCount} room outline(s) in the map${resolution2.cell ? `, position cell ${Math.round(resolution2.cell.x)},${Math.round(resolution2.cell.y)}` : ""}${describeOutlineBounds(resolution2)}).`;
      if (liveState.unresolvedPoseCount % 5 === 0) {
        this.log.info(message);
      } else {
        this.log.debug(message);
      }
      return;
    }
    const missedBeforeThis = liveState.unresolvedPoseCount || 0;
    liveState.unresolvedPoseCount = 0;

    const roomName =
      (parsed.rooms.length ? parsed.rooms : this.getB01RoomCache(duid)).find(
        (room) => room.roomId === roomId
      )?.roomName || `Room ${roomId}`;
    const previous = liveState.current;
    liveState.current = { segmentId: roomId, roomName, at: Date.now() };

    if (previous && previous.segmentId === roomId && missedBeforeThis > 0) {
      // Re-entering the room it was already in resets the miss counter
      // without printing anything, which made the "attempt N" numbers look
      // as if they reset at random. Say it happened — at debug: with live
      // frames a Q7 does this every minute or so, and nothing changed.
      this.log.debug(
        `Live room for ${this.describeDevice(duid)}: back in ${roomName} (${roomId}) after ${missedBeforeThis} unresolved position(s).`
      );
    }

    if (!previous || previous.segmentId !== roomId) {
      this.log.info(
        `Live room for ${this.describeDevice(duid)}: ${roomName} (${roomId})${previous ? ` — was ${previous.roomName} (${previous.segmentId})` : ""}${missedBeforeThis > 0 ? ` (after ${missedBeforeThis} unresolved position(s))` : ""}${resolution2.cell ? ` [position cell ${Math.round(resolution2.cell.x)},${Math.round(resolution2.cell.y)}]` : ""}.`
      );
      const lastV1Status = this._b01StatusState?.get(duid)?.lastV1Status;
      if (this.deviceNotify && lastV1Status) {
        this.deviceNotify("CloudMessage", {
          duid,
          payload: [lastV1Status],
        });
      }
    }
  }

  /**
   * The robot's most recently derived live room, or null when unknown /
   * cleared / tracking disabled. segmentId matches the segmentId exposed by
   * getRoomMappingsForDevice for B01 robots (the SCMap roomId).
   * @param {string} duid
   * @returns {{segmentId: number, roomName: string, at: number} | null}
   */
  getB01LiveRoomForDevice(duid) {
    return this._b01LiveRoomState?.get(duid)?.current || null;
  }

  /**
   * One live-room fetch drew no answer.
   *
   * Both live-room paths (classic `get_map_v1`, B01 `get_map_list`) share
   * this so the give-up rule, and the sentence the user reads, exist once.
   * The breaker owns the decision; this owns the wording and the fact that
   * only live-room tracking is affected.
   *
   * @param {string} duid
   * @param {{consecutiveFailures: number}} liveState
   * @param {unknown} error
   * @param {string} method the request that was not answered
   * @returns {void}
   */
  noteLiveRoomFetchFailed(duid, liveState, error, method) {
    liveState.consecutiveFailures += 1;
    const message = error?.message || String(error);

    if (this.noteMethodUnanswered(duid, method, error)) {
      this.log.info(
        `Live-room tracking is paused for ${this.describeDevice(duid)}: the robot did not answer the map request ${liveState.consecutiveFailures} times in a row. Everything else keeps working — starting a room clean from Apple Home, the room list and the progress a run reports are all unaffected — only "which room is it in right now" stops updating. Nothing to do: the plugin tries again by itself, and one answer puts it straight back.`
      );
      return;
    }

    if (liveState.consecutiveFailures % 5 === 0) {
      this.log.warn(
        `Live-room map fetch has failed ${liveState.consecutiveFailures} times in a row for ${this.describeDevice(duid)}. Last error: ${message}`
      );
      return;
    }

    this.log.debug(
      `Live-room map fetch attempt failed for ${duid}: ${message}`
    );
  }

  /**
   * Close the loop on a failure streak. "Live-room map fetch has failed N
   * times in a row" had no counterpart, so a channel that came back left the
   * last word in the log saying it was broken. Said exactly when the backoff
   * had begun slowing the fetch down, so the message and the behaviour it
   * reports on cannot drift apart.
   * @param {string} duid
   * @param {{consecutiveFailures?: number} | null | undefined} liveState
   */
  noteLiveRoomFetchRecovered(duid, liveState) {
    const failures = liveState?.consecutiveFailures || 0;
    if (failures > LIVE_ROOM_FAILURE_BACKOFF_AFTER) {
      this.log.info(
        `Live-room map fetch for ${this.describeDevice(duid)} recovered after ${failures} failed attempt(s).`
      );
    }
    if (liveState) {
      liveState.consecutiveFailures = 0;
    }
  }

  /** @param {string} duid */
  clearB01LiveRoom(duid) {
    const liveState = this._b01LiveRoomState?.get(duid);
    if (liveState?.current) {
      this.log.debug(
        `Cleared live room for ${this.describeDevice(duid)} (${liveState.current.roomName}).`
      );
      liveState.current = null;
    }
    resetLiveRoomRunCounters(liveState);
  }

  /**
   * Protocol-agnostic live-room entry points. B01/Q7 robots use the SCMap
   * channel (triggered internally by the B01 status loop as well); classic
   * v1 robots fetch the RRMap via the secure get_map_v1 request. Both share
   * the same cache contract: {segmentId, roomName, at} where segmentId
   * matches getRoomMappingsForDevice.
   * @param {string} duid
   * @param {{v1State?: number}} [context] latest known v1 state, used to
   *   avoid pointless map fetches and to re-broadcast on room changes.
   */
  async refreshLiveRoomForDevice(duid, context = {}) {
    if (this.config.enableLiveRoomTracking === false) {
      return null;
    }
    if (this.isB01Device(duid)) {
      return this.refreshB01LiveRoom(duid);
    }
    return this.refreshClassicLiveRoom(duid, context);
  }

  /**
   * @param {string} duid
   * @returns {{segmentId: number, roomName: string, at: number} | null}
   */
  getLiveRoomForDevice(duid) {
    if (this.isB01Device(duid)) {
      return this.getB01LiveRoomForDevice(duid);
    }
    return this._classicLiveRoomState?.get(duid)?.current || null;
  }

  /** @param {string} duid */
  clearLiveRoomForDevice(duid) {
    this.clearB01LiveRoom(duid);
    const liveState = this._classicLiveRoomState?.get(duid);
    if (liveState?.current) {
      this.log.debug(
        `Cleared live room for ${this.describeDevice(duid)} (${liveState.current.roomName}).`
      );
      liveState.current = null;
    }
    resetLiveRoomRunCounters(liveState);
  }

  /**
   * Classic v1 live room: fetch the RRMap via the secure get_map_v1 request
   * (protocol 301 response: AES/gzip handled by the transport layer),
   * parse it, and resolve the robot's position against the segment pixel
   * grid. Same attempt throttle, single-flight guard and change
   * re-broadcast semantics as the B01 path.
   * @param {string} duid
   * @param {{v1State?: number}} [context]
   */
  async refreshClassicLiveRoom(duid, context = {}) {
    if (this.config.enableLiveRoomTracking === false) {
      return null;
    }
    // Only fetch while the robot is actively moving through rooms; a paused
    // or docked robot cannot change rooms, and map payloads are heavy.
    if (
      Number.isInteger(context.v1State) &&
      !B01_LIVE_ROOM_FETCH_V1_STATES.has(context.v1State)
    ) {
      return this._classicLiveRoomState?.get(duid)?.current || null;
    }

    if (!this._classicLiveRoomState) {
      this._classicLiveRoomState = new Map();
    }
    let liveState = this._classicLiveRoomState.get(duid);
    if (!liveState) {
      liveState = {
        lastAttemptAt: 0,
        inflight: null,
        consecutiveFailures: 0,
        current: null,
        lastV1State: null,
      };
      this._classicLiveRoomState.set(duid, liveState);
    }
    if (Number.isInteger(context.v1State)) {
      liveState.lastV1State = context.v1State;
    }

    if (liveState.inflight) {
      return liveState.inflight;
    }
    // Keep the existing 10s retry floor after a failure. Only a healthy map
    // channel gets the shorter local-server gap.
    const mapGapMs =
      liveState.consecutiveFailures > 0
        ? B01_LIVE_ROOM_MIN_FETCH_GAP_MS
        : this.getRequestPolicy().liveMapGapMs;
    if (Date.now() - liveState.lastAttemptAt < mapGapMs) {
      return liveState.current;
    }
    // A robot that has stopped answering the map request is not asked again
    // every ten seconds of every clean. Measured before this existed: 95
    // failures in a row on my own a70, 225 twelve days earlier, 40 on the
    // a75 in #9.
    if (this.unansweredMethods.shouldSkip(duid, "get_map_v1")) {
      return liveState.current;
    }
    this.unansweredMethods.govern(duid, "get_map_v1");
    liveState.lastAttemptAt = Date.now();

    liveState.inflight = (async () => {
      try {
        const mapBuffer = await this.messageQueueHandler.sendRequest(
          duid,
          "get_map_v1",
          [],
          true
        );
        if (!Buffer.isBuffer(mapBuffer)) {
          this.log.debug(
            `Live-room map fetch for ${duid} returned a non-map response (${JSON.stringify(mapBuffer)?.slice(0, 80)}); keeping the previous room.`
          );
          return liveState.current;
        }

        // Fast path: reads the single pixel under the robot directly from
        // the raw buffer — no pixel arrays are materialized (parsedata costs
        // ~23 ms + ~6.7 MB of allocations on a real-size map; this is
        // microseconds).
        const segmentId =
          RRMapParser.resolveLiveSegmentFromMapBuffer(mapBuffer);
        this.noteMethodAnswered(duid, "get_map_v1");
        this.noteLiveRoomFetchRecovered(duid, liveState);

        if (segmentId === null) {
          this.log.debug(
            `Live room for ${duid}: robot position has no segment assignment (or position/segments missing from the map).`
          );
          return liveState.current;
        }

        // Segment ids are numbered per map: on a two-floor home, 16 is one
        // room upstairs and another downstairs. The map the robot is on
        // decides which one it is in.
        const currentMapId = this.getCurrentMapIdForDevice(duid);
        const rooms = this.getRoomMappingsForDevice(duid).filter(
          (candidate) => Number(candidate.segmentId) === segmentId
        );
        // A room stored without a map id can be on any map, so it counts when
        // the current map has no room of its own with that number.
        const room =
          currentMapId === null
            ? rooms[0]
            : rooms.find(
                (candidate) =>
                  candidate.mapId !== null &&
                  candidate.mapId !== undefined &&
                  Number(candidate.mapId) === Number(currentMapId)
              ) ??
              rooms.find((candidate) => (candidate.mapId ?? null) === null);
        const roomName = room?.name || `Room ${segmentId}`;
        const previous = liveState.current;
        liveState.current = { segmentId, roomName, at: Date.now() };

        if (!previous || previous.segmentId !== segmentId) {
          this.log.info(
            `Live room for ${this.describeDevice(duid)}: ${roomName} (${segmentId})${previous ? ` — was ${previous.roomName} (${previous.segmentId})` : ""}.`
          );
          if (this.deviceNotify && Number.isInteger(liveState.lastV1State)) {
            this.deviceNotify("CloudMessage", {
              duid,
              payload: [{ state: liveState.lastV1State }],
            });
          }
        }

        return liveState.current;
      } catch (error) {
        this.noteLiveRoomFetchFailed(duid, liveState, error, "get_map_v1");
        return liveState.current;
      } finally {
        liveState.inflight = null;
      }
    })();

    return liveState.inflight;
  }

  getProductData(productId) {
    const products = this.getKnownProducts();
    return products.find((product) => product.id == productId);
  }

  getVacuumDeviceData(duid) {
    const devices = this.getAllHomeDevices();
    return devices.find((device) => device.duid == duid);
  }

  getVacuumSchemaId(duid, code) {
    const productId = this.getVacuumDeviceInfo(duid, "productId");
    const product = this.getProductData(productId);

    if (product) {
      const schema = product.schema;
      const schemaId = schema.find((schema) => schema.code == code);

      if (schemaId) {
        return schemaId.id;
      }
    }

    return null;
  }

  getVacuumDeviceInfo(duid, property) {
    const device = this.getVacuumDeviceData(duid);

    if (device) {
      return device[property];
    } else {
      return "";
    }
  }

  /**
   * True when this robot speaks the B01/Q7 dialect rather than classic v1.
   *
   * Four places wrote this comparison out by hand before it had a name, and
   * `vacuum.js` was about to need a fifth. It decides which wire protocol a
   * robot speaks, so it gets one spelling.
   *
   * @param {string} duid
   * @returns {boolean}
   */
  isB01Device(duid) {
    return (
      this.getVacuumDeviceInfo(duid, "pv") === b01Q7Adapter.B01_PROTOCOL_VERSION
    );
  }

  /**
   * A B01 robot that speaks the Q10 dialect (`ss*`), which numbers its states
   * differently from the Q7 one. See b01Q10Adapter.translateQ10StatusToV1State.
   *
   * @param {string} duid
   * @returns {boolean}
   */
  isB01Q10Device(duid) {
    return (
      this.isB01Device(duid) &&
      this.b01Family(duid) === b01Q7Adapter.B01_FAMILY.Q10
    );
  }

  /**
   * The Matter fault a B01 robot's `error_code` stands for, classified in its
   * own family's numbering, or null when the code is not one the tables name.
   * The Matter side publishes the answer through its ordinary fault path; a
   * classic robot's codes never come here (see isB01Device).
   *
   * @param {string} duid
   * @param {number} errorCode
   * @returns {{id: number, roborock: string, spec?: string} | null}
   */
  describeB01Fault(duid, errorCode) {
    switch (this.b01Family(duid)) {
      case b01Q7Adapter.B01_FAMILY.Q10:
        return b01Q10Adapter.describeQ10Fault(errorCode);
      case b01Q7Adapter.B01_FAMILY.Q7:
        return b01Q7Adapter.describeQ7Fault(errorCode);
      default:
        return null;
    }
  }

  /**
   * Which B01 dialect family this robot's model belongs to (see
   * b01Q7Adapter.b01FamilyForModel). One spelling for every caller, so the
   * status, room and live-room loops cannot disagree about a robot.
   *
   * @param {string} duid
   * @returns {string | null} null when the model names neither family
   */
  b01Family(duid) {
    return b01Q7Adapter.b01FamilyForModel(
      this.getProductAttribute(duid, "model")
    );
  }

  /**
   * A datapoint frame a B01 robot pushed on its own (no msgId), read in the
   * robot's dialect before anything reaches the Matter side.
   *
   * A Q10 reports its state this way; its datapoints are translated to the
   * v1-shaped fields the accessory reads, kept as the robot's last known live
   * status, and delivered. A Q7's pushed datapoint numbering is not
   * documented anywhere, so a Q7 push is never read directly: it is named once
   * and answered with a status read, which the Q7 does answer in a known
   * shape.
   *
   * @param {string} duid
   * @param {Record<string, unknown>} dps
   * @returns {void}
   */
  onB01DatapointPush(duid, dps) {
    const family = this.b01Family(duid);
    if (family === b01Q7Adapter.B01_FAMILY.Q10) {
      const v1Status = b01Q10Adapter.mapDpsToV1(dps);
      if (Object.keys(v1Status).length === 0) {
        return;
      }
      const couldEmpty = this.supportsDustCollection(duid);
      this.rememberB01LiveStatus(duid, v1Status);
      if (this.deviceNotify) {
        this.deviceNotify("CloudMessage", { duid, payload: [v1Status] });
        // The Empty Bin switch is decided at start, before the first push
        // says whether the dock can empty: decide it again once it has.
        if (!couldEmpty && this.supportsDustCollection(duid)) {
          this.deviceNotify("DeviceCapabilities", { duid });
        }
      }
      return;
    }
    if (family === b01Q7Adapter.B01_FAMILY.Q7) {
      if (!this._b01Q7PushNoticed) {
        this._b01Q7PushNoticed = new Set();
      }
      if (!this._b01Q7PushNoticed.has(duid)) {
        this._b01Q7PushNoticed.add(duid);
        this.log.debug(
          `${this.describeDevice(duid)} pushed datapoints ${JSON.stringify(dps)}. The Q7 numbering of pushed datapoints is not documented, so they are not read directly; a status read is taken instead. This is said once per robot.`
        );
      }
      void this.getStatus(duid, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Merge a B01 robot's freshly reported v1-shaped fields into its last known
   * live status (getLastKnownLiveStatus), whichever way they arrived.
   *
   * @param {string} duid
   * @param {Record<string, unknown>} v1Status
   */
  rememberB01LiveStatus(duid, v1Status) {
    if (!this._b01StatusState) {
      this._b01StatusState = new Map();
    }
    let refreshState = this._b01StatusState.get(duid);
    if (!refreshState) {
      refreshState = {
        lastAttemptAt: 0,
        inflight: null,
        consecutiveFailures: 0,
        failureWarned: false,
      };
      this._b01StatusState.set(duid, refreshState);
    }
    if (typeof v1Status.state === "number") {
      refreshState.lastKnownV1State = v1Status.state;
    }
    refreshState.lastV1Status = {
      ...refreshState.lastV1Status,
      ...v1Status,
    };
  }

  /**
   * A device's name for log messages, falling back to the duid.
   *
   * The live-room success line already used the friendly name while the
   * failure line printed a raw 22-character duid — so the one message written
   * specifically to identify a misbehaving robot was the one you could not
   * read. In a three-robot house that is the difference between a usable log
   * and a wall of identifiers.
   *
   * @param {string} duid
   * @returns {string}
   */
  describeDevice(duid) {
    const name = this.getVacuumDeviceInfo(duid, "name");

    return typeof name === "string" && name.length > 0 ? name : String(duid);
  }

  getVacuumDeviceStatus(duid, property) {
    const propertyID = this.getVacuumSchemaId(duid, property);

    // The device can disappear from HomeData between the schema lookup above
    // and this read (account changes, first start before HomeData persists).
    // Status reads are used by hot Matter/HomeKit paths, so they must never
    // throw; report "no value" instead.
    const device = this.getVacuumDeviceData(duid);
    if (!device) {
      return "";
    }

    // Q7/B01 robots report their native work-status codes in the cloud
    // deviceStatus snapshot (charging = 4, cleaning = 5/6/7, ...). Reading
    // them as v1 codes makes a charging robot look like "remote control
    // active", so translate the state attribute before anyone interprets it.
    //
    // A Q10 is B01 too, but numbers its states the v1 way plus a few of its
    // own; the Q7 table turned a charging Q10 into Stopped (#33). Each family
    // reads its own table.
    // A Q10 reports its state by pushing it, and the push path keeps what it
    // pushed already translated (onB01DatapointPush). That is fresher than
    // the home-data snapshot, and it is the only source of fields the
    // snapshot does not carry, such as the clean task behind `in_cleaning`.
    if (
      device.pv === b01Q7Adapter.B01_PROTOCOL_VERSION &&
      this.b01Family(duid) === b01Q7Adapter.B01_FAMILY.Q10
    ) {
      const pushed = this.getLastKnownLiveStatus(duid)?.[property];
      if (pushed !== undefined) {
        return pushed;
      }
    }

    if (
      property === "state" &&
      device.pv === b01Q7Adapter.B01_PROTOCOL_VERSION &&
      device.deviceStatus
    ) {
      const rawStatus =
        device.deviceStatus[propertyID] ?? device.deviceStatus[property];
      const family = this.b01Family(duid);
      const translated =
        family === b01Q7Adapter.B01_FAMILY.Q10
          ? b01Q10Adapter.translateQ10StatusToV1State(rawStatus)
          : family === b01Q7Adapter.B01_FAMILY.Q7
            ? b01Q7Adapter.translateQ7WorkStatusToV1State(rawStatus)
            : null;
      // An untranslatable value is unknown. Falling through to the raw number
      // handed the Matter side a B01 code to read as a v1 state ("state 26"
      // on a Q7, pi-roborock.log 21 Oct 2026).
      return translated !== null ? translated : "";
    }

    if (device.deviceStatus) {
      if (device.deviceStatus[propertyID] != undefined) {
        return device.deviceStatus[propertyID];
      }

      // get_status can contain useful named fields that are absent from a
      // product's cloud schema. The S7's auto-empty dock is one measured case:
      // it reports dock_type=1, but its schema has no dock_type entry. Let a
      // missing schema ID fall through to this existing named-key lookup.
      if (device.deviceStatus[property] != undefined) {
        return device.deviceStatus[property];
      }
    }

    return "";
  }

  getVacuumList() {
    return this.getAllHomeDevices();
  }

  setDeviceNotify(callback) {
    this.deviceNotify = callback;
  }

  /**
   * Register the one listener told that a start has succeeded: the first
   * start, a retried one, and a restart after a re-login or an account
   * change. The platform publishes the robots from it; its discovery is
   * idempotent, so being told again only updates what is already there.
   *
   * @param {() => unknown} listener
   */
  setReadyListener(listener) {
    this.readyListener = listener;
  }

  notifyReady() {
    if (typeof this.readyListener !== "function") {
      return;
    }
    try {
      void Promise.resolve(this.readyListener()).catch((error) => {
        this.log.error(
          `Publishing the robots failed: ${error?.message || error}`
        );
      });
    } catch (error) {
      this.log.error(
        `Publishing the robots failed: ${/** @type {any} */ (error)?.message || error}`
      );
    }
  }
}

module.exports = {
  Roborock,
  CLOUD_ONLY_TRANSPORT_MARKERS,
  UNEXPLAINED_REMOTE_REASON,
  LOCAL_MUTE_REMOTE_REASON,
  LOCAL_MUTE_TIMEOUT_LIMIT,
};

////////////////////////////////////////////////////////////////////////////////////////////////////
