import file from "@system.file";
import { isFetchTempUri } from "./httpResponse";

const HEADER_BYTES = 32;

export function deleteImageTemp(uri) {
  if (!isFetchTempUri(uri)) return;
  try {
    file.delete({ uri: uri, fail: function () {} });
  } catch (e) {}
}

function u16(bytes, pos) {
  return bytes[pos] | (bytes[pos + 1] << 8);
}

function u32(bytes, pos) {
  return (bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)) >>> 0;
}

function matches(bytes, pos, text) {
  for (let i = 0; i < text.length; i++) {
    if (bytes[pos + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

// readArrayBuffer 文档写 Uint8Array，但部分固件实际返回 Int8Array 或 { buffer } 包装。
// 统一成无符号视图，否则 0xFF 会变成 -1，JPEG/PNG 魔数校验永远失败。
function headerBytes(data) {
  if (!data) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength);
  }
  const raw = data.buffer;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset || 0, raw.byteLength);
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

function deviceLvglMajor(lvglMajor) {
  const explicit = Number(lvglMajor);
  if (explicit === 8 || explicit === 9) return explicit;
  const installed = typeof global !== "undefined" ? Number(global.DEVICE_LVGL_MAJOR) : 9;
  return installed === 8 ? 8 : 9;
}

// LVGL 9 使用 12 字节 bitfield 头（Vela 固件的 LVGL 9.1/9.2）；
// 支持正常 stride 以及压缩标志，不误当 LVGL 8。
function isLvgl9Bin(bytes, length) {
  if (bytes.length < 12 || bytes[0] !== 0x19 || bytes[1] !== 10) return false;
  const flags = u16(bytes, 2), width = u16(bytes, 4), height = u16(bytes, 6);
  const stride = u16(bytes, 8);
  if (width === 0 || height === 0 || stride < width || u16(bytes, 10) !== 0) return false;
  const rawLength = 1024 + stride * height;
  if (flags & 8) {
    // v9 RLE：12 字节压缩头（method、compressed_size、decompressed_size）+ RLE 流。
    if (length < 24) return false;
    const method = u32(bytes, 12), compressed = u32(bytes, 16), decompressed = u32(bytes, 20);
    return method === 1 && compressed === length - 24 && decompressed === rawLength;
  }
  return flags === 0 && length === 12 + rawLength;
}

// 小米 LVX v8 RLE（`.rle`）：4 字节 v8 头 + magic + len/blksize + RLE 流。
// 固件里 v8 资源的宽度都是 16 的倍数；`len_orig = 1024 + w*h`。
const LVGL8_RLE_MAGIC = 0x5aa521e0;
function isLvgl8Rle(bytes, length) {
  if (bytes.length < 12 || length <= 12) return false;
  const header = u32(bytes, 0);
  const cf = header & 31, width = (header >>> 10) & 2047, height = header >>> 21;
  if (cf !== 10 || width === 0 || height === 0 || width % 16 !== 0) return false;
  if (u32(bytes, 4) !== LVGL8_RLE_MAGIC) return false;
  const field = u32(bytes, 8);
  if ((field & 0xff) !== 1) return false;
  return (field >>> 8) * 16 === 1024 + width * height;
}

// bandcomic 各源的 LVGL 8：4 字节小端头，cf=10，256 项 BGRA 调色板。
function isLvgl8Bin(bytes, length) {
  const header = u32(bytes, 0);
  const cf = header & 31, width = (header >>> 10) & 2047, height = header >>> 21;
  if ((header & 0x3e0) !== 0 || width === 0 || height === 0) return false;
  if (cf >= 7 && cf <= 10) {
    const bits = 1 << (cf - 7);
    const size = 4 + (1 << bits) * 4 + Math.ceil(width * bits / 8) * height;
    return cf === 10 ? length === size : length >= size;
  }
  if (cf >= 11 && cf <= 14) {
    return length >= 4 + Math.ceil(width * (1 << (cf - 11)) / 8) * height;
  }
  // 兼容自建源的普通真彩色/带 alpha 及显式 RGB 格式。
  const pixels = width * height;
  if (cf >= 4 && cf <= 6) {
    const bpp = (length - 4) / pixels;
    return Number.isInteger(bpp) && bpp >= (cf === 5 ? 2 : 1) && bpp <= 4;
  }
  const bpp = { 15: 3, 16: 4, 17: 4, 18: 2, 19: 3, 20: 3 }[cf];
  return !!bpp && length === 4 + pixels * bpp;
}

// 只检查文件头/长度，不把整张图读进 JS，也不触发图片解码。
// lvglMajor 省略时读取设备能力；v8/v9 头严格区分，避免 v9 设备接受 v8 `.bin` 后黑屏。
export function isImageHeader(bytes, length, allowLvgl, lvglMajor) {
  if (!bytes || bytes.length < 4 || length < 4) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return length > 4;
  if (bytes.length >= 24 && bytes[0] === 0x89 && matches(bytes, 1, "PNG\r\n\x1a\n") &&
      matches(bytes, 12, "IHDR")) {
    return length >= 33 && u32(bytes, 16) !== 0 && u32(bytes, 20) !== 0;
  }
  if (bytes.length >= 10 && (matches(bytes, 0, "GIF87a") || matches(bytes, 0, "GIF89a"))) {
    return length > 13 && u16(bytes, 6) > 0 && u16(bytes, 8) > 0;
  }
  if (matches(bytes, 0, "RIFF") && matches(bytes, 8, "WEBP")) {
    return length >= 20 && u32(bytes, 4) + 8 === length;
  }
  if (bytes.length >= 26 && matches(bytes, 0, "BM")) {
    return length >= 26 && u32(bytes, 2) === length;
  }
  if (!allowLvgl) return false;
  return deviceLvglMajor(lvglMajor) >= 9 ? isLvgl9Bin(bytes, length) :
    (isLvgl8Rle(bytes, length) || isLvgl8Bin(bytes, length));
}

// 读取实际文件头判断格式，供下载落盘和阅读页决定扩展名/LVGL 版本。
// 返回 "lvgl8" / "lvgl9" / "jpeg" / "png" / "gif" / "webp" / "bmp"，无法识别时返回空串。
export function imageKind(uri) {
  return new Promise((resolve) => {
    file.get({
      uri: uri,
      success: (info) => {
        if (info.type === "dir" || !Number.isInteger(info.length) || info.length < 4) {
          resolve("");
          return;
        }
        file.readArrayBuffer({
          uri: uri,
          position: 0,
          length: Math.min(HEADER_BYTES, info.length),
          success: (data) => {
            resolve(kindOf(headerBytes(data), info.length));
          },
          fail: () => resolve(""),
        });
      },
      fail: () => resolve(""),
    });
  });
}

function kindOf(bytes, length) {
  if (!bytes || bytes.length < 4 || length < 4) return "";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.length >= 24 && bytes[0] === 0x89 && matches(bytes, 1, "PNG\r\n\x1a\n") &&
      matches(bytes, 12, "IHDR")) return "png";
  if (bytes.length >= 10 && (matches(bytes, 0, "GIF87a") || matches(bytes, 0, "GIF89a"))) return "gif";
  if (matches(bytes, 0, "RIFF") && matches(bytes, 8, "WEBP")) return "webp";
  if (bytes.length >= 26 && matches(bytes, 0, "BM")) return "bmp";
  if (isLvgl9Bin(bytes, length)) return "lvgl9";
  if (isLvgl8Rle(bytes, length)) return "lvgl8rle";
  if (isLvgl8Bin(bytes, length)) return "lvgl8";
  return "";
}

export function isValidImageFile(uri, allowLvgl, isCurrent, lvglMajor) {
  return new Promise((resolve, reject) => {
    const active = () => !isCurrent || isCurrent();
    if (!active()) { resolve(false); return; }
    file.get({
      uri: uri,
      success: (info) => {
        if (!active()) { resolve(false); return; }
        if (info.type === "dir" || !Number.isInteger(info.length) || info.length < 4) {
          resolve(false);
          return;
        }
        file.readArrayBuffer({
          uri: uri,
          position: 0,
          length: Math.min(HEADER_BYTES, info.length),
          success: (data) => {
            if (!active()) { resolve(false); return; }
            resolve(isImageHeader(headerBytes(data), info.length, allowLvgl, lvglMajor));
          },
          fail: (data, code) => reject({ data: data, code: code }),
        });
      },
      // 读取失败不是“图片损坏”，不能据此删除或覆盖已有文件。
      fail: (data, code) => reject({ data: data, code: code }),
    });
  });
}
