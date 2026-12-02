import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { readBody } from "./read-body.ts";
import { AuthError } from "./request-error.ts";
import { InvalidModelResult, readGatewayJson, type HairModel } from "./model.ts";

const jobId = /^[a-f0-9]{32}$/;
const tokenPattern = /^[a-f0-9]{48}$/;
const retentionMs = 24 * 60 * 60 * 1000;
const callbackLimit = 128 * 1024;
const errors = new Set(["scan_failed", "foldx_insufficient_balance", "foldx_key_invalid", "foldx_key_expired", "foldx_key_required"]);

type Result = { id: string; status: "issue_found" | "no_issue" | "error"; hair: number; wire: number; error?: string };
type Job = { correlation: string; id: string | null; result: string | null; width: number; height: number };

export class FoldxError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function confidence(value: unknown) {
  return typeof value === "number" && value >= 0 && value <= 1;
}

function readResult(raw: Record<string, unknown>, id: string, width: number, height: number): Result | undefined {
  if (raw.id !== id || raw.width !== width || raw.height !== height || !Array.isArray(raw.boxes) ||
      (raw.status !== "issue_found" && raw.status !== "no_issue" && raw.status !== "error") ||
      (raw.status === "issue_found") !== (raw.boxes.length > 0) ||
      (raw.status === "error" && (typeof raw.error !== "string" || !errors.has(raw.error)))) return;
  let hair = 0, wire = 0;
  for (const entry of raw.boxes) {
    if (!entry || !Array.isArray(entry.box) || entry.box.length !== 4 || !entry.box.every(Number.isInteger) ||
        !confidence(entry.score) || !confidence(entry.location_score)) return;
    const [left, top, right, bottom] = entry.box;
    if (!(0 <= left && left < right && right <= width && 0 <= top && top < bottom && bottom <= height)) return;
    if (entry.kind === "hair") hair++;
    else if (entry.kind === "suspected_wire") wire++;
    else return;
  }
  return { id, status: raw.status, hair, wire, ...(raw.status === "error" && { error: raw.error as string }) };
}

function jobs(path: string) {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
  }
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS foldx_jobs (
      correlation TEXT PRIMARY KEY, image_key TEXT NOT NULL, id TEXT UNIQUE, result TEXT,
      width INTEGER NOT NULL, height INTEGER NOT NULL, expires INTEGER NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS foldx_pending_image ON foldx_jobs(image_key, delivered, expires);
  `);
  const find = db.prepare("SELECT * FROM foldx_jobs WHERE correlation=? AND expires>?");
  return {
    find(token: string) { return find.get(token, Date.now()) as Job | undefined; },
    active(key: string) {
      return db.prepare("SELECT * FROM foldx_jobs WHERE image_key=? AND delivered=0 AND expires>? LIMIT 1")
        .get(key, Date.now()) as Job | undefined;
    },
    insert(token: string, key: string, width: number, height: number) {
      db.prepare("DELETE FROM foldx_jobs WHERE expires<=?").run(Date.now());
      db.prepare("INSERT INTO foldx_jobs (correlation,image_key,width,height,expires) VALUES (?,?,?,?,?)")
        .run(token, key, width, height, Date.now() + retentionMs);
    },
    bind(token: string, id: string) {
      // An early callback is kept only when its ID matches the submission receipt.
      db.prepare("UPDATE foldx_jobs SET id=?, result=CASE WHEN json_extract(result,'$.id')=? THEN result ELSE NULL END WHERE correlation=?")
        .run(id, id, token);
    },
    save(token: string, result: Result) {
      db.prepare("UPDATE foldx_jobs SET result=? WHERE correlation=? AND result IS NULL")
        .run(JSON.stringify(result), token);
    },
    remove(token: string) { db.prepare("DELETE FROM foldx_jobs WHERE correlation=?").run(token); },
    delivered(token: string) { db.prepare("UPDATE foldx_jobs SET delivered=1 WHERE correlation=?").run(token); },
    close() { db.close(); },
  };
}

function respond(res: ServerResponse, status: number) {
  res.writeHead(status, { "Cache-Control": "no-store" }).end();
}

async function receive(store: ReturnType<typeof jobs>, prefix: string, req: IncomingMessage, res: ServerResponse) {
  const path = req.url ?? "";
  const token = path.startsWith(prefix + "/") ? path.slice(prefix.length + 1) : "";
  const job = req.method === "POST" && tokenPattern.test(token) ? store.find(token) : undefined;
  if (!job) return respond(res, 404);
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return respond(res, 415);
  const id = req.headers["idempotency-key"];
  if (typeof id !== "string" || !jobId.test(id)) return respond(res, 400);
  if (job.id && job.id !== id) return respond(res, 409);
  let result: Result | undefined;
  try {
    const raw = JSON.parse((await readBody(req, callbackLimit)).toString("utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) result = readResult(raw, id, job.width, job.height);
  } catch (error) {
    return respond(res, error instanceof AuthError ? error.status : 400);
  }
  if (!result) return respond(res, 400);
  // Read again after the request body because submission and other callbacks can complete in the meantime.
  const current = store.find(token);
  if (!current) return respond(res, 404);
  if (current.id && current.id !== id) return respond(res, 409);
  if (current.result && (JSON.parse(current.result) as Result).id !== id) return respond(res, 409);
  store.save(token, result);
  return respond(res, 200);
}

export type FoldxCredentials = { token?: string; imageKey?: string };

type Options = {
  apiBase: URL; callbackBase: URL; credentials: FoldxCredentials; database: string;
  port: number; mode: "fixture" | "gateway"; maxSubmissions?: number;
};

export async function startFoldx(options: Options, send: typeof fetch = fetch) {
  const { apiBase, callbackBase, credentials, database, port, mode, maxSubmissions = 30 } = options;
  const endpoint = new URL(apiBase.href.replace(/\/$/, "") + "/v1/scan");
  const callbackPrefix = callbackBase.pathname.replace(/\/$/, "");
  const store = jobs(database);
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    void receive(store, callbackPrefix, req, res).catch(() => respond(res, 503));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
  } catch (error) {
    store.close();
    throw error;
  }
  server.once("close", () => store.close());
  let submissions = 0;
  const model: HairModel = {
    mode, version: "Fold-X Flash", timeoutMs: mode === "fixture" ? 5_000 : 120_000, maxCalls: Infinity, provider: "foldx",
    async analyze({ itemId, scene, dimensions }, signal) {
      if (!dimensions) throw new FoldxError("DEMO_FOLDX_IMAGE_DIMENSIONS");
      const { width, height } = dimensions;
      const key = createHash("sha256").update(scene).digest("hex");
      let job = store.active(key);
      if (!job) {
        const { token, imageKey } = credentials;
        if (!token || !imageKey) throw new FoldxError("DEMO_FOLDX_CREDENTIALS_REQUIRED");
        if (submissions >= maxSubmissions) throw new FoldxError("DEMO_MODEL_BUDGET");
        const correlation = randomBytes(24).toString("hex");
        store.insert(correlation, key, width, height);
        const form = new FormData();
        form.append("image", new Blob([new Uint8Array(scene)], { type: "image/jpeg" }), "scene.jpg");
        form.append("callback_url", callbackBase.href.replace(/\/$/, "") + "/" + correlation);
        form.append("priority", "1");
        form.append("suppress_no_issue", "false");
        const encoded = new Request(endpoint, { method: "POST", body: form });
        const body = new Uint8Array(await encoded.arrayBuffer());
        submissions++;
        const response = await send(endpoint, { method: "POST", redirect: "error", signal, body, headers: {
          "Content-Type": encoded.headers.get("content-type")!,
          "Content-Length": String(body.byteLength),
          Authorization: "Bearer " + token, "X-FoldX-Key": imageKey,
        } });
        if (response.status !== 202) {
          void response.body?.cancel().catch(() => {});
          store.remove(correlation);
          const code = response.status === 401 || response.status === 403 ? "DEMO_FOLDX_AUTH"
            : response.status === 402 ? "DEMO_FOLDX_BALANCE" : "DEMO_FOLDX_UNAVAILABLE";
          throw new FoldxError(code);
        }
        let receipt: { id?: unknown } | null;
        try {
          receipt = await readGatewayJson(response);
        } catch (error) {
          if (error instanceof InvalidModelResult) throw new FoldxError("DEMO_FOLDX_RECEIPT_INVALID");
          throw error;
        }
        if (typeof receipt?.id !== "string" || !jobId.test(receipt.id)) throw new FoldxError("DEMO_FOLDX_RECEIPT_INVALID");
        store.bind(correlation, receipt.id);
        job = store.find(correlation);
      }
      while (job) {
        signal.throwIfAborted();
        if (job.id && job.result) {
          const result = JSON.parse(job.result) as Result;
          store.delivered(job.correlation);
          if (result.status === "error") {
            const code = result.error === "foldx_insufficient_balance" ? "DEMO_FOLDX_BALANCE"
              : result.error?.startsWith("foldx_key_") ? "DEMO_FOLDX_AUTH" : "DEMO_FOLDX_SCAN_FAILED";
            throw new FoldxError(code);
          }
          const observedValue = result.hair ? "Fold-X 检测到 " + result.hair + " 个毛发框" : "Fold-X 未检测到毛发";
          return { itemId, quantity: result.hair, unit: "根", visibility: "full", occluded: false,
            score: result.hair ? 0 : 10, providerJobId: result.id, observedValue: observedValue + (result.wire ? "，另有 " + result.wire + " 个疑似电线框" : "") };
        }
        const correlation = job.correlation;
        await delay(200, undefined, { signal });
        job = store.find(correlation);
      }
      throw new FoldxError("DEMO_FOLDX_RECEIPT_INVALID");
    },
  };
  return { model, server };
}

export function foldxMock(result: "hair" | "none" | "error"): typeof fetch {
  return async (input, init) => {
    const form = await new Request(input, init).formData();
    const image = form.get("image");
    const callback = form.get("callback_url");
    if (!(image instanceof File) || typeof callback !== "string") throw new Error("FOLDX_MOCK_INVALID");
    const { default: sharp } = await import("sharp");
    const { width, height } = await sharp(Buffer.from(await image.arrayBuffer())).metadata();
    const id = randomBytes(16).toString("hex");
    const status = result === "hair" ? "issue_found" : result === "none" ? "no_issue" : "error";
    const boxes = result === "hair" ? [{ box: [0, 0, width, height], score: 0.85, location_score: 0.91, kind: "hair" }] : [];
    const delivered = await fetch(callback, { method: "POST", redirect: "error", headers: {
      "Content-Type": "application/json", "Idempotency-Key": id,
    }, body: JSON.stringify({ id, width, height, status, boxes, ...(status === "error" && { error: "scan_failed" }) }) });
    if (!delivered.ok) throw new Error("FOLDX_MOCK_CALLBACK_FAILED");
    return Response.json({ id, priority: 1, suppress_no_issue: false, queue_position: 1 }, { status: 202 });
  };
}

function approvedUrl(value: string | undefined, callback = false) {
  const url = URL.parse(value ?? "");
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (callback && (!/^(?:\/[a-zA-Z0-9_-]+)+\/?$/.test(url.pathname) || url.href.length > 1998))) {
    throw new Error("HAIR_DEMO_FOLDX_CONFIG_INVALID");
  }
  return url;
}

export async function configuredFoldx(env: NodeJS.ProcessEnv, credentials: FoldxCredentials = {}) {
  const mode = env.HAIR_DEMO_FOLDX_MODE;
  if (!mode) return;
  const port = Number(env.HAIR_DEMO_FOLDX_PORT ?? "5188");
  const maxSubmissions = Number(env.HAIR_DEMO_MAX_CALLS ?? "30");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(maxSubmissions) ||
      maxSubmissions < 1 || maxSubmissions > 100) throw new Error("HAIR_DEMO_FOLDX_CONFIG_INVALID");
  credentials.token ??= env.HAIR_DEMO_FOLDX_TOKEN?.trim();
  credentials.imageKey ??= env.HAIR_DEMO_FOLDX_IMAGE_KEY?.trim();
  const database = env.HAIR_DEMO_FOLDX_DB ?? (mode === "mock" ? ".d1/foldx-mock.sqlite" : ".d1/foldx.sqlite");
  if (mode === "mock") {
    const result = env.HAIR_DEMO_FOLDX_MOCK_RESULT ?? "hair";
    if (result !== "hair" && result !== "none" && result !== "error") throw new Error("HAIR_DEMO_FOLDX_CONFIG_INVALID");
    const run = await startFoldx({
      mode: "fixture", port, database, maxSubmissions, apiBase: new URL("https://foldx-mock.invalid/hair"),
      callbackBase: new URL("http://127.0.0.1:" + port + "/foldx/callback"),
      credentials: { token: "mock", imageKey: "mock" },
    }, foldxMock(result));
    return { ...run, credentials };
  }

  if (mode !== "gateway" || env.HAIR_DEMO_GATEWAY_APPROVED !== "1") {
    throw new Error("HAIR_DEMO_FOLDX_CONFIG_INVALID");
  }
  const run = await startFoldx({ mode, port, database, maxSubmissions, credentials,
    apiBase: approvedUrl(env.HAIR_DEMO_FOLDX_API_BASE), callbackBase: approvedUrl(env.HAIR_DEMO_FOLDX_CALLBACK_BASE, true),
  });
  return { ...run, credentials };
}
