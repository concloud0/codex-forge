import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const MAX_IMAGES_PER_TURN = 8;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const IMAGE_DETAIL_ENUM = z.enum(["auto", "low", "high", "original"]);
export const SUPPORTED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

const imagePath = z.string().trim().min(1);
export const IMAGES_INPUT_SCHEMA = z.array(z.union([
  imagePath,
  z.object({ path: imagePath, detail: IMAGE_DETAIL_ENUM.optional() }).strict(),
])).max(MAX_IMAGES_PER_TURN).optional();

// Reject path components from either platform, even when loading another OS's archive.
const imageName = z.string().min(1).max(120).refine((name) =>
  name.trim().length > 0 && name !== "." && name !== ".." && !/[\\/:\x00-\x1f\x7f]/.test(name));
const archivedImage = z.object({
  name: imageName,
  sizeBytes: z.number().int().positive().max(MAX_IMAGE_BYTES),
  detail: IMAGE_DETAIL_ENUM.optional(),
}).strict();

export function sanitizePromptImages(raw) {
  if (!Array.isArray(raw)) return [];
  const images = [];
  for (const entry of raw.slice(0, MAX_IMAGES_PER_TURN)) {
    const parsed = archivedImage.safeParse(entry);
    if (parsed.success) images.push(parsed.data);
  }
  return images;
}

function imageFormat(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) throw new Error("仅支持 PNG、JPEG、WebP 和 GIF 图片扩展名");
  return ext === ".jpeg" ? ".jpg" : ext;
}

function matchesHeader(bytes, format) {
  switch (format) {
    case ".png": return bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
    case ".jpg": return bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
    case ".gif": return ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6));
    case ".webp": return bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP";
    default: return false;
  }
}

function inspectImage(realPath, format, maxBytes) {
  // Check before opening (a FIFO can block), then validate the actual descriptor.
  if (!fs.statSync(realPath).isFile()) throw new Error("图片必须是普通文件");
  const fd = fs.openSync(realPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("图片必须是普通文件");
    if (!stat.size) throw new Error("图片文件为空");
    if (stat.size > maxBytes) throw new Error(`图片大小超过 ${maxBytes} 字节限制`);
    const header = Buffer.alloc(16);
    const count = fs.readSync(fd, header, 0, header.length, 0);
    if (!matchesHeader(header.subarray(0, count), format)) throw new Error("图片文件头与扩展名不匹配");
    return stat.size;
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveTurnImages(rawImages, { cwd, maxBytes = MAX_IMAGE_BYTES } = {}) {
  if (rawImages === undefined) return { turnImages: [], promptImages: [] };
  if (!Array.isArray(rawImages) || rawImages.length > MAX_IMAGES_PER_TURN) {
    throw new Error(`images 必须是数组，每轮最多 ${MAX_IMAGES_PER_TURN} 张图片`);
  }
  const parsed = IMAGES_INPUT_SCHEMA.safeParse(rawImages);
  if (!parsed.success) throw new Error("images 仅接受非空本地路径或 { path, detail? }");

  const unique = new Map();
  for (const [index, entry] of parsed.data.entries()) {
    const { path: filename, detail } = typeof entry === "string" ? { path: entry } : entry;
    try {
      if (filename.includes("\0") || /^[a-z][a-z\d+.-]+:\/\//i.test(filename)) {
        throw new Error("请提供不含 NUL 的本地图片路径，不能使用 URL");
      }
      const format = imageFormat(filename);
      const realPath = fs.realpathSync(path.resolve(cwd || process.cwd(), filename));
      if (imageFormat(realPath) !== format) throw new Error("图片扩展名与实际路径不匹配");
      const existing = unique.get(realPath);
      if (existing) {
        if (detail) existing.detail = detail;
        continue;
      }
      const name = path.basename(realPath).slice(0, 120);
      if (!imageName.safeParse(name).success) throw new Error("图片文件名无效");
      unique.set(realPath, { name, sizeBytes: inspectImage(realPath, format, maxBytes), detail });
    } catch (error) {
      // Runner failures are archived in jobs.json. Never include fs errors' absolute paths.
      const reason = error.code ? `无法读取本地图片 (${error.code})` : error.message;
      throw new Error(`images[${index}]: ${reason}`);
    }
  }

  const turnImages = [];
  const promptImages = [];
  for (const [path, { name, sizeBytes, detail }] of unique) {
    turnImages.push({ path, ...(detail ? { detail } : {}) });
    promptImages.push({ name, sizeBytes, ...(detail ? { detail } : {}) });
  }
  return { turnImages, promptImages };
}

export function buildTurnInputItems(prompt, turnImages = []) {
  return [
    { type: "text", text: prompt, text_elements: [] },
    ...turnImages.map(({ path, detail }) => ({ type: "localImage", path, ...(detail ? { detail } : {}) })),
  ];
}
