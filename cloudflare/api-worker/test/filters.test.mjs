import assert from "node:assert/strict";
import { test } from "node:test";
import { filtersFromParams } from "../dist/catalog.js";

test("query parameters retain boolean and list semantics", () => {
  assert.deepEqual(
    filtersFromParams(
      new URLSearchParams("eligible=false&quality_buckets=S,A&vantage=HK&sort=short_id:asc"),
    ),
    { eligible: false, quality_buckets: ["S", "A"], vantage: "HK" },
  );
  assert.throws(
    () => filtersFromParams(new URLSearchParams("eligible=maybe")),
    /INVALID_NODE_QUERY/,
  );
  assert.throws(
    () => filtersFromParams(new URLSearchParams("secret=private")),
    /INVALID_NODE_QUERY/,
  );
});
