import { getHttpStatus, isHttpSuccess, createHttpError, isFetchTempUri } from "./httpResponse";

let systemFetch = null;
try {
  systemFetch = require("@system.fetch");
} catch (e) {
  systemFetch = null;
}

let _gatewayFetchFileModule = null;
try {
  _gatewayFetchFileModule = require("@system.file");
} catch (e) {
  _gatewayFetchFileModule = null;
}

function deleteTempFile(uri) {
  if (!_gatewayFetchFileModule || !isFetchTempUri(uri)) return;
  try {
    _gatewayFetchFileModule.delete({ uri: uri, fail: function () {} });
  } catch (e) {}
}

export function isNativeFetchSupported() {
  if (!(systemFetch && typeof systemFetch.fetch === "function")) return false;
  // 部分机型（如小米手环 10 Pro）自带 @system.fetch，但无法访问宿主回环/局域网地址，
  // 本地 HTTP 与 AstroBox 互联通道会冲突，这类机型只能走网桥/互联。
  if (typeof global !== "undefined") {
    if (global.NATIVE_FETCH_SUPPORTED === false) return false;
    try {
      if (typeof global.isBridgeOnlyDevice === "function" && global.isBridgeOnlyDevice()) return false;
      if (typeof global.isXiaomiSmartBand10Pro === "function" && global.isXiaomiSmartBand10Pro()) return false;
    } catch (e) {}
  }
  return true;
}

/**
 * 专为本地网关/HTTP漫画源设计的原生 fetch。
 * 不受 preferBridge 手动开关影响；但设备级（如 10 Pro）不支持时直接拒绝，
 * 由调用方回退互联通道，避免本地 HTTP 与互联消息流互相干扰。
 *
 * @param {Object} params
 * @param {string} params.url
 * @param {string} [params.method="GET"]
 * @param {Object} [params.header={}]
 * @param {string|Object|ArrayBuffer} [params.data]
 * @param {string} [params.responseType="text"] - "text" 或 "file"
 * @param {Function} [params.success]
 * @param {Function} [params.fail]
 * @param {Function} [params.complete]
 * @returns {Promise<{code: number, statusCode: number, data: any, headers: Object}>}
 */
export function gatewayFetch(params) {
  return new Promise((resolve, reject) => {
    if (!isNativeFetchSupported()) {
      const err = new Error("Device does not support native fetch");
      err.code = -1;
      if (params.fail) params.fail(err.message, err.code);
      if (params.complete) params.complete();
      reject(err);
      return;
    }

    const {
      url,
      method = "GET",
      header = {},
      data,
      responseType = "text",
    } = params;

    let finished = false;
    const finish = (err, result) => {
      if (finished) return;
      finished = true;
      if (err) {
        if (params.fail) params.fail(err.message || String(err), err.code || 0);
        reject(err);
      } else {
        if (params.success) params.success(result);
        resolve(result);
      }
      if (params.complete) params.complete();
    };

    try {
      systemFetch.fetch({
        url: url,
        method: method,
        header: header,
        data: data,
        responseType: responseType,
        success: function (response) {
          const statusCode = getHttpStatus(response);
          const result = {
            ...response,
            statusCode: statusCode,
          };

          if (responseType === "file" && !isHttpSuccess(response)) {
            if (result.data) {
              deleteTempFile(result.data);
            }
            const httpErr = createHttpError(response);
            finish(httpErr);
            return;
          }

          finish(null, result);
        },
        fail: function (failData, code) {
          const errMsg = typeof failData === "string" ? failData : "Fetch failed with code: " + code;
          const err = new Error(errMsg);
          err.code = code;
          finish(err);
        },
      });
    } catch (e) {
      finish(e);
    }
  });
}
