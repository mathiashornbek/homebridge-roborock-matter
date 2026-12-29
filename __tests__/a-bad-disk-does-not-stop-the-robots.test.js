"use strict";

/**
 * Raspberry Pis lose power, and their SD cards fill up or turn read-only.
 *
 * - A file was emptied before it was written, so a power cut in that moment
 *   left half a login, key or room list. A half `HomeData` was then a red line
 *   for every single read of it.
 * - A state that could not be written was not kept in memory either, and the
 *   tiles were not told: on a full disk every robot froze as it was.
 * - A login key that could not be read for a moment was replaced by a new one,
 *   which made the saved login unreadable for good.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { Roborock } = require("../roborockLib/roborockAPI");
const { writeFileSafely } = require("../roborockLib/lib/writeFileSafely");
const { encryptSession, decryptSession } = require("../src/crypto");

const fail = (code) => () => {
  throw Object.assign(new Error(`${code}: no luck`), { code });
};

let folder;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "bad-disk-"));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(folder, { recursive: true, force: true });
});

function createApi() {
  const log = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return { api: new Roborock({ log, storagePath: folder }), log };
}

describe("writing a file", () => {
  test("a write that fails half way leaves the old contents, and nothing else, behind", () => {
    const file = path.join(folder, "state");
    writeFileSafely(file, "old");
    const write = fs.writeFileSync;
    jest.spyOn(fs, "writeFileSync").mockImplementation((target, contents) => {
      write(target, String(contents).slice(0, 2));
      fail("ENOSPC")();
    });

    expect(() => writeFileSafely(file, "new contents")).toThrow("ENOSPC");
    jest.restoreAllMocks();

    expect(fs.readFileSync(file, "utf8")).toBe("old");
    expect(fs.readdirSync(folder)).toEqual(["state"]);
  });

  test("only the Homebridge user may read it, also when it was open to everyone", () => {
    const file = path.join(folder, "state");
    fs.writeFileSync(file, "old", { mode: 0o644 });
    writeFileSafely(file, "new");
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a link still points where it did", () => {
    const real = path.join(folder, "real");
    const link = path.join(folder, "link");
    fs.writeFileSync(real, "old");
    fs.symlinkSync(real, link);
    writeFileSafely(link, "new");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, "utf8")).toBe("new");
  });

  test("a file that cannot be replaced, such as one mounted into a container, is written in place", () => {
    const file = path.join(folder, "state");
    fs.writeFileSync(file, "old");
    jest.spyOn(fs, "renameSync").mockImplementation(fail("EBUSY"));
    writeFileSafely(file, "new");
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    expect(fs.readdirSync(folder)).toEqual(["state"]);
  });
});

describe("the account's state", () => {
  test.each(["ENOSPC", "EROFS"])(
    "with a disk that says %s it still reaches the tiles, and the log says so once",
    async (code) => {
      const { api, log } = createApi();
      const told = jest.fn();
      api.setDeviceNotify(told);
      jest.spyOn(fs, "writeFileSync").mockImplementation(fail(code));

      await api.setStateAsync("HomeData", { val: "first", ack: true });
      await api.setStateAsync("HomeData", { val: "second", ack: true });

      expect(await api.getStateAsync("HomeData")).toMatchObject({
        val: "second",
      });
      expect(told).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn.mock.calls[0][0]).toContain(code);
      expect(log.error).not.toHaveBeenCalled();
    }
  );

  test("a damaged file is passed over, said once, and replaced by the next save", async () => {
    fs.writeFileSync(path.join(folder, "roborock.HomeData"), '{"val": "{');
    const { api, log } = createApi();

    expect(await api.getStateAsync("HomeData")).toBeNull();
    expect(await api.getStateAsync("HomeData")).toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();

    await api.setStateAsync("HomeData", { val: "whole", ack: true });
    expect(await createApi().api.getStateAsync("HomeData")).toMatchObject({
      val: "whole",
    });
  });
});

describe("the key of the saved login", () => {
  test("is not replaced because it could not be read for a moment", () => {
    const saved = encryptSession({ token: "t" }, folder);
    const read = jest.spyOn(fs, "readFileSync").mockImplementation(fail("EIO"));
    expect(decryptSession(saved, folder)).toBeNull();
    expect(() => encryptSession({ token: "u" }, folder)).toThrow("EIO");
    read.mockRestore();
    expect(decryptSession(saved, folder)).toEqual({ token: "t" });
  });

  test("reading a login makes no key", () => {
    const saved = encryptSession({ token: "t" }, folder);
    const elsewhere = path.join(folder, "moved");
    fs.mkdirSync(elsewhere);
    expect(decryptSession(saved, elsewhere)).toBeNull();
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});
