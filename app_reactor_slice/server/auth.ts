import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Created once, when this account is not on disk yet. A changed password stays changed. */
export const INITIAL_USER = "alexisgros";
export const INITIAL_PASSWORD = "AAA";

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const FAIL_LIMIT = 8;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

export const SESSION_COOKIE = "rimag_session";

type PasswordRecord = {
  salt: string;
  hash: string;
  n: number;
  r: number;
  p: number;
  keylen: number;
};

type SessionRecord = {
  username: string;
  expiresAt: number;
};

type UsersFile = Record<string, PasswordRecord>;
type SessionsFile = Record<string, SessionRecord>;

export type LoginResult =
  | { ok: true; token: string; username: string }
  | { ok: false; reason: "invalid" | "limited" };

export type PasswordChangeResult = "ok" | "wrong" | "empty" | "long";

export type AuthStore = {
  login(username: string, password: string): LoginResult;
  logout(token: string): void;
  sessionUser(token: string | null): string | null;
  changePassword(username: string, currentPassword: string, nextPassword: string): PasswordChangeResult;
};

function readJson<T>(file: string, fallback: T): T {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as T;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    return parsed;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function hashPassword(password: string, salt = crypto.randomBytes(16)): PasswordRecord {
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return {
    salt: salt.toString("base64url"),
    hash: hash.toString("base64url"),
    n: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    keylen: SCRYPT_KEYLEN,
  };
}

function passwordMatches(password: string, record: PasswordRecord): boolean {
  try {
    const salt = Buffer.from(record.salt, "base64url");
    const expected = Buffer.from(record.hash, "base64url");
    const actual = crypto.scryptSync(password, salt, record.keylen, {
      N: record.n,
      r: record.r,
      p: record.p,
    });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function tokenHash(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function normalizeUsername(username: string): string {
  return username.trim().toLowerCase();
}

export function openAuthStore(
  directory: string,
  seed: { username: string; password: string } = {
    username: INITIAL_USER,
    password: INITIAL_PASSWORD,
  },
): AuthStore {
  const usersFile = path.join(directory, "users.json");
  const sessionsFile = path.join(directory, "sessions.json");
  const failures = new Map<string, number[]>();

  const loadUsers = (): UsersFile => readJson<UsersFile>(usersFile, {});
  const loadSessions = (): SessionsFile => readJson<SessionsFile>(sessionsFile, {});

  const ensureSeed = () => {
    const users = loadUsers();
    const username = normalizeUsername(seed.username);
    if (!username || users[username]) return;
    users[username] = hashPassword(seed.password);
    writeJson(usersFile, users);
  };
  ensureSeed();

  // A missing account still pays the scrypt cost, so the response time does not reveal it.
  const dummy = hashPassword("timing-placeholder");

  const limited = (username: string): boolean => {
    const now = Date.now();
    const recent = (failures.get(username) ?? []).filter((at) => now - at < FAIL_WINDOW_MS);
    failures.set(username, recent);
    return recent.length >= FAIL_LIMIT;
  };

  const noteFailure = (username: string) => {
    const recent = failures.get(username) ?? [];
    recent.push(Date.now());
    failures.set(username, recent);
  };

  return {
    login(username, password) {
      const name = normalizeUsername(username);
      if (!name || limited(name)) {
        passwordMatches(password, dummy);
        return { ok: false, reason: name && limited(name) ? "limited" : "invalid" };
      }
      const users = loadUsers();
      const record = users[name];
      const matches = record ? passwordMatches(password, record) : passwordMatches(password, dummy);
      if (!record || !matches) {
        noteFailure(name);
        return { ok: false, reason: "invalid" };
      }
      failures.delete(name);
      const token = crypto.randomBytes(32).toString("base64url");
      const sessions = loadSessions();
      const now = Date.now();
      for (const [key, session] of Object.entries(sessions)) {
        if (session.expiresAt <= now) delete sessions[key];
      }
      sessions[tokenHash(token)] = { username: name, expiresAt: now + SESSION_MS };
      writeJson(sessionsFile, sessions);
      return { ok: true, token, username: name };
    },

    logout(token) {
      if (!token) return;
      const sessions = loadSessions();
      if (!sessions[tokenHash(token)]) return;
      delete sessions[tokenHash(token)];
      writeJson(sessionsFile, sessions);
    },

    sessionUser(token) {
      if (!token) return null;
      const sessions = loadSessions();
      const session = sessions[tokenHash(token)];
      if (!session) return null;
      if (session.expiresAt <= Date.now()) {
        delete sessions[tokenHash(token)];
        writeJson(sessionsFile, sessions);
        return null;
      }
      return session.username;
    },

    changePassword(username, currentPassword, nextPassword) {
      if (!nextPassword || !nextPassword.trim()) return "empty";
      if (nextPassword.length > 200) return "long";
      const name = normalizeUsername(username);
      const users = loadUsers();
      const record = users[name];
      if (!record || !passwordMatches(currentPassword, record)) return "wrong";
      users[name] = hashPassword(nextPassword);
      writeJson(usersFile, users);
      const sessions = loadSessions();
      for (const [key, session] of Object.entries(sessions)) {
        if (session.username === name) delete sessions[key];
      }
      writeJson(sessionsFile, sessions);
      return "ok";
    },
  };
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

export function sessionCookie(token: string, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_MS / 1000)}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  const parts = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
