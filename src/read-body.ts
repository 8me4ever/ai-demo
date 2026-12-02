import type { IncomingMessage } from "node:http";
import { AuthError } from "./request-error.ts";

export async function readBody(req: IncomingMessage, max: number) {
  if (Number(req.headers["content-length"]) > max) {
    req.resume();
    throw new AuthError(413, "PHOTO_TOO_LARGE", "照片或请求超出大小限制");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) {
      req.resume();
      throw new AuthError(413, "PHOTO_TOO_LARGE", "照片或请求超出大小限制");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
