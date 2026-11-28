import file from "@system.file";
import {
  readComics,
  readHistory,
  updateJsonFile,
  COMICS_URI,
  HISTORY_URI,
  SOURCES_URI,
  FILE_ERROR,
  acquireComicMutation,
  comicStorageIds,
  comicStorageId,
  comicChapterUri,
  scanComicStorage,
} from "./storage";
import { ensureUsingSourceValid } from "./api";

export const DELETE_PROTOCOL = 1;
const MAX_DELETE_RECORDS = 32;

function failure(code, message, extra = {}) {
  return { status: "failed", filesState: "unknown", indexState: "retained", code, message, ...extra };
}

export function validComicId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 512 &&
    id !== "." && id !== ".." && !/[\\/]/.test(id) &&
    !Array.from(id).some((character) => character.charCodeAt(0) < 32);
}

function io(method, options) {
  return new Promise((resolve, reject) => {
    file[method]({ ...options, success: resolve, fail: (data, code) => reject({ data, code }) });
  });
}

async function removeDirectory(uri, fallback) {
  try {
    await io("access", { uri });
  } catch (error) {
    if (error.code === FILE_ERROR.NOT_FOUND) return "missing";
    throw error;
  }
  try {
    await io("rmdir", { uri, recursive: true });
  } catch (error) {
    if (error.code === FILE_ERROR.NOT_FOUND) return "missing";
    if (!fallback) throw error;
    const info = await io("get", { uri, recursive: true });
    const files = [];
    const collect = (entries) => entries.forEach((entry) => {
      if (entry.type === "dir") collect(entry.subFiles || []);
      else files.push(entry.uri);
    });
    collect(info.subFiles || []);
    let removed = 0;
    let failed = 0;
    for (const path of files) {
      try { await io("delete", { uri: path }); removed++; }
      catch (e) { if (e.code !== FILE_ERROR.NOT_FOUND) failed++; }
    }
    if (failed) throw { code: "FILES_DELETE_FAILED", partial: removed > 0 };
    try { await io("rmdir", { uri, recursive: true }); }
    catch (e) {
      // Only NOT_FOUND proves absence. Other access failures retain the index.
      try { await io("access", { uri }); }
      catch (accessError) { if (accessError.code === FILE_ERROR.NOT_FOUND) return "removed"; throw accessError; }
      throw { code: e.code, partial: removed > 0 };
    }
  }
  return "removed";
}

function bumpComicsMutation() {
  if (typeof global !== "undefined") {
    global.__comicsMutationSeq = (global.__comicsMutationSeq || 0) + 1;
  }
}

function sharedStorageIds(list, id) {
  return new Set(list.filter((c) => c && c.id !== id).reduce((ids, c) =>
    ids.concat(c.storageId ? comicStorageIds(c) : [c.id]), []));
}

function changedIndexError() {
  const error = new Error("Comic changed during deletion");
  error.code = "INDEX_CHANGED";
  return error;
}

// Roots own the cover for the primary storage id and chapters for imported
// versions. Removal is all-or-nothing per root; callers commit the index only
// after every root is gone.
async function removeComicRoots(list, target, options) {
  const roots = target.storageId ? comicStorageIds(target) : [target.id];
  const shared = sharedStorageIds(list, target.id);
  if (roots.some((root) => shared.has(root))) throw { code: "SHARED_STORAGE" };
  let removedRoots = 0;
  try {
    for (const root of roots) {
      const result = await removeDirectory("internal://files/" + root + "/", options.fallback);
      if (result === "removed") removedRoots++;
    }
  } catch (e) {
    throw { code: e.code || "FILES_DELETE_FAILED", partial: removedRoots > 0 || !!e.partial };
  }
  return removedRoots ? "removed" : "missing";
}

function historyChanged(comicId, matcher) {
  const historyId = "local_" + comicId;
  return readHistory().then((list) => {
    if (!Array.isArray(list)) return;
    const matched = list.some((item) => item && item.id === historyId && matcher(item));
    if (!matched) return;
    return updateJsonFile(HISTORY_URI, [], (current) => {
      if (!Array.isArray(current)) return current;
      return current.filter((item) => !item || item.id !== historyId || !matcher(item));
    });
  }).catch((e) => {
    console.debug("章节阅读历史清理失败: " + (e && e.code));
  });
}

function removeLocalHistory(comicId) {
  return historyChanged(comicId, () => true);
}

// Remove only entries pointing at the deleted chapter numbers; other local
// chapters keep their reading position.
function cleanChapterHistory(comicId, chapterNums) {
  return historyChanged(comicId, (item) => {
    const num = item.chapterNum !== undefined ? item.chapterNum : item.chapter;
    return chapterNums.has(num);
  });
}

export async function deleteComicById(id, options = {}) {
  if (!validComicId(id)) return failure("INVALID_TARGET", "漫画 ID 无效");
  const lease = acquireComicMutation(id);
  if (!lease) return failure("TARGET_BUSY", "该漫画正在下载、导入或删除，请稍后重试");
  let name = "";
  try {
    let list;
    try { list = await readComics(true); }
    catch (e) { return failure("INDEX_READ_FAILED", "读取漫画索引失败", { ioCode: e.code }); }
    if (!Array.isArray(list)) return failure("INDEX_INVALID", "漫画索引格式无效");
    const targets = list.filter((c) => c && c.id === id);
    if (targets.length !== 1) return failure(targets.length ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND", "未找到唯一漫画条目，请重新读取");
    const target = targets[0];
    name = target.name || id;
    const fingerprint = JSON.stringify(target);
    let filesState;
    try {
      filesState = await removeComicRoots(list, target, options);
    }
    catch (e) {
      return failure("FILES_DELETE_FAILED", "删除失败，请重试", {
        status: e.partial ? "partial" : "failed", name, ioCode: e.code,
      });
    }
    try {
      await updateJsonFile(COMICS_URI, [], (current) => {
        if (!Array.isArray(current)) throw new Error("Invalid comic index");
        const matches = current.filter((c) => c && c.id === id);
        if (matches.length !== 1 || JSON.stringify(matches[0]) !== fingerprint) throw changedIndexError();
        return current.filter((c) => !c || c.id !== id);
      }, { requireValid: true });
    } catch (e) {
      return failure("INDEX_WRITE_FAILED", "文件已删除，但索引更新失败", {
        status: "partial", filesState, name, ioCode: e.code,
      });
    }
    await removeLocalHistory(id);
    bumpComicsMutation();
    return { status: "success", filesState, indexState: "removed", code: "DELETED", name, message: "已删除: " + name };
  } finally {
    lease.release();
  }
}

// Delete one or more downloaded chapters of a serial comic. Shared roots are
// never touched; the cover/root stays until the last chapter is gone, at which
// point the whole book is removed. `total_chapters` is the source's total and
// is preserved; `chapters.length` is the downloaded count.
export async function deleteChaptersById(id, chapterNums, options = {}) {
  if (!validComicId(id)) return failure("INVALID_TARGET", "漫画 ID 无效");
  if (!Array.isArray(chapterNums)) return failure("INVALID_TARGET", "章节号无效");
  const wanted = new Set();
  for (const value of chapterNums) {
    const num = typeof value === "string" ? parseInt(value, 10) : value;
    if (!Number.isSafeInteger(num) || num < 0) return failure("INVALID_TARGET", "章节号无效");
    wanted.add(num);
  }
  if (wanted.size === 0) return failure("INVALID_TARGET", "章节号无效");
  const lease = acquireComicMutation(id);
  if (!lease) return failure("TARGET_BUSY", "该漫画正在下载、导入或删除，请稍后重试");
  try {
    let list;
    try { list = await readComics(true); }
    catch (e) { return failure("INDEX_READ_FAILED", "读取漫画索引失败", { ioCode: e.code }); }
    if (!Array.isArray(list)) return failure("INDEX_INVALID", "漫画索引格式无效");
    const targets = list.filter((c) => c && c.id === id);
    if (targets.length !== 1) return failure(targets.length ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND", "未找到唯一漫画条目，请重新读取");
    const target = targets[0];
    const name = target.name || id;
    const fingerprint = JSON.stringify(target);
    const chapters = Array.isArray(target.chapters) ? target.chapters : [];
    const found = chapters.filter((chapter) => chapter && wanted.has(chapter.num));
    if (found.length === 0) return failure("TARGET_NOT_FOUND", "未找到要删除的章节，请重新读取");
    const remaining = chapters.filter((chapter) => !(chapter && wanted.has(chapter.num)));

    // A non-serial book has no chapter dimension, and deleting the last
    // remaining chapter must also remove the cover and book record.
    if (!target.is_serial || remaining.length === 0) {
      let filesState;
      try { filesState = await removeComicRoots(list, target, options); }
      catch (e) {
        return failure("FILES_DELETE_FAILED", "删除失败，请重试", {
          status: e.partial ? "partial" : "failed", name, ioCode: e.code,
        });
      }
      try {
        await updateJsonFile(COMICS_URI, [], (current) => {
          if (!Array.isArray(current)) throw new Error("Invalid comic index");
          const matches = current.filter((c) => c && c.id === id);
          if (matches.length !== 1 || JSON.stringify(matches[0]) !== fingerprint) throw changedIndexError();
          return current.filter((c) => !c || c.id !== id);
        }, { requireValid: true });
      } catch (e) {
        return failure("INDEX_WRITE_FAILED", "文件已删除，但索引更新失败", {
          status: "partial", filesState, name, ioCode: e.code,
        });
      }
      await removeLocalHistory(id);
      bumpComicsMutation();
      return {
        status: "success", filesState, indexState: "removed", code: "DELETED", name,
        deleted: found.map((chapter) => chapter.num), remaining: 0, bookRemoved: true,
        message: "已删除: " + name,
      };
    }

    // Shared roots may also host other books; only an identical chapter
    // directory is unsafe. Root pruning below still skips any shared root.
    const shared = sharedStorageIds(list, id);
    const otherChapterUris = new Set();
    list.filter((comic) => comic && comic.id !== id).forEach((comic) => {
      (comic.chapters || []).forEach((chapter) => {
        try { otherChapterUris.add(comicChapterUri(comic, chapter)); } catch (e) {}
      });
    });
    const rootsToPrune = new Set();
    for (const chapter of found) {
      let root;
      let uri;
      try {
        root = comicStorageId(target, chapter);
        uri = comicChapterUri(target, chapter);
      } catch (e) {
        return failure("INVALID_TARGET", "章节存储引用无效");
      }
      if (otherChapterUris.has(uri)) return failure("SHARED_STORAGE", "该章节目录与其他漫画共用，无法单独删除");
      rootsToPrune.add(root);
    }

    const failed = [];
    const confirmed = [];
    for (const chapter of found) {
      try {
        await removeDirectory(comicChapterUri(target, chapter) + "/", options.fallback);
        confirmed.push(chapter);
      } catch (e) {
        failed.push({ num: chapter.num, code: e.code || "FILES_DELETE_FAILED" });
      }
    }
    if (confirmed.length === 0) {
      return failure("FILES_DELETE_FAILED", "删除失败，请重试", {
        name, ioCode: failed[0] && failed[0].code,
      });
    }

    const confirmedNums = new Set(confirmed.map((chapter) => chapter.num));
    const nextChapters = chapters.filter((chapter) => !(chapter && confirmedNums.has(chapter.num)));

    // Imported versions may live in per-chapter roots. Prune roots that no
    // longer hold anything, but keep the primary root for the cover.
    let primaryRoot = target.id;
    try { primaryRoot = comicStorageId(target); } catch (e) {}
    const remainingRoots = new Set([primaryRoot]);
    nextChapters.forEach((chapter) => {
      try { remainingRoots.add(comicStorageId(target, chapter)); } catch (e) {}
    });
    for (const root of rootsToPrune) {
      if (root === primaryRoot || remainingRoots.has(root) || shared.has(root)) continue;
      await removeDirectory("internal://files/" + root + "/", options.fallback).catch(() => {});
    }

    // Physical size is authoritative; drop stale metadata and let the shelf
    // rescan if the scan itself fails.
    let scannedSize;
    try {
      scannedSize = (await scanComicStorage({ ...target, chapters: nextChapters })).size;
    } catch (e) {
      scannedSize = undefined;
    }

    try {
      await updateJsonFile(COMICS_URI, [], (current) => {
        if (!Array.isArray(current)) throw new Error("Invalid comic index");
        const matches = current.filter((c) => c && c.id === id);
        if (matches.length !== 1 || JSON.stringify(matches[0]) !== fingerprint) throw changedIndexError();
        return current.map((comic) => {
          if (!comic || comic.id !== id) return comic;
          const next = { ...comic, chapters: nextChapters };
          next.page_count = nextChapters.reduce((sum, chapter) =>
            sum + (Number(chapter.page_count) || Number(chapter.downloaded) || 0), 0);
          if (typeof scannedSize === "number") next.size = scannedSize;
          else delete next.size;
          return next;
        });
      }, { requireValid: true });
    } catch (e) {
      return failure("INDEX_WRITE_FAILED", "章节已删除，但索引更新失败", {
        status: "partial", filesState: failed.length ? "partial" : "removed", name,
        deleted: Array.from(confirmedNums), ioCode: e.code,
      });
    }

    await cleanChapterHistory(id, confirmedNums);
    bumpComicsMutation();
    if (failed.length) {
      return {
        status: "partial", filesState: "partial", indexState: "updated", code: "CHAPTER_PARTIAL", name,
        deleted: Array.from(confirmedNums), failed: failed.map((item) => item.num),
        remaining: nextChapters.length, message: "部分章节删除失败，请重试",
      };
    }
    return {
      status: "success", filesState: "removed", indexState: "updated", code: "CHAPTER_DELETED", name,
      deleted: Array.from(confirmedNums), remaining: nextChapters.length,
      message: "已删除 " + confirmedNums.size + " 章",
    };
  } finally {
    lease.release();
  }
}

export function deleteChapterById(id, chapterNum, options = {}) {
  return deleteChaptersById(id, [chapterNum], options);
}

export async function deleteSourceByKey(key) {
  if (typeof key !== "string" || !key || key.length > 512 || key === "using") return failure("INVALID_TARGET", "漫画源 key 无效");
  let name = key;
  try {
    await updateJsonFile(SOURCES_URI, [], (list) => {
      if (!Array.isArray(list) || list.some((s) => !s || typeof s !== "object" || Object.keys(s).length !== 1)) throw new Error("Invalid sources");
      const targets = list.filter((s) => Object.keys(s)[0] === key);
      if (targets.length !== 1) throw { targetMissing: true };
      name = (targets[0][key] && targets[0][key].name) || key;
      return list.filter((s) => Object.keys(s)[0] !== key);
    }, { requireValid: true });
  } catch (e) {
    return failure(e.targetMissing ? "TARGET_NOT_FOUND" : "INDEX_WRITE_FAILED",
      e.targetMissing ? "未找到唯一漫画源，请重新读取" : "删除失败，请重试", { filesState: "not_applicable", ioCode: e.code });
  }
  try {
    delete global.API_SETTING[key];
    ensureUsingSourceValid();
  } catch (e) {
    return failure("MEMORY_UPDATE_FAILED", "配置已删除，但当前源更新失败，请重新打开应用核实", {
      status: "partial", indexState: "removed", filesState: "not_applicable", name,
    });
  }
  return { status: "success", indexState: "removed", filesState: "not_applicable", code: "DELETED", name, message: "已删除漫画源: " + name };
}

// Injectable controller used by the real bridge and protocol tests. Records survive
// bridge recreation/refresh, but never claim durable exactly-once across app restarts.
export function createDeleteController(execute) {
  let session = "";
  const records = new Map();
  const trim = () => {
    for (const [id, record] of records) {
      if (records.size < MAX_DELETE_RECORDS) break;
      if (record.session !== session && record.result.status !== "processing") records.delete(id);
    }
  };
  const identity = (msg) => msg.kind === "comic" ? msg.comicId : msg.sourceKey;
  const same = (record, msg, requestSession) => record.session === requestSession && record.kind === msg.kind && record.target === identity(msg);
  const envelope = (msg, requestSession, result) => ({
    type: "delete_result", protocol: DELETE_PROTOCOL, session: requestSession,
    requestId: msg.requestId, kind: msg.kind,
    ...(msg.kind === "comic" ? { comicId: msg.comicId } : { sourceKey: msg.sourceKey }), ...result,
  });
  return {
    beginSession(value) { session = typeof value === "string" ? value : ""; trim(); },
    handle(msg, send) {
      const query = msg.type === "delete_status";
      const requestSession = query ? msg.requestSession : msg.session;
      const requestError = (code, message) => failure(code, message, query ? { status: "unknown", indexState: "unknown" } : {});
      if (msg.protocol !== DELETE_PROTOCOL || typeof msg.requestId !== "string" || !/^[\w-]{1,128}$/.test(msg.requestId) ||
          typeof requestSession !== "string" || !requestSession || requestSession.length > 128 ||
          !["comic", "source"].includes(msg.kind) ||
          (msg.kind === "comic" ? !validComicId(msg.comicId) : typeof msg.sourceKey !== "string" || !msg.sourceKey || msg.sourceKey.length > 512 || msg.sourceKey === "using")) {
        send(envelope(msg, requestSession, requestError("INVALID_REQUEST", "删除请求参数无效")));
        return;
      }
      const existing = records.get(msg.requestId);
      if (existing && !same(existing, msg, requestSession)) {
        send(envelope(msg, requestSession, requestError("REQUEST_CONFLICT", "请求 ID 对应另一目标")));
        return;
      }
      // Queries need a current connection; execution duplicates may replay the old
      // result. Evicted requests cannot execute again through their retired session.
      if ((!existing || query) && (!session || msg.session !== session)) {
        send(envelope(msg, requestSession, requestError("SESSION_EXPIRED", "删除会话已失效，请重新读取")));
        return;
      }
      if (existing) { send(envelope(msg, requestSession, existing.result)); return; }
      if (query) {
        send(envelope(msg, requestSession, { status: "unknown", code: "RESULT_UNKNOWN", filesState: "unknown", indexState: "unknown", message: "设备没有此请求的结果，请重新读取核实" }));
        return;
      }
      trim();
      if (records.size >= MAX_DELETE_RECORDS) {
        send(envelope(msg, requestSession, failure("REQUEST_LIMIT", "删除请求记录已满，请重新握手")));
        return;
      }
      const record = { session: requestSession, kind: msg.kind, target: identity(msg),
        result: { status: "processing", filesState: "unknown", indexState: "unknown", code: "DELETING", message: "设备正在删除" } };
      records.set(msg.requestId, record); // before any asynchronous work
      Promise.resolve().then(() => execute(msg)).catch(() => failure("DELETE_ERROR", "设备删除异常，请重新读取核实", { status: "unknown", indexState: "unknown" }))
        .then((result) => { record.result = result; send(envelope(msg, requestSession, result)); });
    },
  };
}

export const deviceDeletes = createDeleteController((msg) => msg.kind === "comic"
  ? deleteComicById(msg.comicId) : deleteSourceByKey(msg.sourceKey));
