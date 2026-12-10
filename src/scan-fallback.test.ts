import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import app from "./server";

test("cron requires its secret and dispatches only for missing daily coverage", async (t) => {
  process.env.CRON_SECRET = "test-cron-secret";
  process.env.SCAN_GITHUB_TOKEN = "test-github-token";
  process.env.SUPABASE_URL = "https://snapshots.example.test";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-supabase-key";

  const request = globalThis.fetch;
  let snapshotsComplete = true;
  let snapshotChecks = 0;
  let dispatches = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "snapshots.example.test") {
      snapshotChecks++;
      assert.equal(url.searchParams.get("status"), "eq.success");
      assert.equal(url.searchParams.getAll("created_at").length, 2);
      const missing = !snapshotsComplete && url.pathname.endsWith("/open_order_snapshots");
      return Response.json(missing ? [] : [{ id: 1 }]);
    }
    assert.equal(url.hostname, "api.github.com");
    if (url.pathname.endsWith("/runs")) return Response.json({ workflow_runs: [] });
    assert.ok(url.pathname.endsWith("/dispatches"));
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.ref, "main");
    assert.equal(body.inputs.only_if_missing, true);
    dispatches++;
    return Response.json({ workflow_run_id: 123 });
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/api/cron/cex-scan-fallback`;
  const headers = { Authorization: "Bearer test-cron-secret" };

  assert.equal((await request(endpoint)).status, 401);
  assert.equal((await request(endpoint, { method: "HEAD", headers })).status, 405);
  assert.equal(snapshotChecks, 0);

  const complete = await request(endpoint, { headers });
  assert.equal(complete.status, 200);
  assert.deepEqual(await complete.json(), { outcome: "snapshot-complete" });
  assert.equal(dispatches, 0);

  snapshotsComplete = false;
  const missing = await request(endpoint, { headers });
  assert.equal(missing.status, 202);
  assert.equal((await missing.json()).runId, 123);
  assert.equal(snapshotChecks, 6);
  assert.equal(dispatches, 1);
});
