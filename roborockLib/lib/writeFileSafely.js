"use strict";

const fs = require("fs");

/**
 * Write a file so that whoever reads it next finds the old contents or the new
 * ones, never half of them. `writeFileSync` empties the file first, so a power
 * cut or a full disk in that moment left a truncated session, key or room list
 * behind.
 *
 * @param {string} filePath
 * @param {string | Buffer} contents
 * @param {number} [mode] only the Homebridge user may read it, unless given
 */
function writeFileSafely(filePath, contents, mode = 0o600) {
  let target = filePath;
  try {
    // A rename would replace a symbolic link instead of the file it names.
    target = fs.realpathSync(filePath);
  } catch {
    // Not there yet.
  }
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, contents, { mode });
    // `mode` above only counts for a file that is created.
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    const code = /** @type {any} */ (error)?.code;
    if (code !== "EACCES" && code !== "EPERM" && code !== "EBUSY") {
      throw error;
    }
    // The folder takes no new files, or the file is a mount of its own (a
    // single file bound into a container), but it may still be writable.
    fs.writeFileSync(target, contents, { mode });
  }
}

module.exports = { writeFileSafely };
