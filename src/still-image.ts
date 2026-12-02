import sharp from "sharp";
import type { IncomingMessage } from "node:http";

// The service accepts only JPEG and PNG buffers. Deactivate other native loaders at startup.
sharp.block({operation:["VipsForeignLoad"]});
sharp.unblock({operation:["VipsForeignLoadJpegBuffer","VipsForeignLoadPngBuffer"]});

export function hasNamedOrEncodedBody(req:IncomingMessage) {
  return req.headers["content-disposition"] !== undefined || req.headers["content-encoding"] !== undefined;
}

export async function openStillImage(bytes:Buffer, format:"jpeg" | "png", maxPixels:number) {
  const matches = format === "png"
    ? bytes.subarray(0,8).toString("hex") === "89504e470d0a1a0a" &&
      bytes.subarray(-12).toString("hex") === "0000000049454e44ae426082"
    : bytes.subarray(0,3).toString("hex") === "ffd8ff" && bytes.subarray(-2).toString("hex") === "ffd9";
  if (!matches) throw new Error("PHOTO_SIGNATURE_INVALID");
  const image = sharp(bytes,{failOn:"warning",limitInputPixels:maxPixels});
  const info = await image.metadata();
  if (info.format !== format || (info.pages ?? 1) !== 1) throw new Error("PHOTO_FORMAT_INVALID");
  return image;
}

export async function prepareModelJpeg(bytes: Buffer, format: "jpeg" | "png") {
  const image = await openStillImage(bytes, format, 20_000_000);
  return image.rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" }).jpeg({ quality: 85 }).toBuffer({ resolveWithObject: true });
}
