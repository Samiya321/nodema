import { DurableObject } from "cloudflare:workers";
import { recordAttempt, type LoginRecord } from "./login-limit.js";

export class LoginGuard extends DurableObject<Env> {
  attempt(address: string, correct: boolean): boolean {
    const store = this.ctx.storage.kv;
    const before = store.get<LoginRecord>("attempts") ?? { addresses: {} };
    const { record, allowed } = recordAttempt(before, address, correct, Date.now());
    store.put("attempts", record);
    return allowed;
  }
}
