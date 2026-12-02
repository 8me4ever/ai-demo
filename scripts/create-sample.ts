import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { syntheticComparePair } from "../src/foldx-compare.ts";

const folder = ".d1/sample";
await mkdir(folder, { recursive: true });
const match = await syntheticComparePair(true);
const width = 320;
const height = 200;
const plain = Buffer.alloc(width * height * 3, 246);
const marked = Buffer.from(plain);
for (let x = 70; x < 240; x++) {
  const y = Math.round(95 + 15 * Math.sin((x - 70) / 34));
  marked.fill(35, (y * width + x) * 3, (y * width + x) * 3 + 3);
}
const bedding = (pixels: Buffer) => sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg().toBuffer();
const photos = {
  "counter-reference.jpg": match.reference,
  "counter-scene.jpg": match.photo,
  "bed-reference.jpg": await bedding(plain),
  "bed-scene.jpg": await bedding(marked),
};
await Promise.all(Object.entries(photos).map(([name, bytes]) => writeFile(join(folder, name), bytes)));
const config = {
  title: "合成客房",
  items: [
    { id: "bed", title: "床品", check: "hair", reference: "bed-reference.jpg", scene: "bed-scene.jpg" },
    { id: "counter", title: "茶水台", check: "match", reference: "counter-reference.jpg", scene: "counter-scene.jpg",
      criteria: [{ id: "objects", description: "可见物品的数量、颜色和摆放位置与样片一致。" }] },
  ],
};
await writeFile(join(folder, "case.json"), JSON.stringify(config, null, 2) + "\n", { flag: "wx" }).catch(error => {
  if (error.code !== "EEXIST") throw error;
});
console.log("合成案例已生成到 " + folder);
