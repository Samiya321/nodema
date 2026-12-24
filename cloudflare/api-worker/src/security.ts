import { timingSafeEqual } from "node:crypto";

const encoder = new TextEncoder();
const buffer = (value: Uint8Array): ArrayBuffer =>
  Uint8Array.from(value).buffer;
export class SafeError extends Error {
  constructor(
    public code: string,
    public status = 400,
  ) {
    super(code);
  }
}
export async function equal(a: string, b: string): Promise<boolean> {
  const hashes = await Promise.all(
    [a, b].map((v) =>
      crypto.subtle.digest("SHA-256", buffer(encoder.encode(v))),
    ),
  );
  return timingSafeEqual(new Uint8Array(hashes[0]), new Uint8Array(hashes[1]));
}
export async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", buffer(encoder.encode(value))),
  );
}
export function token(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
    "base64url",
  );
}
