// Request validation and response helpers shared by every route.
import { SafeError } from "./security.js";

export type Row = Record<string, unknown>;
export type Rows = (sql: string, values?: unknown[], code?: string) => Promise<Row[]>;
export function uuid(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw new SafeError("INVALID_ID");
  return value.toLowerCase();
}

export const number = (value: unknown, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
export const securityHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};
export function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: securityHeaders });
}
export function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array))
    throw new SafeError("DECRYPTION_FAILED", 500);
  return value;
}
export function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SafeError("INVALID_REQUEST", 422);
  return value as Row;
}
export function text(value: unknown): string {
  if (typeof value !== "string") throw new SafeError("INVALID_REQUEST", 422);
  return value;
}
// optional: a missing or empty body reads as {}. A body-less POST forwarded through
// the Pages service binding arrives as an empty stream, not a null body.
export async function body(request: Request, optional = false): Promise<Row> {
  if (!request.body) {
    if (optional) return {};
    throw new SafeError("INVALID_REQUEST", 422);
  }
  const reader = request.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 10551296) {
        await reader.cancel();
        throw new SafeError("INPUT_TOO_LARGE", 413);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (optional && !size) return {};
    return object(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
          bytes,
        ),
      ),
    );
  } catch (error) {
    if (error instanceof SafeError) throw error;
    throw new SafeError("INVALID_REQUEST", 422);
  }
}
