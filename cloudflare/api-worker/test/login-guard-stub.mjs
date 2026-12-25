import { recordAttempt } from "../dist/login-limit.js";

// Same rules as the Durable Object, kept in memory.
export function memoryLoginGuard() {
  let record = { addresses: {} };
  return {
    getByName: () => ({
      attempt: async (address, correct) => {
        const result = recordAttempt(record, address, correct, Date.now());
        record = result.record;
        return result.allowed;
      },
    }),
  };
}
