export function addUrlParam(url, key, value) {
  const hashIndex = url.indexOf("#");
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
  const baseUrl = hashIndex >= 0 ? url.slice(0, hashIndex) : url;

  try {
    const urlObj = new URL(baseUrl);
    urlObj.searchParams.set(key, value.toString());
    return urlObj.toString() + hash;
  } catch (error) {
    // key 已存在：原位替换其值（到 & 或结尾），与 try 分支 searchParams.set 的更新语义一致
    const qMark = "?" + key + "=";
    const aMark = "&" + key + "=";
    let idx = baseUrl.indexOf(qMark);
    let markLen = qMark.length;
    if (idx < 0) {
      idx = baseUrl.indexOf(aMark);
      markLen = aMark.length;
    }
    if (idx >= 0) {
      const valueStart = idx + markLen;
      let valueEnd = baseUrl.indexOf("&", valueStart);
      if (valueEnd < 0) valueEnd = baseUrl.length;
      return (
        baseUrl.slice(0, valueStart) + encodeURIComponent(value) + baseUrl.slice(valueEnd) + hash
      );
    }
    const separator = baseUrl.includes("?") ? "&" : "?";
    return baseUrl + separator + key + "=" + encodeURIComponent(value) + hash;
  }
}

export function addImageParams(url, width = 480, quality = 50, params = ["width", "quality"], settings = global.APP_SETTING) {
  let result = addUrlParam(url, params[0], width);
  result = addUrlParam(result, params[1], quality);
  if (settings.imageUsePng) {
    result = addUrlParam(result, "ifPNG", 1);
  }
  return result;
}

export function addCoverParams(url, settings = global.APP_SETTING) {
  return addImageParams(url, 80, parseInt(settings.imageQuality, 10) || 50, undefined, settings);
}

// 旧插件只会生成 v8 `.bin`；v9 设备上继续请求预解码会得到无法显示的黑图。
// 新插件在 hs_ping caps 里声明 lvgl=9；未声明时临时退回普通 JPEG/PNG。
function pluginBlocksLvgl() {
  const deviceMajor = Number(global.DEVICE_LVGL_MAJOR) || 9;
  const pluginMajor = Number(global.PLUGIN_LVGL_MAJOR) || 0;
  return !!global.PLUGIN_CONNECTED && deviceMajor >= 9 && pluginMajor < 9;
}

// 下载落盘需要和 URL 使用同一个判断，避免“JPEG 内容 + .bin 后缀”。
export function shouldUseLvgl(preTranscode = global.APP_SETTING.imagePreTranscode) {
  return !!preTranscode && !pluginBlocksLvgl();
}

// 只有显式声明支持 LVGL 的源才请求预解码：本地导入源（type=local）或声明
// `lvgl: true` 的自定义源。普通在线源会忽略 ifLVGL，却可能把 JPEG/PNG 存成 `.bin`，
// 部分固件按扩展名解码时直接黑屏（issue #29）。
export function supportsLvglSource(source) {
  return !!source && (source.type === "local" || source.lvgl === true || source.supportsLvgl === true);
}

export function appendLvglSuffix(
  url,
  suffix,
  preTranscode = global.APP_SETTING.imagePreTranscode,
  source
) {
  let result = url;
  const useLvgl = shouldUseLvgl(preTranscode) && (!source || supportsLvglSource(source));
  if (useLvgl) {
    result = addUrlParam(result, "ifLVGL", 1);
    result = addUrlParam(result, "lvgl", global.DEVICE_LVGL_MAJOR || 9);
  }
  // 通过 "#/文件名" 让固件按斜杠分段取临时文件名时拿到干净的名字，
  // 避免 query 里的 ? & = 等字符进入临时文件名导致系统异常
  // 普通 JPEG/PNG 按内容识别，只有 LVGL 要求 .bin 后缀。
  const ext = useLvgl ? ".bin" : "";
  const safeName = String(suffix).replace(/[^\w.-]+/g, "_");
  return result.split("#")[0] + "#/" + safeName + ext;
}

export function appendCoverSuffix(url, suffix) {
  return appendLvglSuffix(url, suffix, false);
}
