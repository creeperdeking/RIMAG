import fs from "node:fs";
import path from "node:path";

const USERNAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** The shared library from before accounts existed is this user's first save file. */
export const LEGACY_SETUPS_OWNER = "alexisgros";

export function setupsPath(saveDirectory: string, username: string): string {
  const name = username.trim().toLowerCase();
  if (!USERNAME.test(name)) throw new Error("Invalid username");
  const root = path.resolve(saveDirectory, "users");
  const file = path.resolve(root, name, "setups.json");
  if (path.dirname(file) !== path.resolve(root, name)) throw new Error("Invalid username");
  return file;
}

function readObject(file: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function writeUserSetups(saveDirectory: string, username: string, setups: Record<string, unknown>): void {
  const file = setupsPath(saveDirectory, username);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(setups, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

export function readUserSetups(saveDirectory: string, username: string): Record<string, unknown> {
  const file = setupsPath(saveDirectory, username);
  if (fs.existsSync(file)) return readObject(file);
  if (username.trim().toLowerCase() === LEGACY_SETUPS_OWNER) {
    const legacy = path.resolve(saveDirectory, "setups.json");
    if (fs.existsSync(legacy)) {
      const setups = readObject(legacy);
      writeUserSetups(saveDirectory, username, setups);
      return setups;
    }
  }
  return {};
}
