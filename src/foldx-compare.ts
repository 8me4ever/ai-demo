import sharp from "sharp";
import type { Criterion } from "./case.ts";
import { FoldxError, type FoldxCredentials } from "./foldx.ts";
import { InvalidModelResult, readGatewayJson, type HairModel } from "./model.ts";

const limit = 5 * 1024 * 1024;
const question = "以参考图为标准，待检图中对应检查区域的可见物品、数量、摆放和状态是否一致？仅凭两个画面中的可见证据判断，忽略拍摄角度和光线本身的差异。";

type Finding = { confidence: number; threshold: number; matches: boolean };
export type CriterionFinding = Criterion & Finding;
export type FoldxComparison = { confidence: number; threshold: number; checks?: CriterionFinding[] };

function probability(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

function readFinding(value: unknown): Finding {
  if (!value || typeof value !== "object") throw new InvalidModelResult();
  const { score, threshold, threshold_match: matches } = value as Record<string, unknown>;
  if (!probability(score) || !probability(threshold) || typeof matches !== "boolean") throw new InvalidModelResult();
  return { confidence: score, threshold, matches };
}

function readComparison(raw: unknown, criteria: readonly Criterion[] | undefined) {
  if (!criteria?.length) {
    const { matches, confidence, threshold } = readFinding(raw);
    return { matches, comparison: { confidence, threshold } satisfies FoldxComparison };
  }
  const answers = (raw as { answers?: unknown } | null)?.answers;
  if (!Array.isArray(answers) || answers.length !== criteria.length) throw new InvalidModelResult();
  const byId = new Map(answers.map(answer => [answer?.id, answer]));
  const checks = criteria.map(criterion => ({ ...criterion, ...readFinding(byId.get(criterion.id)) }));
  const weakest = checks.reduce((lowest, check) =>
    check.confidence - check.threshold < lowest.confidence - lowest.threshold ? check : lowest);
  return { matches: checks.every(check => check.matches),
    comparison: { confidence: weakest.confidence, threshold: weakest.threshold, checks } satisfies FoldxComparison };
}

export function createFoldxComparison(
  value: string, credentials: FoldxCredentials, maxCalls: number, send: typeof fetch = fetch,
): HairModel {
  const endpoint = URL.parse(value);
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== "/v1/image/compare" ||
      !Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 100) {
    throw new Error("HAIR_DEMO_FOLDX_COMPARE_CONFIG_INVALID");
  }
  return {
    provider: "foldx-compare", mode: "gateway", version: "Fold-X Flash 参考图对比", timeoutMs: 45_000, maxCalls,
    async analyze({ reference, scene, criteria }, signal) {
      const key = credentials.imageKey;
      if (!key) throw new FoldxError("DEMO_FOLDX_COMPARE_KEY_REQUIRED");
      if (reference.length > limit || scene.length > limit) throw new FoldxError("DEMO_FOLDX_COMPARE_IMAGE_INVALID");
      const response = await send(endpoint, { method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
        body: JSON.stringify({
          reference_image_base64: reference.toString("base64"),
          comparison_image_base64: scene.toString("base64"),
          ...(criteria?.length ? { questions: criteria.map(({ id, description }) => ({
            id,
            description: "结合参考图判断待检图。以下标准须有现场照中的可见证据，画面不足时不确认：" + description,
          })) } : { question }),
        }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const code = response.status === 401 || response.status === 403 ? "DEMO_FOLDX_COMPARE_AUTH"
          : response.status === 429 ? "DEMO_FOLDX_COMPARE_KEY_OR_QUOTA"
          : [400, 413, 415, 422].includes(response.status) ? "DEMO_FOLDX_COMPARE_IMAGE_INVALID"
          : "DEMO_FOLDX_COMPARE_UNAVAILABLE";
        throw new FoldxError(code);
      }
      const { matches, comparison } = readComparison(await readGatewayJson(response), criteria);
      // Each requested check must meet its provider threshold for an inspection pass.
      return { matches, score: matches ? 10 : 0,
        observedValue: comparison.checks ? "已确认 " + comparison.checks.filter(check => check.matches).length +
          " / " + comparison.checks.length + " 项可见标准"
          : matches ? "Fold-X 确认与样片一致" : "Fold-X 尚未达到一致性阈值",
        providerComparison: comparison };
    },
  };
}

export async function syntheticComparePair(different = false) {
  // Colored blocks give the provider visible objects and positions without using a hotel photo.
  const width = 160, height = 120;
  const data = Buffer.alloc(width * height * 3, 235);
  for (let y = 40; y < 80; y++) {
    for (let x = 35; x < 125; x++) {
      const pixel = (y * width + x) * 3;
      if (x < 75) data.set([45, 103, 165], pixel);
      else if (x > 85) data.set([72, 145, 88], pixel);
    }
  }
  const encode = () => sharp(data, { raw: { width, height, channels: 3 } }).jpeg().toBuffer();
  const reference = await encode();
  if (different) {
    for (let y = 40; y < 80; y++) data.fill(235, (y * width + 86) * 3, (y * width + 125) * 3);
  }
  return { reference, photo: different ? await encode() : reference, width, height };
}
