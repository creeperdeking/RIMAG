import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openAuthStore } from "./auth.ts";
import { readUserSetups, setupsPath, writeUserSetups } from "./userSetups.ts";

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rimag-auth-"));
}

test("the seeded account accepts its password and rejects a different one", () => {
  const store = openAuthStore(temporaryDirectory(), { username: "AlexisGros", password: "AAA" });
  const denied = store.login("alexisgros", "BBB");
  assert.equal(denied.ok, false);
  const allowed = store.login(" AlexisGros ", "AAA");
  assert.equal(allowed.ok, true);
  if (!allowed.ok) return;
  assert.equal(allowed.username, "alexisgros");
  assert.equal(store.sessionUser(allowed.token), "alexisgros");
  store.logout(allowed.token);
  assert.equal(store.sessionUser(allowed.token), null);
});

test("an unknown account takes the same failure as a wrong password", () => {
  const store = openAuthStore(temporaryDirectory(), { username: "alexisgros", password: "AAA" });
  assert.deepEqual(store.login("nobody", "AAA"), { ok: false, reason: "invalid" });
  assert.deepEqual(store.login("alexisgros", "nope"), { ok: false, reason: "invalid" });
});

test("changing the password ends existing sessions", () => {
  const store = openAuthStore(temporaryDirectory(), { username: "alexisgros", password: "AAA" });
  const first = store.login("alexisgros", "AAA");
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(store.changePassword("alexisgros", "wrong", "better-secret"), "wrong");
  assert.equal(store.changePassword("alexisgros", "AAA", "   "), "empty");
  assert.equal(store.changePassword("alexisgros", "AAA", "better-secret"), "ok");
  assert.equal(store.sessionUser(first.token), null);
  assert.equal(store.login("alexisgros", "AAA").ok, false);
  const next = store.login("alexisgros", "better-secret");
  assert.equal(next.ok, true);
});

test("each user keeps a separate save file, and the legacy library is copied once", () => {
  const save = temporaryDirectory();
  fs.writeFileSync(path.join(save, "setups.json"), JSON.stringify({ shared: { a: 1 } }));
  assert.deepEqual(readUserSetups(save, "alexisgros"), { shared: { a: 1 } });
  writeUserSetups(save, "alexisgros", { shared: { a: 2 } });
  fs.writeFileSync(path.join(save, "setups.json"), JSON.stringify({ shared: { a: 9 } }));
  assert.deepEqual(readUserSetups(save, "alexisgros"), { shared: { a: 2 } });
  assert.deepEqual(readUserSetups(save, "other"), {});
  writeUserSetups(save, "other", { own: { b: 3 } });
  assert.notEqual(setupsPath(save, "alexisgros"), setupsPath(save, "other"));
  assert.throws(() => setupsPath(save, "../alexisgros"));
  assert.throws(() => setupsPath(save, "alexis/gros"));
});
