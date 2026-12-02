import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import { pathToFileURL } from "node:url";
import { AuthError } from "./request-error.ts";
import { readBody } from "./read-body.ts";
import { hasNamedOrEncodedBody, prepareModelJpeg } from "./still-image.ts";
import { createDeepSeekModel, createHairModel, DeepSeekError, interpretHairResult, interpretMatchResult, InvalidModelResult, ModelNotConfigured, type DeepSeekCredentials, type HairModel } from "./model.ts";

import { canEditStandards, defaultItem, loadDemoCase, maxUpload, saveDemoStandards, standardsVersion,
  type CaseItem, type DemoPhoto } from "./case.ts";
import { configuredFoldx, FoldxError, type FoldxCredentials } from "./foldx.ts";
import { createFoldxComparison, syntheticComparePair, type FoldxComparison } from "./foldx-compare.ts";
const staticPages = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/demo.css", ["demo.css", "text/css; charset=utf-8"]],
  ["/demo.js", ["demo.js", "text/javascript; charset=utf-8"]],
]);

async function prepareImage(req: IncomingMessage) {
  const kind = req.headers["content-type"];
  if ((kind !== "image/jpeg" && kind !== "image/png") || hasNamedOrEncodedBody(req)) {
    throw new AuthError(415, "DEMO_PHOTO_FORMAT", "请选择 JPEG 或 PNG 照片。");
  }
  const input = await readBody(req, maxUpload);
  try {
    return await prepareModelJpeg(input, kind === "image/png" ? "png" : "jpeg");
  } catch {
    throw new AuthError(422, "DEMO_PHOTO_INVALID", "无法读取照片。请用 JPEG 或 PNG 重拍，最高 2,000 万像素。");
  }
}

function digest(text: string) {
  return createHash("sha256").update(text).digest();
}

function stateJson(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function describePhoto(photo: DemoPhoto | undefined) {
  return photo ? { id: photo.id, width: photo.width, height: photo.height } : null;
}

function credentialStatus(credentials: FoldxCredentials) {
  return { hasToken: Boolean(credentials.token), hasImageKey: Boolean(credentials.imageKey) };
}

function readCredentialUpdate(body: Buffer): FoldxCredentials {
  const invalid = () => new AuthError(400, "DEMO_FOLDX_CREDENTIALS_INVALID", "请填写有效的 API Token 或图像 Key。");
  let raw: unknown;
  try {
    raw = JSON.parse(body.toString("utf8"));
  } catch {
    throw invalid();
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const fields = Object.entries(raw);
  const update: FoldxCredentials = {};
  if (!fields.length) throw invalid();
  for (const [name, value] of fields) {
    if ((name !== "token" && name !== "imageKey") || typeof value !== "string" ||
        !/^[!-~]{1,2048}$/.test(value.trim())) throw invalid();
    update[name] = value.trim();
  }
  return update;
}

function readDeepSeekKey(body: Buffer) {
  const invalid = () => new AuthError(400, "DEMO_DEEPSEEK_KEY_INVALID", "请填写有效的 DeepSeek API Key。");
  let value: unknown;
  try { value = JSON.parse(body.toString("utf8"))?.apiKey; } catch { throw invalid(); }
  if (typeof value !== "string" || !/^[!-~]{1,2048}$/.test(value.trim())) throw invalid();
  return value.trim();
}

const deepseekErrors = {
  KEY_REQUIRED: [503, "请先保存 DeepSeek API Key。"],
  AUTH: [502, "DeepSeek 拒绝了 API Key，请核对后重试。"],
  BALANCE: [429, "DeepSeek 余额不足。"],
  RATE_LIMIT: [429, "DeepSeek 请求达到限额，请稍后重试。"],
  UNAVAILABLE: [502, "DeepSeek 暂无法完成图片识别。"],
} as const;

const foldxErrors: Record<string, [number, string]> = {
  DEMO_FOLDX_COMPARE_KEY_REQUIRED: [503, "请在 Fold-X API 凭证填写图像 Key。"],
  DEMO_FOLDX_COMPARE_KEY_OR_QUOTA: [429, "Fold-X 图像 Key 不可用或额度不足。"],
  DEMO_FOLDX_COMPARE_AUTH: [502, "Fold-X 拒绝了图像 Key，请核对后重试。"],
  DEMO_FOLDX_COMPARE_IMAGE_INVALID: [422, "对比接口不接受当前图片。请使用 JPEG 或 PNG，单张不超过 5 MiB。"],
  DEMO_FOLDX_COMPARE_UNAVAILABLE: [502, "Fold-X 对比接口暂不可用。"],
  DEMO_FOLDX_CREDENTIALS_REQUIRED: [503, "请在 Fold-X API 凭证中填写 API Token 和图像 Key。"],
  DEMO_FOLDX_AUTH: [502, "Fold-X 拒绝认证，请检查访问令牌和图像 Key。"],
  DEMO_FOLDX_BALANCE: [502, "Fold-X 图像 Key 余额不足。"],
  DEMO_FOLDX_SCAN_FAILED: [502, "Fold-X 回报检测失败，请核对服务和图像 Key。"],
  DEMO_FOLDX_RECEIPT_INVALID: [502, "Fold-X 返回的任务回执无效。"],
  DEMO_MODEL_BUDGET: [429, "本次 Demo 已达到 Fold-X 提交上限。"],
};

export async function startHairDemo(model: HairModel, options: { host: string; port: number; accessCode?: string; caseConfig?: string; doubaoCasePhotosApproved?: boolean; deepseek?: { model: HairModel; credentials: DeepSeekCredentials; casePhotosApproved: boolean }; foldx?: { model?: HairModel; compare?: HairModel; credentials: FoldxCredentials; casePhotosApproved?: boolean } }) {
  const { host, port, accessCode, caseConfig, doubaoCasePhotosApproved, deepseek, foldx } = options;
  const loopback = host === "127.0.0.1";
  if (!isIPv4(host) || host === "0.0.0.0" || !Number.isInteger(port) || port < 0 || port > 65535 ||
      (!loopback && (caseConfig || foldx || deepseek || model.mode !== "fixture" || !accessCode || accessCode.length < 16))) {
    throw new Error("HAIR_DEMO_LISTEN_CONFIG_INVALID");
  }
  const accessHash = accessCode ? digest(accessCode) : null;
  const assets = new Map(await Promise.all([...staticPages].map(async ([path, [file, type]]) =>
    [path, { type, bytes: await readFile(new URL("./public/" + file, import.meta.url)) }] as const)));
  const demoCase = caseConfig ? await loadDemoCase(caseConfig) : null;
  const items: CaseItem[] = demoCase?.items ?? [defaultItem];
  const overrides = new Map<string, DemoPhoto>();
  let busy = false;
  const calls = new Map<HairModel, number>();
  let origin = "";
  const server = createServer({ requestTimeout: 40_000, headersTimeout: 10_000 }, async (req, res) => {
    const requestId = randomUUID();
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    const fail = (status: number, code: string, message: string) => {
      req.resume();
      if (!res.destroyed) stateJson(res, { code, message, requestId }, status);
    };
    try {
      if (req.headers.host !== origin.slice("http://".length) || (req.headers.origin && req.headers.origin !== origin)) {
        return fail(403, "DEMO_ORIGIN_DENIED", "请通过启动时显示的本地地址访问。");
      }
      const path = req.url;
      const asset = path && req.method === "GET" ? assets.get(path) : undefined;
      if (asset) {
        res.writeHead(200, { "Content-Type": asset.type });
        return res.end(asset.bytes);
      }
      if (typeof req.headers["x-demo-request"] !== "string" || req.headers["x-demo-request"] !== "1") {
        return fail(403, "DEMO_ORIGIN_DENIED", "请通过 Demo 页面操作。");
      }
      const code = req.headers["x-demo-access"];
      if (accessHash && (typeof code !== "string" || !timingSafeEqual(accessHash, digest(code)))) {
        return fail(401, "DEMO_ACCESS_DENIED", "请输入正确的本地访问码。");
      }
      if (path === "/api/demo/foldx-credentials" && foldx) {
        const { credentials } = foldx;
        if (req.method === "GET") return stateJson(res, credentialStatus(credentials));
        if (req.method === "PUT") {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
            return fail(415, "DEMO_FOLDX_CREDENTIALS_INVALID", "请通过凭证表单提交。");
          }
          const update = readCredentialUpdate(await readBody(req, 8192));
          Object.assign(credentials, update);
          return stateJson(res, credentialStatus(credentials));
        }
        if (req.method === "DELETE") {
          delete credentials.token;
          delete credentials.imageKey;
          return stateJson(res, credentialStatus(credentials));
        }
      }
      if (path === "/api/demo/deepseek-credentials" && deepseek) {
        const { credentials } = deepseek;
        const status = () => ({ hasKey: Boolean(credentials.apiKey) });
        if (req.method === "GET") return stateJson(res, status());
        if (req.method === "PUT") {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
            return fail(415, "DEMO_DEEPSEEK_KEY_INVALID", "请通过 DeepSeek 凭证表单提交。");
          }
          credentials.apiKey = readDeepSeekKey(await readBody(req, 4096));
          return stateJson(res, status());
        }
        if (req.method === "DELETE") {
          delete credentials.apiKey;
          return stateJson(res, status());
        }
      }
      const itemId = req.headers["x-demo-item"] ?? items[0].id;
      const item = items.find(entry => entry.id === itemId);
      if (!item) return fail(404, "DEMO_ITEM_NOT_FOUND", "请选择已配置的检查项。");
      if (path === "/api/demo/standards" && req.method === "PUT") {
        if (!caseConfig || !canEditStandards(item)) return fail(404, "DEMO_STANDARDS_NOT_FOUND", "该项没有可编辑的检查标准。");
        if (busy) return fail(409, "DEMO_BUSY", "当前有操作正在处理，请稍后保存。");
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
          return fail(415, "DEMO_STANDARDS_INVALID", "请通过页面保存检查标准。");
        }
        busy = true;
        try {
          const body = await readBody(req, 32 * 1024);
          let values: unknown;
          try {
            values = JSON.parse(body.toString("utf8"));
          } catch {
            return fail(400, "DEMO_STANDARDS_INVALID", "检查标准的保存格式有误。");
          }
          const updated = await saveDemoStandards(caseConfig, item, req.headers["x-demo-standards-version"], values);
          Object.assign(item, updated);
          return stateJson(res, { ...updated, standardsVersion: standardsVersion(item) });
        } finally {
          busy = false;
        }
      }
      const foldxProbe = req.method === "POST" && path === "/api/demo/foldx-compare-probe";
      if (foldxProbe && !foldx?.compare) return fail(404, "DEMO_NOT_FOUND", "当前未启用参考图对比接口。");
      const deepseekProbe = req.method === "POST" && path === "/api/demo/deepseek-probe";
      if (deepseekProbe && !deepseek) return fail(404, "DEMO_NOT_FOUND", "当前未启用 DeepSeek 接口。");
      const probe = foldxProbe || deepseekProbe;
      const check = probe ? "match" : item.check;
      const foldxModel = check === "hair" ? foldx?.model : foldx?.compare;
      const selectedModel = foldxModel ?? model;
      const comparisonModel = deepseek?.model ?? (model.provider === "doubao" ? model : undefined);
      const comparisonReady = Boolean(deepseek ? deepseek.credentials.apiKey : comparisonModel);
      const comparisonBlocked = Boolean(demoCase && !(deepseek ? deepseek.casePhotosApproved : doubaoCasePhotosApproved));
      const foldxBlocked = Boolean(demoCase && foldxModel?.mode === "gateway" && !foldx?.casePhotosApproved);
      const override = overrides.get(item.id);
      const sample = override ?? item.reference;
      const source = override ? "manual" : item.reference ? "preset" : null;
      if (req.method === "GET" && path === "/api/demo/state") {
        return stateJson(res, { mode: selectedModel.mode, model: selectedModel.version, provider: selectedModel.provider, foldxMode: foldx?.model?.mode, foldxCompareEnabled: Boolean(foldx?.compare), foldxCompareCaseProtected: Boolean(demoCase && foldx?.compare && !foldx.casePhotosApproved),
          comparison: foldxModel ? { enabled: comparisonReady && !comparisonBlocked && !foldxBlocked,
            ready: comparisonReady, caseBlocked: comparisonBlocked, foldxBlocked, provider: comparisonModel?.provider,
            foldxMode: foldxModel.mode } : null,
          deepseek: deepseek && { hasKey: comparisonReady, caseBlocked: comparisonBlocked, model: deepseek.model.version },
          foldxCredentials: foldx && credentialStatus(foldx.credentials), caseTitle: demoCase?.title ?? null,
          items: items.map(item => ({
            id: item.id, title: item.title, check: item.check, criteria: item.criteria, manualReview: item.manualReview,
            standardsVersion: demoCase && canEditStandards(item) ? standardsVersion(item) : undefined,
            hasReference: !!item.reference, hasScene: !!item.scene,
          })), reference: describePhoto(sample), referenceSource: source });
      }
      const image = req.method === "GET" && (path === "/api/demo/case-scene" ? item.scene
        : sample && path === "/api/demo/reference/" + sample.id ? sample : undefined);
      if (image) {
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        return res.end(image.data);
      }
      const upload = req.method === "POST" && path === "/api/demo/reference";
      const analyze = probe || (req.method === "POST" && path === "/api/demo/analyze");
      const clear = req.method === "DELETE" && path === "/api/demo/reference";
      const paired = analyze && !probe && req.headers["x-demo-compare"] === "1";
      if (!upload && !analyze && !clear) return fail(404, "DEMO_NOT_FOUND", "该 Demo 路径不存在。");
      if (busy) return fail(409, "DEMO_BUSY", "另一个拍照请求正在处理，请稍后重试。");
      if (analyze && !probe && foldxBlocked && (paired || selectedModel.provider === "foldx-compare")) {
        return fail(403, "DEMO_FOLDX_COMPARE_CASE_PHOTOS", "当前案例照片未开启对外送检。可先在凭证区用合成图实测。");
      }
      if (paired && (!foldxModel || !comparisonModel || !comparisonReady)) {
        return fail(503, "DEMO_MODEL_NOT_CONFIGURED", "请先配置对照模型和当前项的 Fold-X 接口。");
      }
      if (paired && comparisonBlocked) {
        return fail(403, "DEMO_COMPARISON_CASE_PHOTOS", "该案例尚未开启所选对照模型的送检授权。");
      }
      if (analyze && !probe && selectedModel.provider === "doubao" && demoCase && !doubaoCasePhotosApproved) {
        return fail(403, "DEMO_DOUBAO_CASE_PHOTOS", "该案例尚未开启豆包送检授权。");
      }
      if (analyze && !probe && !sample) return fail(409, "DEMO_REFERENCE_REQUIRED", "请先上传当前检查项的标准样片。");
      if (analyze && !probe && req.headers["x-demo-reference"] !== sample?.id) {
        return fail(409, "DEMO_REFERENCE_CHANGED", "检查项的标准样片已变更，请刷新后重试。");
      }
      const expectedStandards = req.headers["x-demo-standards-version"];
      if (analyze && !probe && expectedStandards !== undefined && expectedStandards !== standardsVersion(item)) {
        return fail(409, "DEMO_STANDARDS_CHANGED", "该项已使用其他标准，请查看更新后的标准再识别。");
      }
      if (analyze && !paired && !deepseekProbe && (calls.get(selectedModel) ?? 0) >= selectedModel.maxCalls) {
        return fail(429, "DEMO_MODEL_BUDGET", "本次 Demo 已达到模型调用上限。");
      }
      if (clear) {
        overrides.delete(item.id);
        return stateJson(res, { reference: describePhoto(item.reference), referenceSource: item.reference ? "preset" : null });
      }
      busy = true;
      try {
        const synthetic = probe ? await syntheticComparePair(deepseekProbe) : undefined;
        const prepared = synthetic ? { data: synthetic.photo, info: synthetic } : await prepareImage(req);
        if (upload) {
          const photo = { id: randomUUID(), data: prepared.data, width: prepared.info.width, height: prepared.info.height };
          overrides.set(item.id, photo);
          return stateJson(res, { reference: describePhoto(photo), referenceSource: "manual" }, 201);
        }
        const reference = synthetic ? { id: "synthetic", data: synthetic.reference } : sample;
        if (!reference || res.destroyed) return;
        const disconnected = new AbortController();
        res.on("close", () => disconnected.abort());
        const inferenceItemId = probe ? "synthetic" : item.id;
        const referenceId = reference.id;
        const input = { itemId: inferenceItemId, check, reference: reference.data, scene: prepared.data,
          dimensions: { width: prepared.info.width, height: prepared.info.height }, criteria: probe ? undefined : item.criteria };
        async function infer(adapter: HairModel) {
          const failure = (status: number, code: string, message: string) => ({ ok: false as const,
            status, code, message, requestId, model: adapter.version, mode: adapter.mode, provider: adapter.provider });
          const used = calls.get(adapter) ?? 0;
          if (used >= adapter.maxCalls) return failure(429, "DEMO_MODEL_BUDGET", "本次 Demo 已达到模型调用上限。");
          const timeout = AbortSignal.timeout(adapter.timeoutMs);
          calls.set(adapter, used + 1);
          const began = performance.now();
          try {
            const raw = await adapter.analyze(input, AbortSignal.any([timeout, disconnected.signal]));
            timeout.throwIfAborted();
            const interpreted = check === "hair" ? interpretHairResult(raw, inferenceItemId) : interpretMatchResult(raw);
            return { ok: true as const, result: { ...interpreted, itemId: inferenceItemId, check, referenceId,
              model: adapter.version, provider: adapter.provider, mode: adapter.mode,
              providerJobId: adapter.provider === "foldx" ? (raw as {providerJobId: string}).providerJobId : undefined,
              providerComparison: adapter.provider === "foldx-compare" ? (raw as {providerComparison: FoldxComparison}).providerComparison : undefined,
              inferenceMs: Math.round(performance.now() - began), requestId } };
          } catch (error) {
            if (timeout.aborted && adapter.provider === "foldx") {
              return failure(504, "DEMO_FOLDX_PENDING", "仍未收到 Fold-X 回调。用同一张现场照重试可继续等候。");
            }
            if (timeout.aborted) return failure(504, "DEMO_MODEL_TIMEOUT", "模型响应超时，可以重新识别。");
            if (error instanceof DeepSeekError) {
              if (error.code === "KEY_REQUIRED") calls.set(adapter, used);
              const [status, message] = deepseekErrors[error.code];
              return failure(status, "DEMO_DEEPSEEK_" + error.code, message);
            }
            if (error instanceof FoldxError) {
              if (["DEMO_FOLDX_COMPARE_KEY_REQUIRED", "DEMO_FOLDX_COMPARE_IMAGE_INVALID"].includes(error.code)) calls.set(adapter, used);
              const known = foldxErrors[error.code];
              if (known) return failure(known[0], error.code, known[1]);
            }
            if (error instanceof ModelNotConfigured) {
              calls.set(adapter, used);
              return failure(503, "DEMO_MODEL_NOT_CONFIGURED", "当前检查类型还未配置模型接口。");
            }
            if (error instanceof InvalidModelResult) {
              return failure(502, "DEMO_MODEL_RESULT_INVALID", "模型返回的字段不符合识别约定。");
            }
            return failure(502, "DEMO_MODEL_UNAVAILABLE", "模型暂不可用，请检查网关配置或稍后重试。");
          }
        }
        if (deepseekProbe && deepseek) {
          const [comparison, foldxResult] = await Promise.all([infer(deepseek.model),
            deepseek.credentials.apiKey && foldx?.compare && foldx.credentials.imageKey ? infer(foldx.compare) : null]);
          if (!res.destroyed) return stateJson(res, { comparison, foldx: foldxResult, expected: "mismatch" });
          return;
        }
        if (paired && comparisonModel) {
          const [foldxResult, comparison] = await Promise.all([infer(selectedModel), infer(comparisonModel)]);
          if (!res.destroyed) return stateJson(res, { foldx: foldxResult, comparison });
          return;
        }
        const output = await infer(selectedModel);
        if (res.destroyed) return;
        return output.ok ? stateJson(res, output.result) : fail(output.status, output.code, output.message);
      } finally {
        busy = false;
      }
    } catch (error) {
      if (error instanceof AuthError) return fail(error.status, error.code, error.message);
      return fail(500, "DEMO_UNAVAILABLE", "Demo 暂时无法完成请求。");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("HAIR_DEMO_LISTEN_FAILED"));
      origin = "http://" + host + ":" + address.port;
      resolve();
    });
  });
  return { server, origin };
}

async function launch(env: NodeJS.ProcessEnv) {
  const model = createHairModel(env);
  const host = env.HAIR_DEMO_HOST ?? "127.0.0.1";
  const gateway = env.HAIR_DEMO_DEEPSEEK_GATEWAY_URL;
  const deepseekCredentials: DeepSeekCredentials = { apiKey: env.HAIR_DEMO_DEEPSEEK_API_KEY?.trim() };
  const deepseek = host === "127.0.0.1" ? {
    model: createDeepSeekModel(deepseekCredentials, gateway),
    credentials: deepseekCredentials,
    casePhotosApproved: Boolean(gateway && URL.parse(gateway)?.hostname !== "api.deepseek.com" &&
      env.HAIR_DEMO_DEEPSEEK_SEND_CASE_PHOTOS === "1"),
  } : undefined;
  const credentials: FoldxCredentials = { imageKey: env.HAIR_DEMO_FOLDX_IMAGE_KEY?.trim() };
  const foldx = await configuredFoldx(env, credentials);
  try {
    const compareUrl = env.HAIR_DEMO_FOLDX_COMPARE_URL;
    const compare = compareUrl ? createFoldxComparison(compareUrl, credentials, Number(env.HAIR_DEMO_MAX_CALLS ?? "30")) : undefined;
    const integrations = foldx || compare
      ? { ...foldx, credentials, compare, casePhotosApproved: env.HAIR_DEMO_FOLDX_SEND_CASE_PHOTOS === "1" } : undefined;
    const demo = await startHairDemo(model, {
      host, deepseek,
      port: Number(env.HAIR_DEMO_PORT ?? "5186"),
      accessCode: env.HAIR_DEMO_ACCESS_CODE,
      caseConfig: env.HAIR_DEMO_CASE_CONFIG,
      doubaoCasePhotosApproved: env.HAIR_DEMO_DOUBAO_SEND_CASE_PHOTOS === "1",
      foldx: integrations,
    });
    if (foldx) demo.server.once("close", () => foldx.server.close());
    return demo;
  } catch (error) {
    foldx?.server.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  launch(process.env).then(({ origin }) => console.info("客房照片对比 Demo " + origin)).catch(() => {
    console.error("HAIR_DEMO_START_FAILED");
    process.exitCode = 1;
  });
}
