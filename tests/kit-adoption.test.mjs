import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/index.js";

// Pins the responses this Worker must keep producing from the shared
// worker-meta-kit modules. They held before the Worker moved onto the kit.

const call = (path, init, env = {}) =>
  worker.fetch(new Request(`https://api.atlas-systems.uk${path}`, init), env, { waitUntil() {} });

test("/digest/_meta response is unchanged", async () => {
  const res = await call("/digest/_meta");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "public, max-age=60");
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal((await res.json()).name, "atlas-daily-digest");
});

test("POST /digest/run keeps its 401 body and needs a Bearer token", async () => {
  const body = { ok: false, error: "invalid or missing bearer token" };
  const env = { DIGEST_RUN_TOKEN: "tok" };
  for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: "tok" }, { authorization: "Basic tok" }]) {
    const res = await call("/digest/run", { method: "POST", headers }, env);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), body);
  }
  const unset = await call("/digest/run", { method: "POST", headers: { authorization: "Bearer " } }, {});
  assert.equal(unset.status, 401);
  const bad = await call("/digest/run?date=nope", { method: "POST", headers: { authorization: "Bearer tok" } }, env);
  assert.equal(bad.status, 400);
});
