interface Limit {
  failures: number;
  seconds: number;
}
interface Counter {
  failures: number;
  until: number;
}
export interface LoginRecord {
  overall?: Counter;
  addresses: Record<string, Counter>;
}

// The password may be as short as 7 digits, so the overall limit is what keeps
// guessing from many addresses hopeless: at most 80 tries a day out of 10 million.
export const PER_ADDRESS: Limit = { failures: 5, seconds: 15 * 60 };
export const OVERALL: Limit = { failures: 20, seconds: 6 * 60 * 60 };

const locked = (counter: Counter | undefined, limit: Limit) =>
  (counter?.failures ?? 0) >= limit.failures;
const failed = (counter: Counter | undefined, limit: Limit, now: number): Counter => ({
  failures: (counter?.failures ?? 0) + 1,
  until: now + limit.seconds * 1000,
});

export function recordAttempt(
  record: LoginRecord,
  address: string,
  correct: boolean,
  now: number,
): { record: LoginRecord; allowed: boolean } {
  const current = (counter?: Counter) => (counter && counter.until > now ? counter : undefined);
  const overall = current(record.overall);
  const addresses = Object.fromEntries(
    Object.entries(record.addresses).filter(([, counter]) => current(counter)),
  );
  const { [address]: own, ...others } = addresses;
  if (locked(overall, OVERALL) || locked(own, PER_ADDRESS))
    return { record: { overall, addresses }, allowed: false };
  if (correct) return { record: { overall, addresses: others }, allowed: true };
  return {
    record: {
      overall: failed(overall, OVERALL, now),
      addresses: { ...others, [address]: failed(own, PER_ADDRESS, now) },
    },
    allowed: true,
  };
}
