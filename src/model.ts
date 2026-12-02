import { parseObservation } from "./model-observation.ts";
import { defaultItem, type Check, type Criterion } from "./case.ts";

export const hairItem = defaultItem.id;
const responseLimit = 48 * 1024;
const maxScore = 10;
const passScore = 9;

function assessmentPrompt(itemId: string, check: Check, criteria?: Criterion[]) {
  const rules = criteria?.length ? "\n逐项检查以下判定标准：\n" + criteria.map(rule => "- " + rule.description).join("\n") : "";
  if (check === "match") return `第一张为标准样片，第二张为现场照片。对比两图中可见的物品、数量和摆放是否一致。
拍摄角度或光线差异本身不算摆放差异。分数为 0 到 10 的整数，默认 10 分，仅对明确可见的问题扣分。画面不足以比较时 matches 为 null，score 为 0。
${rules}
仅返回 JSON：{"matches":true,"score":10,"observedValue":"一句话说明可见依据"}。`;
  return `对比同一检查项的两张照片。第一张为标准样片，第二张为现场照片。仅观察现场照片中的可见毛发。
只返回 JSON 对象：{"itemId":"${itemId}","observedValue":"简短说明","quantity":0,"unit":"根","visibility":"full","occluded":false,"score":10}。
无可见毛发时 quantity 为 0、score 为 10；有毛发时填数量、score 为 0。无法确认时 quantity 和 unit 为 null、visibility 为 partial 或 none、score 为 0。`;
}

export type HairModel = {
  mode: "fixture" | "gateway";
  version: string;
  timeoutMs: number;
  maxCalls: number;
  provider?: "deepseek" | "doubao" | "foldx" | "foldx-compare";
  analyze(input: { itemId: string; check: Check; reference: Buffer; scene: Buffer;
    dimensions?: { width: number; height: number }; criteria?: Criterion[] }, signal: AbortSignal): Promise<unknown>;
};

export class InvalidModelResult extends Error {}
export class ModelNotConfigured extends Error {}

export async function readGatewayJson(response: Response) {
  if (!response.body) throw new InvalidModelResult();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > responseLimit) {
      void reader.cancel().catch(() => {});
      throw new InvalidModelResult();
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidModelResult();
  }
}

async function readModelResponse(response: Response, legacy: boolean, itemId: string, check: Check) {
  const data = await readGatewayJson(response);
  try {
    if (!legacy) {
      if (check === "match") return data as unknown;
      const { quantity, visibility, occluded, score } = data;
      if (quantity === undefined || visibility === undefined || occluded === undefined) throw new InvalidModelResult();
      return { itemId, observedValue: quantity === null ? "模型无法给出确定数量" : "双图识别已返回数量",
        quantity, visibility, occluded, unit: quantity === null ? null : "根", score };
    }
    const content: unknown = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new InvalidModelResult();
    const clean = content.trim();
    const fenced = clean.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return JSON.parse(fenced?.[1] ?? clean) as unknown;
  } catch {
    throw new InvalidModelResult();
  }
}

function gatewayUrl(value: string | undefined) {
  if (!value) return;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("HAIR_DEMO_GATEWAY_CONFIG_INVALID");
  }
  return url;
}

export function createHairModel(env: NodeJS.ProcessEnv, send: typeof fetch = fetch): HairModel {
  const mode = env.HAIR_DEMO_MODEL_MODE ?? "fixture";
  if (mode === "fixture") {
    return {
      mode, version: "photo-pair-fixture-v3", timeoutMs: 1_000, maxCalls: Infinity,
      async analyze({ itemId, check }) {
        if (check === "match") return { matches: true, score: maxScore, observedValue: "本地固定演示结果" };
        return { itemId, observedValue: "本地固定演示结果", quantity: 1, unit: "根",
          visibility: "full", occluded: false, score: 0 };
      },
    };
  }
  const protocol = env.HAIR_DEMO_GATEWAY_PROTOCOL ?? "image-pair";
  const legacy = protocol === "chat-completions";
  const model = (env.HAIR_DEMO_MODEL_ID ?? (legacy ? "doubao-seed-2-0-pro-260215" : "image-pair")).trim();
  const key = env.HAIR_DEMO_API_KEY?.trim();
  const maxCalls = Number(env.HAIR_DEMO_MAX_CALLS ?? "30");
  const hairUrl = gatewayUrl(env.HAIR_DEMO_GATEWAY_URL);
  const matchUrl = gatewayUrl(env.HAIR_DEMO_MATCH_GATEWAY_URL) ?? (legacy ? hairUrl : undefined);
  if (mode !== "gateway" || (protocol !== "image-pair" && !legacy) || env.HAIR_DEMO_GATEWAY_APPROVED !== "1" ||
      !model || !key || (!hairUrl && !matchUrl) || !Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 100) {
    throw new Error("HAIR_DEMO_GATEWAY_CONFIG_INVALID");
  }
  const dataUrl = (image: Buffer) => "data:image/jpeg;base64," + image.toString("base64");
  const photo = (image: Buffer) => ({ type: "image_url", image_url: { url: dataUrl(image), detail: "high" } });
  return {
    mode, version: model, timeoutMs: 30_000, maxCalls, provider: legacy ? "doubao" : undefined,
    async analyze({ itemId, check, reference, scene, criteria }, signal) {
      const url = check === "match" ? matchUrl : hairUrl;
      if (!url) throw new ModelNotConfigured();
      const payload = legacy ? { model, temperature: 0.1, max_tokens: 512, messages: [
        { role: "system", content: assessmentPrompt(itemId, check, criteria) },
        { role: "user", content: [photo(reference), photo(scene)] },
      ] } : { referenceImage: dataUrl(reference), sceneImage: dataUrl(scene) };
      const response = await send(url, { method: "POST", signal, redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, body: JSON.stringify(payload),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error("HAIR_DEMO_GATEWAY_UNAVAILABLE");
      }
      return readModelResponse(response, legacy, itemId, check);
    },
  };
}

export type DeepSeekCredentials = { apiKey?: string };
export class DeepSeekError extends Error {
  readonly code: "KEY_REQUIRED" | "AUTH" | "BALANCE" | "RATE_LIMIT" | "UNAVAILABLE";

  constructor(code: DeepSeekError["code"]) {
    super(code);
    this.code = code;
  }
}

export function createDeepSeekModel(credentials: DeepSeekCredentials, endpoint?: string, send: typeof fetch = fetch): HairModel {
  const url = gatewayUrl(endpoint ?? "https://api.deepseek.com/chat/completions")!;
  const version = "deepseek-flash";
  const image = (bytes: Buffer) => ({ type: "image_url", image_url: {
    url: "data:image/jpeg;base64," + bytes.toString("base64"), detail: "high",
  } });
  return {
    provider: "deepseek", mode: "gateway", version, maxCalls: 30, timeoutMs: 45_000,
    async analyze({ itemId, check, reference, scene, criteria }, signal) {
      const key = credentials.apiKey;
      if (!key) throw new DeepSeekError("KEY_REQUIRED");
      const response = await send(url, {
        method: "POST", redirect: "error", signal, headers: {
          "Content-Type": "application/json", Authorization: "Bearer " + key,
        }, body: JSON.stringify({
          model: version, max_tokens: 512, thinking: { type: "disabled" }, response_format: { type: "json_object" },
          messages: [
            { role: "system", content: assessmentPrompt(itemId, check, criteria) },
            { role: "user", content: [
              { type: "text", text: "第一张为标准样片，第二张为现场照。按要求输出 JSON。" },
              image(reference), image(scene),
            ] },
          ],
        }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const code = response.status === 401 || response.status === 403 ? "AUTH"
          : response.status === 402 ? "BALANCE" : response.status === 429 ? "RATE_LIMIT" : "UNAVAILABLE";
        throw new DeepSeekError(code);
      }
      return readModelResponse(response, true, itemId, check);
    },
  };
}

function assessment(points: number, uncertain: boolean) {
  const score = uncertain ? 0 : points;
  return { score, maxScore, passScore, passed: score >= passScore };
}

export function interpretHairResult(raw: unknown, itemId: string = hairItem) {
  const result = parseObservation(raw, itemId, maxScore);
  if (!result || (result.quantity !== null && result.unit !== "根")) throw new InvalidModelResult();
  const verdict = result.visibility !== "full" || result.occluded || result.quantity === null
    ? "uncertain" : result.quantity > 0 ? "present" : "absent";
  const grading = assessment(result.score, verdict === "uncertain");
  return { verdict, ...grading, observation: { ...result, score: grading.score } };
}

export function interpretMatchResult(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InvalidModelResult();
  const { matches, score, observedValue = "" } = raw as Record<string, unknown>;
  if ((matches !== null && typeof matches !== "boolean") ||
      typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > maxScore) throw new InvalidModelResult();
  if (typeof observedValue !== "string" || !observedValue.isWellFormed() ||
      observedValue.length > 160 || /[\u0000-\u001f\u007f]/.test(observedValue)) throw new InvalidModelResult();
  return { verdict: matches === null ? "uncertain" : matches ? "match" : "mismatch",
    ...assessment(score, matches === null), observation: { observedValue } };
}
