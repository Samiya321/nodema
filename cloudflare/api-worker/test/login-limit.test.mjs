import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { handle } from "../dist/index.js";
import { memoryLoginGuard } from "./login-guard-stub.mjs";

const origin = "https://dashboard.example";
const password = "2580147";
const MINUTE = 60_000;

function client(t) {
  const clock = { now: Date.now() };
  t.mock.method(Date, "now", () => clock.now);
  const env = {
    ADMIN_PASSWORD: password,
    SESSION_KEY: "synthetic-session-key-for-limit-tests",
    LOGIN_GUARD: memoryLoginGuard(),
  };
  const send = (path, options) =>
    handle(new Request(origin + path, options), env, async () => ({ end: async () => {} }));
  const login = async (guess, address = "192.0.2.1") =>
    (await send("/api/session", {
      method: "POST",
      headers: { Origin: origin, Authorization: `Bearer ${guess}`, "CF-Connecting-IP": address },
    }));
  return { clock, env, send, login };
}

test("five wrong passwords lock one address for fifteen minutes, even for the right password", async (t) => {
  const { clock, login } = client(t);
  assert.equal((await login(password)).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await login("0000000")).status, 401);
  const refused = await login(password);
  assert.equal(refused.status, 429);
  assert.equal((await refused.json()).error_code, "LOGIN_LOCKED");
  assert.equal(refused.headers.get("Set-Cookie"), null);
  assert.equal((await login(password, "192.0.2.2")).status, 200);
  clock.now += 15 * MINUTE - 1;
  assert.equal((await login(password)).status, 429);
  clock.now += 1;
  assert.equal((await login(password)).status, 200);
});

test("a correct password clears earlier mistakes from the same address", async (t) => {
  const { login } = client(t);
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 4; i++) assert.equal((await login("0000000")).status, 401);
    assert.equal((await login(password)).status, 200);
  }
});

test("twenty wrong passwords from different addresses lock every address for six hours", async (t) => {
  const { clock, login } = client(t);
  for (let i = 0; i < 20; i++) assert.equal((await login("0000000", `198.51.100.${i}`)).status, 401);
  assert.equal((await login(password, "192.0.2.9")).status, 429);
  clock.now += 6 * 60 * MINUTE - 1;
  assert.equal((await login(password, "192.0.2.9")).status, 429);
  clock.now += 1;
  assert.equal((await login(password, "192.0.2.9")).status, 200);
});

test("guesses sent to other API paths count towards the same lock, open sessions keep working", async (t) => {
  const { send, login } = client(t);
  const Cookie = (await login(password)).headers.get("Set-Cookie").split(";")[0];
  const guess = (value) =>
    send("/api/missing", { headers: { Authorization: `Bearer ${value}`, "CF-Connecting-IP": "192.0.2.1" } });
  for (let i = 0; i < 5; i++) assert.equal((await guess("0000000")).status, 401);
  assert.equal((await guess(password)).status, 429);
  assert.equal((await login(password)).status, 429);
  assert.equal((await send("/api/session", { headers: { Cookie } })).status, 200);
});

test("requests without a Bearer password are refused without counting as guesses", async (t) => {
  const { send, login } = client(t);
  const from = { Origin: origin, "CF-Connecting-IP": "192.0.2.1" };
  for (let i = 0; i < 25; i++) {
    assert.equal((await send("/api/nodes", { headers: { ...from, Authorization: "Basic YWRtaW46YWRtaW4=" } })).status, 401);
    assert.equal((await send("/api/session", { method: "POST", headers: from })).status, 401);
  }
  assert.equal((await login(password)).status, 200);
});

test("a cookie signed with the password itself is rejected", async (t) => {
  const { clock, send } = client(t);
  const payload = `${Math.floor(clock.now / 1000) + 3600}.${"A".repeat(43)}`;
  for (const message of [
    `nodema:dashboard-session:v1\n${origin}\n${payload}`,
    `nodema:dashboard-session:v2\n${origin}\n${password}\n${payload}`,
  ]) {
    const forged = createHmac("sha256", password).update(message).digest("base64url");
    const Cookie = `__Host-nodema_session=${payload}.${forged}`;
    assert.equal((await send("/api/session", { headers: { Cookie } })).status, 401);
  }
});

test("changing the password ends open sessions; short or missing secrets refuse every login", async (t) => {
  const { env, send, login } = client(t);
  const Cookie = (await login(password)).headers.get("Set-Cookie").split(";")[0];
  env.ADMIN_PASSWORD = "7410258";
  assert.equal((await send("/api/session", { headers: { Cookie } })).status, 401);
  env.ADMIN_PASSWORD = "123456";
  assert.equal((await login("123456")).status, 503);
  env.ADMIN_PASSWORD = password;
  env.SESSION_KEY = "";
  assert.equal((await login(password)).status, 503);
});
