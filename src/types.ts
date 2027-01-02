import { PlatformConfig } from "homebridge";

/**
 * The actions the optional HAP switches can perform.
 *
 * Apple Home does not offer the Matter vacuum's own commands as automation
 * actions — measured by pponce in issue #3 for docking. A plain HomeKit switch
 * is an automation action everywhere, so one switch per action is the way an
 * automation reaches these commands at all.
 *
 * Declared here, not next to the switch, so the accessory and the vacuum can
 * both name the same keys without importing each other.
 */
export const HOMEKIT_ACTION_KEYS = [
  "clean",
  "dock",
  "empty",
  "pause",
  "locate",
] as const;

export type HomeKitActionKey = (typeof HOMEKIT_ACTION_KEYS)[number];

export function isHomeKitActionKey(value: unknown): value is HomeKitActionKey {
  return (
    typeof value === "string" &&
    (HOMEKIT_ACTION_KEYS as readonly string[]).includes(value)
  );
}

/**
 * The robot states the optional read-only HAP sensors mirror.
 *
 * The switches above are inputs an automation *presses*. Apple Home will not
 * accept a Matter vacuum as an automation *trigger* at all — measured by
 * pponce in issue #3 and confirmed by him a second time — so nothing the robot
 * does can start an automation. A contact sensor is a trigger source in every
 * Home client, so mirroring the state onto one is the only way this works.
 *
 * The order is the order pponce ranked them in when asked which state he would
 * actually trigger on: docked first ("I'd use the docked feature on its own for
 * sure"), cleaning second. He also named the pair he wants them for — not
 * docked AND not cleaning means the robot is probably stuck somewhere — which
 * is why both ship together and why no third "stuck" sensor is guessed at: that
 * one is a timeout over these two, and it belongs in his automation where he
 * can pick the timeout, not in a plugin that would pick it for him.
 */
export const HOMEKIT_STATE_SENSOR_KEYS = [
  "docked",
  "cleaning",
  "waterTankEmpty",
  "dirtyWaterTankFull",
  "cleaningFluidEmpty",
  "chargingProblem",
] as const;

export type HomeKitStateSensorKey = (typeof HOMEKIT_STATE_SENSOR_KEYS)[number];

export function isHomeKitStateSensorKey(
  value: unknown
): value is HomeKitStateSensorKey {
  return (
    typeof value === "string" &&
    (HOMEKIT_STATE_SENSOR_KEYS as readonly string[]).includes(value)
  );
}

/**
 * The Q7 cleaning preferences the optional HAP setting switches hold: the
 * Roborock app's "Passes" (once / twice) and "Route" (standard / deep).
 */
export const Q7_CLEAN_PREFERENCE_KEYS = ["cleanRepeat", "cleanPath"] as const;

export type Q7CleanPreferenceKey = (typeof Q7_CLEAN_PREFERENCE_KEYS)[number];

/**
 * The clean modes a user may leave out of the list Apple Home is offered
 * (`matterHiddenCleanModes`).
 *
 * Asked for in #50: Siri picks a clean mode by itself — the plugin's log shows
 * the mode request arriving just before the start — and on one German Q Revo it
 * picked Vacuum + Mop whatever was said. A mode that is not offered cannot be
 * picked. Vacuum is not on the list: it is the mode everything falls back to,
 * and Matter needs at least one.
 */
export const MATTER_HIDEABLE_CLEAN_MODE_KEYS = ["mop", "vacuumAndMop"] as const;

export type MatterHideableCleanModeKey =
  (typeof MATTER_HIDEABLE_CLEAN_MODE_KEYS)[number];

export function isMatterHideableCleanModeKey(
  value: unknown
): value is MatterHideableCleanModeKey {
  return (
    typeof value === "string" &&
    (MATTER_HIDEABLE_CLEAN_MODE_KEYS as readonly string[]).includes(value)
  );
}

/**
 * One robot's own settings (`devices`), found by its serial number or DUID.
 * A setting left out of an entry follows the one for every robot.
 */
export interface RoborockDeviceSettings {
  id?: string;
  /** Replaces `matterHiddenCleanModes` for this robot; `[]` hides nothing. */
  matterHiddenCleanModes?: string[];
}

export interface RoborockPlatformConfig extends PlatformConfig {
  email: string;
  password?: string;
  debugMode: boolean;
  logLevel?: "info" | "warn" | "error";
  baseURL?: string;
  serverURL?: string;
  enableLocalServerFastRefresh?: boolean;
  encryptedToken?: string;
  skipDevices?: string;
  transientWarningThrottleHours?: number;
  enableMatterServiceArea?: boolean;
  enableLiveRoomTracking?: boolean;
  enableMatterPowerSource?: boolean;
  enableMatterCleanMode?: boolean;
  enableFanPowerCleanModes?: boolean;
  enableSmartPlanCleanMode?: boolean;
  matterHiddenCleanModes?: string[];
  devices?: RoborockDeviceSettings[];
  enableMatterExtendedOperationalStates?: boolean;
  enableMatterChargingDockedStates?: boolean;
  enableMatterFaultReporting?: boolean;
  enableMatterTankFaultReporting?: boolean;
  enableMatterDockPhases?: boolean;
  matterChargedBatteryThreshold?: number;
  cloudOnlyMode?: boolean;
  enableMqttSessionRecovery?: boolean;
  enableMqttPreventiveRefresh?: boolean;
  mqttPreventiveRefreshMinutes?: number;
  preferCloudForMatterCommands?: boolean;
  enableHomeKitActionSwitches?: boolean;
  homeKitActionSwitches?: string[];
  enableHomeKitStateSensors?: boolean;
  homeKitStateSensors?: string[];
  enableQ7CleanPreferenceSwitches?: boolean;
  enableHomeKitScheduleSwitches?: boolean;
  enableHomeKitRoutineSwitches?: boolean;
}
