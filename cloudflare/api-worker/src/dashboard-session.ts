import { createHmac, timingSafeEqual } from "node:crypto";
import { token } from "./security.js";

const COOKIE_NAME = "__Host-nodema_session";
const LIFETIME = 8 * 60 * 60;
const nowSeconds = () => Math.floor(Date.now() / 1000);

export interface SessionSecrets {
  key: string;
  password: string;
}

// Signed with a separate long key: a cookie signed with a short password would let
// anyone test guesses without passing the login limit. The password is part of the
// message so that changing it still ends every session.
function signature({ key, password }: SessionSecrets, origin: string, payload: string): Buffer {
  return createHmac("sha256", key)
    .update(`nodema:dashboard-session:v2\n${origin}\n${password}\n${payload}`)
    .digest();
}

export function sessionCookie(value: string, clear = false): string {
  return `${COOKIE_NAME}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict${clear ? "; Max-Age=0" : ""}`;
}

export function issueSession(secrets: SessionSecrets, origin: string) {
  const payload = `${nowSeconds() + LIFETIME}.${token()}`;
  return {
    cookie: sessionCookie(`${payload}.${signature(secrets, origin, payload).toString("base64url")}`),
    expiresIn: LIFETIME,
  };
}

export function sessionSeconds(request: Request, secrets: SessionSecrets, origin: string): number {
  const parts = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(COOKIE_NAME + "="));
  if (parts.length !== 1) return 0;
  const value = parts[0].slice(COOKIE_NAME.length + 1);
  const match = /^(\d{1,10}\.[A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match) return 0;
  const [, payload, supplied] = match;
  const expiresIn = Number(payload.split(".")[0]) - nowSeconds();
  if (expiresIn <= 0 || expiresIn > LIFETIME) return 0;
  const received = Buffer.from(supplied);
  const expected = Buffer.from(signature(secrets, origin, payload).toString("base64url"));
  return timingSafeEqual(received, expected) ? expiresIn : 0;
}
