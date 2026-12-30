"use strict";

// The switches shipped in 3.5.0 with one sentence about pairing buried in a
// paragraph of caveats, and the sentence was not even the whole truth. On
// Mathias' own server the plugin's child bridge carried `hap: { enabled:
// false }` — the Matter-only setup had switched the HomeKit half of that
// bridge off, quite reasonably, because until 3.5.0 the plugin published
// nothing over HAP. So three switches registered, the log said they were
// added, Homebridge was happy, and there was no QR code anywhere in the
// product that would have made them appear.
//
// That is the worst shape a feature can fail in: everything reports success
// and the user is left hunting. It cost the maintainer of this plugin an
// afternoon on his own house, which is the cheapest possible way to find out.
//
// The rule is enumerated over the surfaces rather than written once, because
// the failure was that only one surface mentioned pairing at all. Every place
// that offers the feature has to also say which QR code makes it work, and
// name the two codes that look right and are not.

const fs = require("fs");
const path = require("path");

const REPO = path.join(__dirname, "..");

const read = (relative) => fs.readFileSync(path.join(REPO, relative), "utf8");

/**
 * What the surface SAYS, with the markup taken off.
 *
 * The rule is about wording, and the same sentence is bold in the README,
 * wrapped in `<strong>` on the settings page and plain in the log. Matching
 * raw text would fail the settings page for `not the main` being written
 * `<strong>not</strong> the main`, which is a formatting difference and not a
 * missing instruction — exactly the trap the README's own claim rules
 * documented when a bolded phrase broke a prose rule.
 */
function spoken(text) {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/&rsquo;|&#8217;/g, "'")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .replace(/[*_`\\]/g, "")
    .replace(/\s+/g, " ");
}

/**
 * Every surface a user can meet the switches on.
 *
 * The plugin source is in the list on purpose: the settings page is only read
 * by someone who already went looking, while the log is read by someone who
 * turned the feature on and is now wondering where it went.
 */
const SURFACES = [
  { name: "the README", source: () => read("README.md") },
  { name: "the settings schema", source: () => read("config.schema.json") },
  {
    name: "the settings page",
    source: () => read("homebridge-ui/public/index.html"),
  },
  { name: "the startup log", source: () => read("src/platform.ts") },
];

/** The three things a user has to be told, in any wording. */
const REQUIREMENTS = [
  {
    what: "names the Child Bridge Config screen",
    pattern: /child\s*bridge\s*config/i,
  },
  {
    what: "names the Enable HAP toggle",
    pattern: /enable\s*hap/i,
  },
  {
    what: "names the Connect to HomeKit action that reveals the QR code",
    pattern: /connect\s*to\s*homekit/i,
  },
  {
    what: "rules out the robot's Matter code",
    pattern: /not\s+the\s+(?:robot'?s?\s+)?matter\s+pairing\s+code/i,
  },
  {
    what: "rules out the main Homebridge code",
    pattern: /not\s+the\s+main\s+homebridge\s+qr\s+code/i,
  },
];

describe("every surface that offers the switches says which QR code to scan", () => {
  const cases = SURFACES.flatMap((surface) =>
    REQUIREMENTS.map((requirement) => [
      surface.name,
      requirement.what,
      surface,
      requirement,
    ])
  );

  test.each(cases)("%s %s", (_surfaceName, _what, surface, requirement) => {
    expect(spoken(surface.source())).toMatch(requirement.pattern);
  });
});

describe("the startup line answers the situation the user is actually in", () => {
  const platform = read("src/platform.ts");
  const hint = platform.slice(
    platform.indexOf("private logHapPairingHint"),
    platform.indexOf("private removeActionSwitches")
  );

  test("the bridge config is read from disk, not from the config object", () => {
    // 3.5.3 read `_bridge` off the platform config and shipped. Homebridge's
    // childBridgeFork deletes that key before a plugin is loaded — "some
    // plugins do not like unknown config" — so on the very setup the release
    // was written for, the line confidently named the main Homebridge QR
    // code. The wrong instruction, in the release about giving the right one.
    const reader = platform.slice(
      platform.indexOf("private readOwnBridgeConfig"),
      platform.indexOf("private logHapPairingHint")
    );

    expect(reader).toMatch(/configPath/);
    expect(reader).toMatch(/readFileSync/);
    expect(hint).toMatch(/this\.readOwnBridgeConfig\(\)/);
    expect(hint).not.toMatch(/platformConfig[^)]*_bridge/);
  });

  test("a config it cannot read produces the general line, not a guess", () => {
    // The reader returns null for a missing file, bad JSON, no platforms
    // array or no matching block. Every one of those must fall through to the
    // line that covers both bridges, because the failure mode being fixed is
    // a confident answer that happens to be wrong.
    const reader = platform.slice(
      platform.indexOf("private readOwnBridgeConfig"),
      platform.indexOf("private logHapPairingHint")
    );

    expect(reader).toMatch(/try \{/);
    expect(reader).toMatch(/catch \{\s*return null;/);
    expect(hint).toMatch(/if \(!bridge\) \{/);
  });

  test("the HAP-disabled case is a warning, not an info line", () => {
    // An info line about a feature that cannot work is indistinguishable from
    // the ninety other info lines a Homebridge start produces.
    expect(hint).toMatch(/hap\?\.enabled === false/);
    const disabledBranch = hint.slice(hint.indexOf("hap?.enabled === false"));
    expect(disabledBranch).toMatch(/log\.warn/);
  });

  test("all three situations are answered separately", () => {
    // Bridge unknown or main, child bridge with HAP off, child bridge with
    // HAP on. One paragraph covering all three sends most readers to the
    // wrong screen.
    expect(hint).toMatch(/status page/);
    expect(hint).toMatch(/turned OFF/);
    expect(hint).toMatch(/paired with Apple Home separately/);
  });

  test("every branch names the pairing screen and rules out both wrong codes", () => {
    // The strings are shared rather than repeated three times, which is what
    // keeps a later edit from fixing one branch and leaving two.
    const branches = (hint.match(/this\.log\.(?:info|warn)\(/g) || []).length;
    expect(branches).toBe(3);
    expect(hint).toMatch(/Child Bridge Config/);
    expect(hint).toMatch(/const notThese =/);
    expect((hint.match(/\$\{notThese\}/g) || []).length).toBe(3);
  });

  test("it is written once per start, not once per discovery pass", () => {
    // discoverDevices runs again on every reconnection; a five-line pairing
    // paragraph on repeat is how a useful warning becomes noise people filter.
    expect(platform).toMatch(/hapPairingHintLogged/);
    expect(hint).toMatch(/if \(this\.hapPairingHintLogged\)/);
  });

  test("nothing is said when nothing was published", () => {
    // A user who never turned either feature on must not be told how to pair
    // accessories that do not exist.
    expect(hint).toMatch(/if \(parts\.length === 0\) \{\s*return;/);
  });

  test("it counts every HAP accessory kind, not just the switches", () => {
    // The pairing problem is a property of the bridge, not of the feature that
    // put an accessory on it: somebody with the sensors on and the switches off
    // is in exactly the same situation. A hint that only fired for switches
    // would have left them with no instruction at all — the original 3.5.0 bug
    // one feature over.
    expect(hint).toMatch(/this\.actionSwitches\.size/);
    expect(hint).toMatch(/this\.stateSensors\.size/);

    // And it is called once, after both syncs, rather than from inside one of
    // them — a call inside syncActionSwitches could not see the sensor count.
    const discover = platform.slice(
      platform.indexOf("async discoverDevices()"),
      platform.indexOf("private removeLegacyHomeKitAccessories")
    );
    expect(discover).toMatch(
      /this\.syncActionSwitches\([\s\S]{0,80}this\.syncStateSensors\([\s\S]{0,200}this\.logHapPairingHint\(\)/
    );
  });
});

describe("the settings page keeps the pairing steps next to the switch", () => {
  const html = read("homebridge-ui/public/index.html");
  const js = read("homebridge-ui/public/index.js");

  test("the callout exists and is tied to the feature toggle", () => {
    expect(html).toMatch(/id="homekit-switch-pairing"/);
    // Shown when the feature is on, hidden when it is off: pairing steps for a
    // feature you have not enabled are noise, and noise is what gets skipped.
    expect(js).toMatch(/homeKitSwitchPairing/);
    // Shown when ANY of the features is on: each puts HAP accessories on a
    // bridge the user may never have paired, so hiding the steps for one of
    // them would reproduce the failure this callout exists for.
    expect(js).toMatch(
      /classList\.toggle\(\s*"hidden",\s*!on && !sensorsOn && !settingsOn\s*\)/
    );
  });

  test("it explains why the Matter code is not enough", () => {
    // Without the reason, a user who has already paired the robot reasonably
    // concludes the instruction does not apply to them.
    expect(html).toMatch(/Matter/);
    expect(html).toMatch(/HomeKit/);
    expect(html).toMatch(/paired separately|paired\s+separately/i);
  });
});
