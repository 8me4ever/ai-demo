import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FoldxError, startFoldx, type FoldxCredentials } from "../src/foldx.ts";
import { createHairModel, interpretHairResult } from "../src/model.ts";

import { startHairDemo } from "../src/server.ts";

const id = "abc0123456789def".repeat(2);
const dimensions = { width: 960, height: 640 };
const scan = { itemId: "bed", check: "hair" as const, reference: Buffer.from("reference"),
  scene: Buffer.from("synthetic-scene"), dimensions };
const options = {
  apiBase: new URL("https://foldx.example.test/hair"),
  callbackBase: new URL("https://callback.example.test/foldx/callback"),
  credentials: { token: "example-token", imageKey: "example-image-key" }, database: ":memory:", port: 0, mode: "fixture" as const,
};
const found = { id, ...dimensions, status: "issue_found", boxes: [
  { box: [0, 10, 100, 120], score: 0.95, location_score: 0.8, kind: "hair" },
  { box: [10, 20, 110, 125], score: 0.70, location_score: 0.8, kind: "suspected_wire" },
] };

function origin(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

function callback(receiver: string, target: string, payload: object, key = id) {
  return fetch(receiver + new URL(target).pathname, { method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(payload),
  });
}

async function stop(server: Server) {
  const closed = once(server, "close");
  server.close();
  await closed;
}

test("Fold-X sends only the scene in multipart, validates early callbacks, and ignores wire boxes for hair scoring", async t => {
  let receiver: string;
  let target: string;
  const run = await startFoldx(options, async (input, init) => {
    assert.equal(String(input), "https://foldx.example.test/hair/v1/scan");
    const request = new Request(input, init);
    assert.equal(request.headers.get("Authorization"), "Bearer example-token");
    assert.equal(request.headers.get("X-FoldX-Key"), "example-image-key");
    assert.equal(Number(request.headers.get("Content-Length")), (await request.clone().arrayBuffer()).byteLength);
    const body = await request.formData();
    assert.deepEqual([...body.keys()], ["image", "callback_url", "priority", "suppress_no_issue"]);
    const picture = body.get("image");
    assert.ok(picture instanceof File);
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), scan.scene);
    assert.equal(body.get("suppress_no_issue"), "false");
    target = String(body.get("callback_url"));
    assert.match(target, /^https:\/\/callback\.example\.test\/foldx\/callback\/[a-f0-9]{48}$/);
    assert.equal((await callback(receiver, target + "0", found)).status, 404);
    assert.equal((await callback(receiver, target, found, "wrong")).status, 400);
    assert.equal((await callback(receiver, target, { ...found, width: 1 })).status, 400);
    assert.equal((await callback(receiver, target, found)).status, 200);
    return Response.json({ id }, { status: 202 });
  });
  t.after(() => stop(run.server));
  receiver = origin(run.server);
  const raw = await run.model.analyze(scan, AbortSignal.timeout(1_000));
  const result = interpretHairResult(raw, scan.itemId);
  assert.equal(result.verdict, "present");
  assert.equal(result.observation.quantity, 1);
  assert.match(result.observation.observedValue, /1 个疑似电线框/);
  assert.equal(result.passed, false);
  assert.equal((raw as { providerJobId: string }).providerJobId, id);
  assert.equal((await callback(receiver, target!, found)).status, 200);
  const other = "0".repeat(32);
  assert.equal((await callback(receiver, target!, { ...found, id: other }, other)).status, 409);
  assert.equal((await fetch(receiver + "/")).status, 404);
});

test("retry resumes a submitted Fold-X job after timeout and restart, without submitting the scene again", async t => {
  const dir = await mkdtemp(join(tmpdir(), "foldx-demo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, "results.sqlite");
  let target: string | undefined;
  const first = await startFoldx({ ...options, database }, async (input, init) => {
    target = String((await new Request(input, init).formData()).get("callback_url"));
    return Response.json({ id }, { status: 202 });
  });
  try {
    const deadline = AbortSignal.timeout(100);
    await assert.rejects(first.model.analyze(scan, deadline), error => error instanceof Error && error.cause === deadline.reason);
  } finally {
    await stop(first.server);
  }
  assert.ok(target);
  const second = await startFoldx({ ...options, database }, async () => assert.fail("Duplicate submission"));
  t.after(() => stop(second.server));
  const res = await callback(origin(second.server), target, { id, ...dimensions, status: "no_issue", boxes: [] });
  assert.equal(res.status, 200);
  const raw = await second.model.analyze(scan, AbortSignal.timeout(1_000));
  const result = interpretHairResult(raw, scan.itemId);
  assert.equal(result.score, 10);
  assert.equal(result.passed, true);
});

test("local Fold-X credentials accept either field, do not disclose values, and apply to future submissions", async t => {
  const credentials: FoldxCredentials = {};
  let submitted = 0;
  const run = await startFoldx({ ...options, credentials, mode: "gateway" }, async (_url, init) => {
    submitted++;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("Authorization"), "Bearer local-test-token");
    assert.equal(headers.get("X-FoldX-Key"), "local-test-image-key");
    return new Response(null, { status: 401 });
  });
  t.after(() => stop(run.server));
  const demo = await startHairDemo(createHairModel({}), { host: "127.0.0.1", port: 0, accessCode: "local-access",
    foldx: { model: run.model, credentials } });
  t.after(() => stop(demo.server));
  const url = demo.origin + "/api/demo/foldx-credentials";
  const headers = { "X-Demo-Request": "1", "X-Demo-Access": "local-access", "Content-Type": "application/json" };
  const settings = (method: string, data?: object) => fetch(url, { method, headers, body: data && JSON.stringify(data) });
  const scanNow = () => run.model.analyze(scan, AbortSignal.timeout(1000));

  assert.equal((await fetch(url, { headers: { "X-Demo-Request": "1" } })).status, 401);
  assert.equal((await fetch(url, { method: "PUT", headers: { ...headers, Origin: "https://other.example.test" },
    body: JSON.stringify({ token: "rejected" }) })).status, 403);
  assert.deepEqual(await (await settings("GET")).json(), { hasToken: false, hasImageKey: false });
  await assert.rejects(scanNow(), { name: "Error", code: "DEMO_FOLDX_CREDENTIALS_REQUIRED" });

  const token = await settings("PUT", { token: " local-test-token " });
  assert.equal(token.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await token.json(), { hasToken: true, hasImageKey: false });
  assert.equal((await settings("PUT", { token: "x", imageKey: "has spaces" })).status, 400);
  await assert.rejects(scanNow(), (error: unknown) => error instanceof FoldxError && error.code === "DEMO_FOLDX_CREDENTIALS_REQUIRED");
  assert.equal(submitted, 0);

  const key = await settings("PUT", { imageKey: "local-test-image-key" });
  assert.deepEqual(await key.json(), { hasToken: true, hasImageKey: true });
  await assert.rejects(scanNow(), (error: unknown) => error instanceof FoldxError && error.code === "DEMO_FOLDX_AUTH");
  assert.equal(submitted, 1);
  assert.deepEqual(await (await settings("DELETE")).json(), { hasToken: false, hasImageKey: false });
  const state = await (await fetch(demo.origin + "/api/demo/state", { headers })).json();
  assert.deepEqual(state.foldxCredentials, { hasToken: false, hasImageKey: false });
  assert.equal("token" in state, false);
});
