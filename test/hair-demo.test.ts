import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { createDeepSeekModel, createHairModel, hairItem, interpretHairResult, interpretMatchResult, InvalidModelResult, ModelNotConfigured, type HairModel } from "../src/model.ts";
import { loadDemoCase } from "../src/case.ts";
import { startHairDemo } from "../src/server.ts";

const expected = { itemId: hairItem, observedValue: "检测到一根毛发", quantity: 1,
  unit: "根", visibility: "full", occluded: false, score: 0 };
const config = { HAIR_DEMO_MODEL_MODE: "gateway", HAIR_DEMO_GATEWAY_APPROVED: "1",
  HAIR_DEMO_GATEWAY_URL: "https://vision.example.test/v1/chat/completions", HAIR_DEMO_API_KEY: "integration-test-key" };

const image = (background: string) => sharp({ create: { width: 64, height: 32, channels: 3, background } })
  .png().withMetadata({ orientation: 6 }).toBuffer();

test("hair demo uploads a reference and a separate scene, preserving the matched reference and using prepared bytes", async t => {
  let seen: Parameters<HairModel["analyze"]>[0] | undefined;
  const { origin, server } = await startHairDemo({
    mode: "fixture", version: "test", timeoutMs: 1000, maxCalls: 1,
    async analyze(input) { seen = input; return expected; },
  }, { host: "127.0.0.1", port: 0 });
  t.after(async () => { const closed = once(server, "close"); server.close(); await closed; });
  const api = (path: string, method = "GET", bytes?: Buffer, headers: Record<string, string> = {}) =>
    fetch(origin + "/api/demo" + path, { method, headers: { "X-Demo-Request": "1", ...headers,
      ...(bytes && { "Content-Type": "image/png" }) }, body: bytes && new Uint8Array(bytes) });
  const sampleBytes = await image("#ffffff");
  const sceneBytes = await image("#775d4a");

  assert.equal((await fetch(origin + "/")).status, 200);
  assert.equal((await fetch(origin + "/api/demo/state")).status, 403);
  assert.equal((await api("/state", "GET", undefined, { Origin: "https://example.test" })).status, 403);
  const missing = await api("/analyze", "POST", sceneBytes);
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).code, "DEMO_REFERENCE_REQUIRED");

  const invalid = await api("/reference", "POST", Buffer.from("invalid"));
  assert.equal(invalid.status, 422);
  const upload = await api("/reference", "POST", sampleBytes);
  assert.equal(upload.status, 201);
  const { reference } = await upload.json();
  assert.deepEqual([reference.width, reference.height], [32, 64]);
  assert.equal((await api("/state").then(res => res.json())).reference.id, reference.id);

  const preview = await api("/reference/" + reference.id);
  assert.equal(preview.headers.get("Cache-Control"), "no-store");
  const prepared = Buffer.from(await preview.arrayBuffer());
  const meta = await sharp(prepared).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.exif, undefined);

  const newer = (await (await api("/reference", "POST", sampleBytes)).json()).reference;
  assert.equal((await api("/analyze", "POST", sceneBytes, { "X-Demo-Reference": reference.id })).status, 409);
  assert.equal((await api("/reference/" + reference.id)).status, 404);
  const result = await api("/analyze", "POST", sceneBytes, { "X-Demo-Reference": newer.id });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.verdict, "present");
  assert.equal(body.check, "hair");
  assert.equal(body.score, 0);
  assert.equal(body.passed, false);
  assert.equal(body.referenceId, newer.id);
  assert.equal(body.requestId, result.headers.get("X-Request-Id"));
  assert.equal(body.observation.quantity, 1);
  assert.deepEqual(seen?.reference, prepared);
  assert.notDeepEqual(seen?.scene, prepared);
  assert.equal((await api("/analyze", "POST", sceneBytes, { "X-Demo-Reference": newer.id })).status, 429);
  assert.equal((await api("/reference", "DELETE")).status, 200);
  assert.equal((await api("/state").then(res => res.json())).reference, null);
});

test("gateway uses the legacy Doubao model ID and sends a bounded two-image request through the configured endpoint", async () => {
  assert.throws(() => createHairModel({ ...config, HAIR_DEMO_GATEWAY_APPROVED: "0" }), /CONFIG_INVALID/);
  assert.throws(() => createHairModel({ ...config, HAIR_DEMO_GATEWAY_URL: "http://vision.example.test/" }), /CONFIG_INVALID/);
  const send: typeof fetch = async (url, init) => {
    assert.equal(String(url), config.HAIR_DEMO_GATEWAY_URL);
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer integration-test-key");
    assert.equal(init?.redirect, "error");
    const wire = JSON.parse(String(init?.body));
    assert.equal(wire.model, "doubao-seed-2-0-pro-260215");
    assert.deepEqual(wire.messages[1].content.filter((part: { type: string }) => part.type === "image_url"), [
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,cmVm", detail: "high" } },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,c2NlbmU=", detail: "high" } },
    ]);
    return Response.json({ choices: [{ message: { content: JSON.stringify(expected) } }] });
  };
  const model = createHairModel({ ...config, HAIR_DEMO_GATEWAY_PROTOCOL: "chat-completions" }, send);
  const signal = AbortSignal.timeout(100);
  assert.deepEqual(await model.analyze({ check: "hair", itemId: hairItem, reference: Buffer.from("ref"), scene: Buffer.from("scene") }, signal), expected);
  const imagePair = createHairModel(config, async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), {
      referenceImage: "data:image/jpeg;base64,cmVm", sceneImage: "data:image/jpeg;base64,c2NlbmU=",
    });
    return Response.json({ quantity: 1, visibility: "full", occluded: false, score: 6 });
  });
  const compared = await imagePair.analyze({ check: "hair", itemId: "tv", reference: Buffer.from("ref"), scene: Buffer.from("scene") }, signal);
  assert.equal(interpretHairResult(compared, "tv").verdict, "present");
  assert.equal(interpretHairResult(compared, "tv").score, 6);
  const matchingUrl = "https://vision.example.test/v1/compare-setup";
  const matchInput = { check: "match" as const, itemId: "tv", reference: Buffer.from("ref"), scene: Buffer.from("scene") };
  await assert.rejects(imagePair.analyze(matchInput, signal), ModelNotConfigured);
  const matching = createHairModel({ ...config, HAIR_DEMO_MATCH_GATEWAY_URL: matchingUrl }, async (url, init) => {
    assert.equal(String(url), matchingUrl);
    assert.deepEqual(Object.keys(JSON.parse(String(init?.body))).sort(), ["referenceImage", "sceneImage"]);
    return Response.json({ matches: false, score: 8, observedValue: "现场少了遥控器" });
  });
  assert.deepEqual(interpretMatchResult(await matching.analyze(matchInput, signal)), {
    verdict: "mismatch", score: 8, maxScore: 10, passScore: 9, passed: false,
    observation: { observedValue: "现场少了遥控器" },
  });
  assert.equal(interpretMatchResult({ matches: null, score: 0 }).verdict, "uncertain");
  assert.throws(() => interpretMatchResult({ ...expected }), InvalidModelResult);
  const empty = createHairModel(config, async () => Response.json({ choices: [] }));
  await assert.rejects(empty.analyze({ check: "hair", itemId: hairItem, reference: Buffer.alloc(1), scene: Buffer.alloc(1) }, signal), InvalidModelResult);
  const oversized = createHairModel(config, async () => new Response("x".repeat(50 * 1024)));
  await assert.rejects(oversized.analyze({ check: "hair", itemId: hairItem, reference: Buffer.alloc(1), scene: Buffer.alloc(1) }, signal), InvalidModelResult);
});

test("uncertain observations remain distinct from negative results, timeouts and invalid observations", async t => {
  assert.equal(interpretHairResult({ ...expected, quantity: 0, score: 10 }).verdict, "absent");
  assert.equal(interpretHairResult({ ...expected, visibility: "partial", occluded: true }).verdict, "uncertain");
  assert.throws(() => interpretHairResult({ ...expected, unit: "簇" }), InvalidModelResult);
  let operation: HairModel["analyze"] = async () => ({ ...expected, quantity: -1 });
  const { origin, server } = await startHairDemo({
    mode: "fixture", version: "test", timeoutMs: 25, maxCalls: 10,
    analyze: (input, signal) => operation(input, signal),
  }, { host: "127.0.0.1", port: 0 });
  t.after(async () => { const closed = once(server, "close"); server.close(); await closed; });
  const bytes = new Uint8Array(await image("#ffffff"));
  const headers = { "Content-Type": "image/png", "X-Demo-Request": "1" };
  const upload = await fetch(origin + "/api/demo/reference", { method: "POST", headers, body: bytes });
  const { reference } = await upload.json();
  const send = () => fetch(origin + "/api/demo/analyze", {
    method: "POST", headers: { ...headers, "X-Demo-Reference": reference.id }, body: bytes,
  });
  const invalid = await send();
  assert.equal(invalid.status, 502);
  assert.equal((await invalid.json()).code, "DEMO_MODEL_RESULT_INVALID");
  operation = async (_input, signal) => delay(500, expected, { signal });
  const timedOut = await send();
  assert.equal(timedOut.status, 504);
  assert.equal((await timedOut.json()).code, "DEMO_MODEL_TIMEOUT");
  operation = async () => expected;
  assert.equal((await send()).status, 200);
});

test("case presets require a reference per item and only use photos from the selected item", async t => {
  const root = await mkdtemp(join(tmpdir(), "demo-case-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixtureBytes = await image("#d8ddea");
  await writeFile(join(root, "basin.png"), fixtureBytes);
  await writeFile(join(root, "tv.png"), await image("#423521"));
  await writeFile(join(root, "scene.png"), fixtureBytes);
  const caseConfig = join(root, "case.json");
  const save = (items: object[]) => writeFile(caseConfig, JSON.stringify({ title: "合成大床房", items }));
  await save([{ id: "tv", title: "电视", scene: "scene.png" }]);
  await assert.rejects(loadDemoCase(caseConfig), /HAIR_DEMO_CASE_CONFIG_INVALID/);
  await save([
    { id: "basin", title: "洗手盆", check: "hair", reference: "basin.png", scene: "scene.png" },
    { id: "tv", title: "电视", reference: "tv.png", scene: "scene.png" },
  ]);
  let captured: Parameters<HairModel["analyze"]>[0] | undefined;
  const { origin, server } = await startHairDemo({
    mode: "fixture", version: "test", timeoutMs: 1000, maxCalls: 10,
    async analyze(input) {
      captured = input;
      return input.check === "match" ? { matches: true, score: 9 } : { ...expected, itemId: input.itemId };
    },
  }, { host: "127.0.0.1", port: 0, caseConfig });
  t.after(async () => { const closed = once(server, "close"); server.close(); await closed; });
  const call = (item: string, path: string, options: RequestInit = {}) => fetch(origin + "/api/demo" + path, {
    ...options, headers: { "X-Demo-Request": "1", "X-Demo-Item": item, ...options.headers },
  });
  const basin = await (await call("basin", "/state")).json();
  assert.equal(basin.items.length, 2);
  assert.ok(basin.items.every((item: { hasReference: boolean }) => item.hasReference));
  assert.deepEqual(basin.items.map((item: { check: string }) => item.check), ["hair", "match"]);
  assert.equal((await call("tv", "/reference/" + basin.reference.id)).status, 404);

  const tv = await (await call("tv", "/state")).json();
  assert.equal(tv.referenceSource, "preset");
  const ref = await call("tv", "/reference/" + tv.reference.id);
  const scene = await call("tv", "/case-scene");
  assert.equal(scene.headers.get("Content-Type"), "image/jpeg");
  const sceneBytes = new Uint8Array(await scene.arrayBuffer());
  const send = (reference: string) => call("tv", "/analyze", { method: "POST", body: sceneBytes,
    headers: { "Content-Type": "image/jpeg", "X-Demo-Reference": reference } });
  assert.equal((await send("none")).status, 409);
  assert.equal((await send(basin.reference.id)).status, 409);
  assert.equal(captured, undefined);
  const result = await (await send(tv.reference.id)).json();
  assert.equal(result.check, "match");
  assert.equal(result.verdict, "match");
  assert.equal(result.score, 9);
  assert.equal(result.passed, true);
  assert.equal(result.observation.quantity, undefined);
  assert.equal(captured!.check, "match");
  assert.equal(captured!.itemId, "tv");
  assert.deepEqual(captured!.reference, Buffer.from(await ref.arrayBuffer()));
  assert.deepEqual(captured!.scene, Buffer.from(sceneBytes));
});

test("dual comparison shares the prepared images, runs both providers concurrently and keeps a partial result", { timeout: 5000 }, async t => {
  const observed = new Map<string, Parameters<HairModel["analyze"]>[0]>();
  const bothStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const capture = async (name: string, input: Parameters<HairModel["analyze"]>[0]) => {
    observed.set(name, input);
    if (observed.size === 2) bothStarted.resolve();
    await release.promise;
  };
  const doubao: HairModel = {
    mode: "gateway", provider: "doubao", version: "豆包替身", timeoutMs: 1000, maxCalls: 1,
    async analyze(input) { await capture("doubao", input); throw new InvalidModelResult(); },
  };
  const foldx: HairModel = {
    mode: "fixture", provider: "foldx", version: "Fold-X 替身", timeoutMs: 1000, maxCalls: 2,
    async analyze(input) { await capture("foldx", input); return { ...expected, itemId: input.itemId }; },
  };
  const { origin, server } = await startHairDemo(doubao, {
    host: "127.0.0.1", port: 0, foldx: { model: foldx, credentials: {} },
  });
  t.after(async () => { release.resolve(); const closed = once(server, "close"); server.close(); await closed; });
  const api = (path: string, options: RequestInit = {}) => fetch(origin + "/api/demo" + path, {
    ...options, headers: { "X-Demo-Request": "1", ...options.headers },
  });
  const sample = new Uint8Array(await image("#d8ddea"));
  const scene = new Uint8Array(await image("#423521"));
  const { reference } = await (await api("/reference", { method: "POST", body: sample,
    headers: { "Content-Type": "image/png" } })).json();
  const state = await (await api("/state")).json();
  assert.equal(state.comparison.enabled, true);
  assert.equal(state.comparison.foldxMode, "fixture");
  const send = (id: string) => api("/analyze", { method: "POST", body: scene, headers: {
    "Content-Type": "image/png", "X-Demo-Reference": id, "X-Demo-Compare": "1",
  } });
  assert.equal((await send("changed")).status, 409);
  assert.equal(observed.size, 0);
  const first = send(reference.id);
  await Promise.race([bothStarted.promise, delay(1000).then(() => assert.fail("both adapters must start"))]);
  release.resolve();
  const response = await first;
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.foldx.result.mode, "fixture");
  assert.equal(result.foldx.result.score, 0);
  assert.equal(result.foldx.result.requestId, response.headers.get("X-Request-Id"));
  assert.equal(result.comparison.code, "DEMO_MODEL_RESULT_INVALID");
  assert.equal(result.comparison.requestId, result.foldx.result.requestId);
  assert.deepEqual(observed.get("doubao"), observed.get("foldx"));
  const next = await (await send(reference.id)).json();
  assert.equal(next.foldx.ok, true);
  assert.equal(next.comparison.code, "DEMO_MODEL_BUDGET");
});

test("dual comparison does not send an unapproved case to Doubao", async t => {
  const root = await mkdtemp(join(tmpdir(), "demo-dual-case-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const photo = await image("#d8ddea");
  await writeFile(join(root, "scene.png"), photo);
  const caseConfig = join(root, "case.json");
  await writeFile(caseConfig, JSON.stringify({ title: "合成案例", items: [
    { id: "bed", title: "床品", check: "hair", reference: "scene.png" },
  ] }));
  let called = 0;
  const doubao: HairModel = {
    mode: "gateway", provider: "doubao", version: "豆包替身", timeoutMs: 1000, maxCalls: 2,
    async analyze() { called++; },
  };
  const foldx = { ...doubao, provider: "foldx" as const };
  const { server, origin } = await startHairDemo(doubao, {
    host: "127.0.0.1", port: 0, caseConfig, foldx: { model: foldx, credentials: {}, casePhotosApproved: true },
  });
  t.after(async () => { const closed = once(server, "close"); server.close(); await closed; });
  const headers = { "X-Demo-Request": "1" };
  const state = await (await fetch(origin + "/api/demo/state", { headers })).json();
  assert.equal(state.comparison.enabled, false);
  assert.equal(state.comparison.caseBlocked, true);
  assert.equal(state.comparison.foldxBlocked, false);
  const denied = await fetch(origin + "/api/demo/analyze", { method: "POST", body: new Uint8Array(photo), headers: {
    ...headers, "Content-Type": "image/png", "X-Demo-Reference": state.reference.id, "X-Demo-Compare": "1",
  } });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "DEMO_COMPARISON_CASE_PHOTOS");
  assert.equal(called, 0);
});

test("DeepSeek probe sends distinct synthetic JPEGs through the official contract and never returns the key", async t => {
  const credentials: { apiKey?: string } = {};
  let wireCalls = 0;
  let pair: string[] = [];
  const deepseek = createDeepSeekModel(credentials, undefined, async (url, init) => {
    wireCalls++;
    assert.equal(String(url), "https://api.deepseek.com/chat/completions");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer local-test-key");
    assert.equal(init?.redirect, "error");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "deepseek-flash");
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.deepEqual(body.messages[1].content.map((part: {type: string}) => part.type), ["text", "image_url", "image_url"]);
    pair = body.messages[1].content.slice(1).map((part: {image_url: {url: string}}) => part.image_url.url);
    assert.notEqual(pair[0], pair[1]);
    assert.ok(pair.every(value => value.startsWith("data:image/jpeg;base64,")));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: false, score: 8, observedValue: "少一个色块" }) } }] });
  });
  const foldx: HairModel = {
    mode: "gateway", provider: "foldx-compare", version: "Fold-X 测试", maxCalls: 30, timeoutMs: 1000,
    async analyze(input) {
      assert.deepEqual([input.reference, input.scene].map(photo => "data:image/jpeg;base64," + photo.toString("base64")), pair);
      return { matches: false, score: 0 };
    },
  };
  const { origin, server } = await startHairDemo(createHairModel({}), {
    host: "127.0.0.1", port: 0, deepseek: { model: deepseek, credentials, casePhotosApproved: false },
    foldx: { compare: foldx, credentials: { imageKey: "foldx-fixture" } },
  });
  t.after(async () => { const closed = once(server, "close"); server.close(); await closed; });
  const api = (path: string, method: string, body?: string) => fetch(origin + "/api/demo" + path, {
    method, body, headers: { "X-Demo-Request": "1", ...(body && { "Content-Type": "application/json" }) },
  });
  const initial = await (await api("/deepseek-probe", "POST")).json();
  assert.equal(initial.comparison.code, "DEMO_DEEPSEEK_KEY_REQUIRED");
  assert.equal(initial.foldx, null);
  assert.equal(wireCalls, 0);

  assert.equal((await api("/deepseek-credentials", "PUT", JSON.stringify({ apiKey: "invalid key" }))).status, 400);
  const saved = await (await api("/deepseek-credentials", "PUT", JSON.stringify({ apiKey: "local-test-key" }))).json();
  assert.deepEqual(saved, { hasKey: true });
  const state = await (await api("/state", "GET")).json();
  assert.deepEqual(state.deepseek, { hasKey: true, caseBlocked: false, model: "deepseek-flash" });

  const response = await api("/deepseek-probe", "POST");
  const tested = await response.json();
  assert.equal(tested.expected, "mismatch");
  assert.equal(tested.comparison.result.verdict, "mismatch");
  assert.equal(tested.comparison.result.score, 8);
  assert.equal(tested.comparison.result.passed, false);
  assert.equal(tested.foldx.result.requestId, tested.comparison.result.requestId);
  assert.equal(wireCalls, 1);
  assert.deepEqual(await (await api("/deepseek-credentials", "DELETE")).json(), { hasKey: false });
});

test("both checks pass at 9 and above, reject invalid scores, and grade an unconfirmed photo at zero", () => {
  for (const points of [8, 9, 10]) {
    const match = interpretMatchResult({ matches: true, score: points, passed: points < 9 });
    const hair = interpretHairResult({ ...expected, quantity: 0, score: points, passed: points < 9 });
    for (const result of [match, hair]) {
      assert.equal(result.score, points);
      assert.equal(result.passScore, 9);
      assert.equal(result.maxScore, 10);
      assert.equal(result.passed, points >= 9);
    }
  }
  for (const score of [undefined, "9", -1, 8.5, 11]) {
    assert.throws(() => interpretMatchResult({ matches: true, score }), InvalidModelResult);
    assert.throws(() => interpretHairResult({ ...expected, score }), InvalidModelResult);
  }
  const match = interpretMatchResult({ matches: null, score: 10 });
  const hair = interpretHairResult({ ...expected, visibility: "partial", score: 10 });
  for (const result of [match, hair]) {
    assert.equal(result.verdict, "uncertain");
    assert.equal(result.score, 0);
    assert.equal(result.passed, false);
  }
  assert.equal(hair.observation.score, 0);
});
