import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFoldxComparison, syntheticComparePair } from "../src/foldx-compare.ts";
import { FoldxError, type FoldxCredentials } from "../src/foldx.ts";
import { createHairModel, interpretMatchResult, InvalidModelResult } from "../src/model.ts";
import { loadDemoCase } from "../src/case.ts";
import { startHairDemo } from "../src/server.ts";

const endpoint = "https://foldx.example.test/v1/image/compare";

test("Fold-X sync comparison uses both image bytes and the image Key, separating confidence from inspection grade", async () => {
  const credentials: FoldxCredentials = { token: "unused-hair-token" };
  let response: unknown = { score: 0.72, threshold: 0.65, threshold_match: true };
  const model = createFoldxComparison(endpoint, credentials, 3, async (input, init) => {
    assert.equal(String(input), endpoint);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer comparison-test-key");
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(body).sort(), ["comparison_image_base64", "question", "reference_image_base64"]);
    assert.equal(body.reference_image_base64, Buffer.from("reference").toString("base64"));
    assert.equal(body.comparison_image_base64, Buffer.from("scene").toString("base64"));
    assert.match(body.question, /参考图.*待检图/);
    return Response.json(response);
  });
  const run = () => model.analyze({ itemId: "test", check: "match", reference: Buffer.from("reference"), scene: Buffer.from("scene") },
    AbortSignal.timeout(1_000));
  await assert.rejects(run(), (error: unknown) => error instanceof FoldxError && error.code === "DEMO_FOLDX_COMPARE_KEY_REQUIRED");
  credentials.imageKey = "comparison-test-key";
  const result = await run() as { providerComparison: unknown };
  assert.deepEqual(result.providerComparison, { confidence: 0.72, threshold: 0.65 });
  assert.equal(interpretMatchResult(result).score, 10);
  assert.equal(interpretMatchResult(result).passed, true);

  response = { score: 0.64, threshold: 0.65, threshold_match: false };
  const missed = interpretMatchResult(await run());
  assert.equal(missed.score, 0);
  assert.equal(missed.passed, false);
  response = { score: 1.2, threshold: 0.65, threshold_match: true };
  await assert.rejects(run(), InvalidModelResult);
});

test("configured Fold-X standards match subresults by ID and require every visual standard", async () => {
  const criteria = [{ id: "water", description: "四瓶矿泉水以 2×2 摆放。" },
    { id: "kettle", description: "烧水壶壶盖闭合。" }];
  const answer = (id: string, score: number, matched: boolean) => ({
    id, score, threshold: 0.65, threshold_match: matched,
  });
  let results = [answer("kettle", 0.57, false), answer("water", 0.87, true)];
  const model = createFoldxComparison(endpoint, { imageKey: "comparison-test-key" }, 3, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.question, undefined);
    assert.deepEqual(body.questions.map((question: { id: string }) => question.id), ["water", "kettle"]);
    assert.match(body.questions[0].description, /现场照.*四瓶矿泉水.*2×2/);
    return Response.json({ answers: results });
  });
  const run = () => model.analyze({ itemId: "test", check: "match", criteria,
    reference: Buffer.from("reference"), scene: Buffer.from("scene") }, AbortSignal.timeout(1_000));
  const partial = await run() as { providerComparison: unknown };
  assert.equal(interpretMatchResult(partial).score, 0);
  assert.deepEqual(partial.providerComparison, { confidence: 0.57, threshold: 0.65, checks: [
    { ...criteria[0], confidence: 0.87, threshold: 0.65, matches: true },
    { ...criteria[1], confidence: 0.57, threshold: 0.65, matches: false },
  ] });
  results = [answer("water", 0.87, true), answer("kettle", 0.9, true)];
  assert.equal(interpretMatchResult(await run()).passed, true);
  results = [answer("water", 0.87, true), answer("water", 0.9, true)];
  await assert.rejects(run(), InvalidModelResult);
});

test("case data uses the correct provider, protecting case photos while allowing real-mode synthetic probes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "foldx-compare-case-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { photo } = await syntheticComparePair();
  const caseConfig = join(dir, "case.json");
  await writeFile(join(dir, "reference.jpg"), photo);
  await writeFile(caseConfig, JSON.stringify({ title: "合成案例", items: [
    { id: "tv", title: "电视", check: "match", reference: "reference.jpg",
      criteria: [{ id: "screen", description: "欢迎画面清晰。" }], manualReview: "用遥控器检查其他频道。" },
    { id: "bed", title: "床品", check: "hair", reference: "reference.jpg" },
  ] }));
  const credentials = { imageKey: "comparison-test-key" };
  let sent = 0;
  const compare = createFoldxComparison(endpoint, credentials, 3, async (_url, init) => {
    sent++;
    const request = JSON.parse(String(init?.body));
    const finding = { score: 0.7, threshold: 0.65, threshold_match: true };
    if (!request.questions) return Response.json(finding);
    assert.equal(request.questions.length, 1);
    assert.match(request.questions[0].description, /欢迎画面清晰且时间可辨/);
    assert.doesNotMatch(request.questions[0].description, /遥控器/);
    return Response.json({ answers: [{ id: "screen", ...finding }] });
  });
  const fixture = createHairModel({});
  const start = async (casePhotosApproved: boolean) => {
    const demo = await startHairDemo(fixture, { host: "127.0.0.1", port: 0, caseConfig,
      foldx: { credentials, compare, casePhotosApproved } });
    t.after(async () => {
      const done = once(demo.server, "close");
      demo.server.close();
      await done;
    });
    return (path: string, init: RequestInit = {}, item = "tv") => fetch(demo.origin + "/api/demo/" + path, {
      ...init, headers: { "X-Demo-Request": "1", "X-Demo-Item": item, ...init.headers },
    });
  };
  const protectedDemo = await start(false);
  const state = await (await protectedDemo("state")).json();
  assert.equal(state.provider, "foldx-compare");
  assert.equal(state.foldxCompareCaseProtected, true);
  assert.equal((await protectedDemo("state", {}, "bed").then(res => res.json())).mode, "fixture");
  const analysis: RequestInit = { method: "POST", headers: { "Content-Type": "image/jpeg",
    "X-Demo-Reference": state.reference.id }, body: new Uint8Array(photo) };
  const blocked = await protectedDemo("analyze", analysis);
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, "DEMO_FOLDX_COMPARE_CASE_PHOTOS");
  assert.equal(sent, 0);

  const probe = await protectedDemo("foldx-compare-probe", { method: "POST" }, "bed");
  assert.equal(probe.status, 200);
  const simulatedPair = await probe.json();
  assert.equal(simulatedPair.mode, "gateway");
  assert.equal(simulatedPair.itemId, "synthetic");
  assert.equal(simulatedPair.passed, true);
  assert.equal(sent, 1);

  const approvedDemo = await start(true);
  const approved = await (await approvedDemo("state")).json();
  const item = approved.items[0];
  const edit = (descriptions: string[], version = item.standardsVersion) => approvedDemo("standards", {
    method: "PUT", headers: { "Content-Type": "application/json", "X-Demo-Standards-Version": version },
    body: JSON.stringify({ descriptions, manualReview: "用遥控器检查其他频道。" }),
  });
  assert.equal((await edit(["  "])).status, 400);
  assert.equal((await edit(["欢迎画面清晰且时间可辨。"], "stale")).status, 409);
  const savedResponse = await edit(["欢迎画面清晰且时间可辨。"]);
  assert.equal(savedResponse.status, 200);
  const saved = await savedResponse.json();
  assert.notEqual(saved.standardsVersion, item.standardsVersion);
  assert.equal((await edit(["旧页可能覆盖。"], item.standardsVersion)).status, 409);
  assert.equal((await loadDemoCase(caseConfig)).items[0].criteria?.[0].description, "欢迎画面清晰且时间可辨。");
  const persisted = JSON.parse(await readFile(caseConfig, "utf8"));
  assert.equal(persisted.items[0].reference, "reference.jpg");
  assert.equal(persisted.items[1].check, "hair");

  const grade = (version: string) => approvedDemo("analyze", {
    ...analysis, headers: { ...analysis.headers, "X-Demo-Reference": approved.reference.id,
      "X-Demo-Standards-Version": version },
  });
  assert.equal((await grade(item.standardsVersion)).status, 409);
  const compareCase = await grade(saved.standardsVersion);
  assert.equal(compareCase.status, 200);
  const graded = await compareCase.json();
  assert.equal(graded.itemId, "tv");
  assert.equal(graded.providerComparison.checks[0].id, "screen");
  assert.equal(approved.items[0].manualReview, "用遥控器检查其他频道。");
  assert.equal(sent, 2);
});
