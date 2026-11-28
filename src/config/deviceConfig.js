// 设备兼容分级（与 README 适配表对齐，供快速检查页使用）
// 键名 = 真机 deviceRet.product 实测值（精确查表，两表键名必须一致，P0-14）
const FULL_SUPPORT_PRODUCTS = [
  "Xiaomi Smart Band 9 Pro",
  "Xiaomi Watch S3",
  "Xiaomi Watch S3 eSIM",
  "Xiaomi Watch S4",
  "Xiaomi Watch S4 eSIM",
  "Xiaomi Watch S4 Sport",
  "Xiaomi Watch S4 41mm",
  "Xiaomi Watch S5 46mm",
  "Xiaomi Watch S5 eSIM 46mm",
  "REDMI Watch 5",
  "REDMI Watch 6",
  "marconi_o62m_watch",
  "o65m",
];

const BRIDGE_ONLY_PRODUCTS = ["Xiaomi Smart Band 10 Pro"];

const UNSUPPORTED_PRODUCTS = [
  "Xiaomi Smart Band 9",
  "Xiaomi Smart Band 10",
  "Xiaomi Smart Band 8 Pro",
  "Redmi Watch 4",
];

// 仅能通过 AstroBox 网桥联网的机型（快应用自带 @system.fetch 也不可用）。
export function isBridgeOnlyProduct(product) {
  return BRIDGE_ONLY_PRODUCTS.indexOf(product) !== -1;
}

// ok=完全适配 | needBridge=需网桥 | unsupported=明确不支持
// notRecommended=跑道屏未列适配（强警示）| unknown=其他未列型号（弱警告）
export function getDeviceSupportLevel(product, screenShape) {
  if (FULL_SUPPORT_PRODUCTS.indexOf(product) !== -1) return "ok";
  if (isBridgeOnlyProduct(product)) return "needBridge";
  if (UNSUPPORTED_PRODUCTS.indexOf(product) !== -1) return "unsupported";
  if (screenShape === "pill-shaped") return "notRecommended";
  return "unknown";
}

// 已确认只支持 LVGL v8 `.bin` 的存量机型（按 product 前缀匹配，兼容 eSIM/尺寸后缀）。
// 未列出的设备一律按 v9：S3 OS2（4.x）、S4/S5、Redmi Watch 5/6、Band 10 Pro 等新固件均为 v9；
// 旧版快应用不走这里（插件按 v8 兼容）。后续发现 v8-only 机型时只加这一张表。
const LVGL8_PRODUCTS = [
  "Xiaomi Smart Band 9 Pro",
];

export function getDeviceLvglMajor(product) {
  const name = String(product || "");
  return LVGL8_PRODUCTS.some((prefix) => name.indexOf(prefix) === 0) ? 8 : 9;
}

// 按真实屏幕宽度给图片推荐值：9 Pro 的 336px 屏不再默认拉 480px 图。
// 宽度未知返回 null，调用方保持现有设置，避免设备信息失败时误覆盖。
export function recommendedImageSettings(screenWidth) {
  const width = Number(screenWidth);
  if (!(width > 0)) return null;
  return {
    imageSize: String(Math.max(320, Math.min(480, Math.round(width)))),
    imageQuality: width <= 400 ? "45" : "50",
  };
}

export const DEVICE_RESERVED_SPACE = {
  "Xiaomi Smart Band 9 Pro": 64 * 1024 * 1024,
  "Xiaomi Watch S3": 1024 * 1024 * 1024,
  "Xiaomi Watch S3 eSIM": 1024 * 1024 * 1024,
  "Xiaomi Watch S4": 1024 * 1024 * 1024,
  "Xiaomi Watch S4 eSIM": 1024 * 1024 * 1024,
  "Xiaomi Watch S5 46mm": 1024 * 1024 * 1024,
  "Xiaomi Watch S5 eSIM 46mm": 1024 * 1024 * 1024,
  "Xiaomi Watch S4 Sport": 1024 * 1024 * 1024,
  marconi_o62m_watch: 1024 * 1024 * 1024,
  "Xiaomi Watch S4 41mm": 1024 * 1024 * 1024,
  "REDMI Watch 5": 120 * 1024 * 1024,
  o65m: 1024 * 1024 * 1024,
  "REDMI Watch 6": 120 * 1024 * 1024,
};
