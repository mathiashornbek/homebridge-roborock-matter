import { CharacteristicValue, PlatformAccessory, Service } from "homebridge";

import { hapName } from "./hap_name";
import { configuredNameCharacteristic } from "./hap_schedule_accessory";
import RoborockPlatform from "./platform";
import { clearTimer, scheduleTimer, unrefTimer } from "./timers";
import { Q7CleanPreferenceKey } from "./types";

/**
 * How long a tap waits for a refusal before HomeKit is told it was accepted.
 * The refusals worth waiting for are made in this process, without a round
 * trip: the robot is known to be offline, or startup has not finished.
 */
const SETTING_REFUSAL_WINDOW_MS = 500;

/** Appended to the robot's name for the one accessory: "Mr. Belvedere Cleaning Settings". */
export const SETTINGS_ACCESSORY_SUFFIX = "Cleaning Settings";

/** Each switch's service subtype, so the services can be found again from the cache. */
const SERVICE_PREFIX = "roborock-setting-";

export type SettingSwitchDefinition = {
  key: Q7CleanPreferenceKey;
  /** The switch's own name inside the accessory: "Two Passes". */
  name: string;
  /**
   * The name given to HAP's own `Name` characteristic and the service, when
   * `name` breaks HomeKit's naming rule (it must start and end with a letter
   * or number; HAP-NodeJS warns on every startup otherwise). Home shows
   * `ConfiguredName`, which carries `name` unchanged and which HAP-NodeJS
   * does not check.
   */
  hapName?: string;
  /** What On means, for the line written when the accessory appears. */
  summary: string;
};

/**
 * The Q7 cleaning preferences, one switch each, all on ONE accessory.
 *
 * These are the "Passes" and "Route" choices in the Roborock app. Both are
 * two-way, so each one is a switch: On is the non-default choice. Both are
 * ROBOT-WIDE DEFAULTS, the same as in the app. Turning one on changes every
 * later clean, whether it is started from Apple Home, the Roborock app, a
 * schedule or the robot's own button, until it is turned off again.
 *
 * One accessory with several switch services is what Apple Home shows as a
 * single tile that opens to its switches; "Show as Separate Tiles" splits it
 * again for anyone who prefers that. The vacuum itself is a Matter accessory,
 * and Home never merges a HAP accessory into a Matter one, so the closest
 * these can sit to the vacuum's card is one tile in the same room.
 */
export const SETTING_SWITCH_DEFINITIONS: readonly SettingSwitchDefinition[] = [
  {
    key: "cleanRepeat",
    name: "Two Passes",
    summary: "Two Passes cleans every area twice while on, and once while off",
  },
  {
    key: "cleanPath",
    // The Roborock app's own name for it. What it does: the robot lays its
    // lines closer together, so each pass overlaps the last.
    name: "Deep+",
    // "Deep+" ends in "+", which breaks HomeKit's naming rule for `Name`.
    hapName: "Deep Plus",
    summary:
      "Deep+ makes tighter, overlapping passes while on (the Roborock app's Deep+), and the standard path while off",
  },
];

/** What HAP's `Name` characteristic carries for this switch. */
export function hapNameFor(definition: SettingSwitchDefinition): string {
  return definition.hapName ?? definition.name;
}

export function getSettingSwitchDefinition(
  key: string
): SettingSwitchDefinition | undefined {
  return SETTING_SWITCH_DEFINITIONS.find(
    (definition) => definition.key === key
  );
}

/** The context the settings accessory carries in the Homebridge cache. */
export type SettingSwitchContext = {
  duid: string;
  kind: typeof SETTING_SWITCH_KIND;
  lastValues?: Partial<Record<Q7CleanPreferenceKey, boolean>>;
};

/**
 * The marker that keeps these accessories out of the Matter-only cleanup.
 * Same reasoning, and the same trap, as ACTION_SWITCH_KIND and
 * STATE_SENSOR_KIND.
 */
export const SETTING_SWITCH_KIND = "settingSwitch" as const;

export function isSettingSwitchAccessory(accessory: {
  context?: unknown;
}): boolean {
  const context = accessory?.context as { kind?: unknown; duid?: unknown };
  return Boolean(
    context &&
      typeof context === "object" &&
      context.kind === SETTING_SWITCH_KIND &&
      typeof context.duid === "string"
  );
}

/** The UUID seed for one robot's settings accessory. */
export function settingsAccessoryUuidSeed(duid: string): string {
  return `hap:roborock:settings:${duid}`;
}

type PendingWrite = {
  enabled: boolean;
  /** Resolves once the write is over. Never rejects. */
  succeeded: Promise<boolean>;
};

export default class RoborockSettingSwitchAccessory {
  /**
   * The robot's last reported value per setting; a missing key means it has
   * not reported one. Seeded from the Homebridge cache so a restart does not
   * show a switch off for the first poll and then flip it.
   */
  private readonly values = new Map<Q7CleanPreferenceKey, boolean>();
  /** The newest write per setting that the robot has not answered yet. */
  private readonly pending = new Map<Q7CleanPreferenceKey, PendingWrite>();
  private readonly timers = new Set<ReturnType<typeof scheduleTimer>>();
  private disposed = false;

  constructor(
    private readonly platform: RoborockPlatform,
    public readonly accessory: PlatformAccessory,
    private readonly duid: string
  ) {
    const cached = (this.accessory.context as Partial<SettingSwitchContext>)
      ?.lastValues;
    for (const definition of SETTING_SWITCH_DEFINITIONS) {
      const value = cached?.[definition.key];
      if (typeof value === "boolean") {
        this.values.set(definition.key, value);
      }
    }

    this.configureAccessory();
  }

  get settings(): Q7CleanPreferenceKey[] {
    return SETTING_SWITCH_DEFINITIONS.map((definition) => definition.key);
  }

  configureAccessory(): void {
    const { Service: HapService, Characteristic } = this.platform;
    const name = this.accessory.displayName;

    const information =
      this.accessory.getService(HapService.AccessoryInformation) ||
      this.accessory.addService(HapService.AccessoryInformation);
    information
      .setCharacteristic(Characteristic.Name, name)
      .setCharacteristic(Characteristic.Manufacturer, "Roborock")
      .setCharacteristic(
        Characteristic.Model,
        `${this.platform.getVacuumModel(this.duid)} ${SETTINGS_ACCESSORY_SUFFIX}`
      )
      // The robot's own serial number belongs to the Matter accessory.
      .setCharacteristic(
        Characteristic.SerialNumber,
        `${this.platform.getVacuumSerialNumber(this.duid)}-settings`
      );

    for (const definition of SETTING_SWITCH_DEFINITIONS) {
      const service = this.ensureService(definition);
      const on = service.getCharacteristic(Characteristic.On);
      on.removeAllListeners("get");
      on.removeAllListeners("set");
      on.onGet(() => this.displayValue(definition.key)).onSet((value) =>
        this.handleSet(definition, value)
      );
      service.updateCharacteristic(
        Characteristic.On,
        this.displayValue(definition.key)
      );
    }
  }

  /** Follow a rename in the Roborock app through to Apple Home. */
  updateIdentity(vacuumName: string): void {
    const name = hapName(
      vacuumName,
      "Roborock Vacuum",
      SETTINGS_ACCESSORY_SUFFIX
    );
    if (this.accessory.displayName === name) {
      return;
    }

    this.accessory.displayName = name;
    this.accessory
      .getService(this.platform.Service.AccessoryInformation)
      ?.updateCharacteristic(this.platform.Characteristic.Name, name);
    this.platform.api.updatePlatformAccessories([this.accessory]);
  }

  /**
   * Adopt the robot's own value for one setting. Null means the robot has
   * not reported one, and changes nothing. A change made in the Roborock app
   * arrives here on the next status poll. While a tap is on its way to the
   * robot the switch keeps showing the tap: that poll may be older than it.
   */
  refresh(setting: Q7CleanPreferenceKey, next: boolean | null): void {
    if (next === null || next === this.values.get(setting)) {
      return;
    }

    this.remember(setting, next);
    const definition = getSettingSwitchDefinition(setting);
    if (definition) {
      this.updateDisplay(definition);
    }
    this.platform.log.debug(
      `${this.accessory.displayName}: ${definition?.name ?? setting} is now ${next ? "on" : "off"} (reported by the robot).`
    );
  }

  dispose(): void {
    this.disposed = true;
    this.timers.forEach(clearTimer);
    this.timers.clear();
  }

  private serviceSubtype(definition: SettingSwitchDefinition): string {
    return `${SERVICE_PREFIX}${definition.key}`;
  }

  private findService(
    definition: SettingSwitchDefinition
  ): Service | undefined {
    return this.accessory.getServiceById(
      this.platform.Service.Switch,
      this.serviceSubtype(definition)
    );
  }

  private ensureService(definition: SettingSwitchDefinition): Service {
    const { Service: HapService, Characteristic } = this.platform;
    const service =
      this.findService(definition) ||
      this.accessory.addService(
        HapService.Switch,
        hapNameFor(definition),
        this.serviceSubtype(definition)
      );

    service.displayName = hapNameFor(definition);
    service.setCharacteristic(Characteristic.Name, hapNameFor(definition));
    // ConfiguredName is what Home shows for each switch inside a
    // multi-service accessory. Kept if the user renamed it in Home.
    const configuredName = configuredNameCharacteristic(service, this.platform);
    if (String(configuredName.value ?? "").trim().length === 0) {
      configuredName.setValue(definition.name);
    }

    return service;
  }

  private remember(setting: Q7CleanPreferenceKey, next: boolean): void {
    this.values.set(setting, next);
    const context = this.accessory.context as Partial<SettingSwitchContext>;
    if (context) {
      context.lastValues = { ...(context.lastValues ?? {}), [setting]: next };
    }
  }

  /** What Home is shown: the write under way, or else the robot's own value. */
  private displayValue(setting: Q7CleanPreferenceKey): boolean {
    return (
      this.pending.get(setting)?.enabled ?? this.values.get(setting) === true
    );
  }

  private updateDisplay(definition: SettingSwitchDefinition): void {
    this.findService(definition)?.updateCharacteristic(
      this.platform.Characteristic.On,
      this.displayValue(definition.key)
    );
  }

  /**
   * Show the confirmed value again. Twice, because HAP stores the requested
   * value after onSet returns: a write that fails in that same moment would
   * otherwise be put back first and overwritten second.
   */
  private restoreDisplay(definition: SettingSwitchDefinition): void {
    this.updateDisplay(definition);
    const timer = scheduleTimer(() => {
      this.timers.delete(timer);
      this.updateDisplay(definition);
    }, 0);
    this.timers.add(timer);
    unrefTimer(timer);
  }

  /**
   * One tap. HomeKit is answered within SETTING_REFUSAL_WINDOW_MS and the
   * write carries on by itself, like the schedule switches: hap-nodejs
   * reports a handler that takes 3 s as a slow plugin, and a robot that does
   * not answer takes 10.
   *
   * A write refused inside that window (the robot is known to be offline, or
   * startup has not finished) is answered with an error, so Home says so. One
   * that fails later puts the switch back and says so in the log.
   */
  private async handleSet(
    definition: SettingSwitchDefinition,
    value: CharacteristicValue
  ): Promise<void> {
    const enabled = Boolean(value);
    const pending = this.pending.get(definition.key);
    // The same tap again while its write is under way is the same write.
    const write =
      pending?.enabled === enabled
        ? pending
        : this.startWrite(definition, enabled, pending);

    let timer: ReturnType<typeof scheduleTimer> | undefined;
    const answered = new Promise<true>((resolve) => {
      timer = scheduleTimer(() => resolve(true), SETTING_REFUSAL_WINDOW_MS);
      this.timers.add(timer);
      unrefTimer(timer);
    });
    const accepted = await Promise.race([write.succeeded, answered]);
    if (timer) {
      clearTimer(timer);
      this.timers.delete(timer);
    }
    if (!accepted) {
      throw this.writeFailed();
    }
  }

  /**
   * Writes to one setting go out one at a time, so the robot ends on the last
   * tap whatever order the cloud answers in. A tap that a newer one replaced
   * while it waited is never sent.
   */
  private startWrite(
    definition: SettingSwitchDefinition,
    enabled: boolean,
    previous: PendingWrite | undefined
  ): PendingWrite {
    const { key } = definition;
    const write: PendingWrite = {
      enabled,
      succeeded: Promise.resolve(true),
    };
    this.pending.set(key, write);
    const run = async (): Promise<boolean> => {
      if (this.disposed || this.pending.get(key) !== write) {
        return true;
      }
      const succeeded = await this.send(definition, enabled);
      if (this.pending.get(key) === write) {
        this.pending.delete(key);
        if (!this.disposed) {
          this.restoreDisplay(definition);
        }
      }
      return succeeded;
    };
    write.succeeded = previous ? previous.succeeded.then(run) : run();
    return write;
  }

  /** Never rejects: whether the robot acknowledged it, with a line either way. */
  private async send(
    definition: SettingSwitchDefinition,
    enabled: boolean
  ): Promise<boolean> {
    const label = `${this.accessory.displayName}: ${definition.name}`;
    try {
      const api = this.platform.roborockAPI;
      if (!api?.supportsQ7CleanPreferences?.(this.duid)) {
        throw new Error(
          "the robot is not set up yet. Try again once startup has finished"
        );
      }
      // No allowOfflineCloudSend: a robot known to be offline is refused at
      // once instead of being waited for.
      await api.setQ7CleanPreference(this.duid, definition.key, enabled, {
        waitForResult: true,
      });
    } catch (error) {
      this.platform.log.error(
        `Unable to turn ${label} ${enabled ? "on" : "off"}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return false;
    }

    this.remember(definition.key, enabled);
    this.platform.log.info(
      enabled
        ? `${label} turned on, for every clean until it is turned off again.`
        : `${label} turned off.`
    );
    return true;
  }

  private writeFailed(): Error {
    const hap = this.platform.api?.hap;
    return typeof hap?.HapStatusError === "function"
      ? new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      : new Error("The Roborock setting write failed.");
  }
}
