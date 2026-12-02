import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AuthError } from "./request-error.ts";
import { prepareModelJpeg } from "./still-image.ts";

const maxConfig = 64 * 1024;
export const maxUpload = 6 * 1024 * 1024;

export type Check = "hair" | "match";
export type Criterion = { id: string; description: string };
export type DemoItem = { id: string; title: string; check: Check; criteria?: Criterion[]; manualReview?: string };
export type DemoPhoto = { id: string; data: Buffer; width: number; height: number };
export type CaseItem = DemoItem & { reference?: DemoPhoto; scene?: DemoPhoto };

export const defaultItem: DemoItem = { id: "hair_inspection", title: "毛发检查", check: "hair" };

const fail = () => new Error("HAIR_DEMO_CASE_CONFIG_INVALID");

async function photo(root: string, filename: unknown): Promise<DemoPhoto> {
  if (typeof filename !== "string" || !/^[a-z0-9_-]+\.(?:jpg|jpeg|png)$/i.test(filename)) throw fail();
  const path = join(root, filename);
  const info = await stat(path);
  if (!info.isFile() || info.size > maxUpload) throw fail();
  const result = await prepareModelJpeg(await readFile(path), filename.toLowerCase().endsWith(".png") ? "png" : "jpeg");
  return { id: randomUUID(), data: result.data, width: result.info.width, height: result.info.height };
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= max;
}

function parseCriteria(value: unknown): Criterion[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.length || value.length > 12) throw fail();
  const ids = new Set<string>();
  return value.map(entry => {
    if (!entry || !validText(entry.id, 40) || !/^[a-z0-9_-]+$/.test(entry.id) || ids.has(entry.id) ||
        !validText(entry.description, 600)) throw fail();
    ids.add(entry.id);
    return { id: entry.id, description: entry.description.trim() };
  });
}

export async function loadDemoCase(config: string): Promise<{ title: string; items: CaseItem[] }> {
  try {
    if ((await stat(config)).size > maxConfig) throw fail();
    const raw = JSON.parse(await readFile(config, "utf8"));
    if (!validText(raw?.title, 100) || !Array.isArray(raw.items) || !raw.items.length || raw.items.length > 20) throw fail();
    const root = dirname(config);
    const ids = new Set<string>();
    const items: CaseItem[] = [];
    for (const item of raw.items) {
      if (!item || !validText(item.id, 50) || !/^[a-z0-9_-]+$/.test(item.id) || ids.has(item.id) ||
          !validText(item.title, 100) || (item.check !== undefined && item.check !== "hair" && item.check !== "match")) throw fail();
      ids.add(item.id);
      const criteria = parseCriteria(item.criteria);
      if ((criteria && item.check === "hair") ||
          (item.manualReview !== undefined && !validText(item.manualReview, 300))) throw fail();
      const [reference, scene] = await Promise.all([
        photo(root, item.reference), item.scene === undefined ? undefined : photo(root, item.scene),
      ]);
      items.push({ id: item.id, title: item.title, check: item.check ?? "match", criteria, manualReview: item.manualReview, reference, scene });
    }
    return { title: raw.title, items };
  } catch {
    throw fail();
  }
}


export function canEditStandards(item: DemoItem) {
  return Boolean(item.criteria?.length || item.manualReview !== undefined || item.check === "hair");
}

export function standardsVersion(item: Pick<DemoItem, "criteria" | "manualReview">) {
  return createHash("sha256").update(JSON.stringify([item.criteria ?? [], item.manualReview ?? ""])).digest("hex");
}

export async function saveDemoStandards(config: string, item: DemoItem, version: unknown, values: unknown) {
  const changed = () => new AuthError(409, "DEMO_STANDARDS_CHANGED", "检查标准已有其他改动。请刷新页面再编辑。");
  const invalid = () => new AuthError(400, "DEMO_STANDARDS_INVALID", "每个检查点须填写 1 至 600 字，现场提示最多 300 字。");
  if (version !== standardsVersion(item)) throw changed();
  if (!values || typeof values !== "object" || Array.isArray(values)) throw invalid();
  const { descriptions, manualReview } = values as Record<string, unknown>;
  if (!Array.isArray(descriptions) || descriptions.length !== (item.criteria?.length ?? 0) ||
      !descriptions.every(value => validText(value, 600) && value.isWellFormed()) ||
      typeof manualReview !== "string" || !manualReview.isWellFormed() || manualReview.length > 300) throw invalid();

  const updated = {
    criteria: item.criteria?.map((criterion, index) => ({ ...criterion, description: descriptions[index].trim() })),
    manualReview: manualReview.trim() || undefined,
  };
  const configText = await readFile(config, "utf8");
  const raw = JSON.parse(configText);
  const current = Array.isArray(raw.items) ? raw.items.find((entry: { id?: string }) => entry?.id === item.id) : undefined;
  if (!current || standardsVersion({ criteria: parseCriteria(current.criteria), manualReview: current.manualReview }) !== version) {
    throw changed();
  }
  current.criteria = updated.criteria;
  current.manualReview = updated.manualReview;
  const content = JSON.stringify(raw, null, 2) + "\n";
  if (Buffer.byteLength(content) > maxConfig) {
    throw new AuthError(413, "DEMO_STANDARDS_TOO_LARGE", "案例配置超出保存上限，请缩短检查标准。");
  }

  const staged = config + "." + randomUUID() + ".tmp";
  try {
    await writeFile(staged, content, { mode: 0o600, flag: "wx" });
    await rename(staged, config);
  } catch (error) {
    await rm(staged, { force: true }).catch(() => {});
    throw error;
  }
  return updated;
}
