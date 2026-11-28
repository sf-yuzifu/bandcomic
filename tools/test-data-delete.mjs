// Exercise the real delete executor, storage queue/atomic writes and request controller.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const source = (name) => fs.readFileSync(new URL("../src/components/" + name, import.meta.url), "utf8");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const clone = (value) => JSON.parse(JSON.stringify(value));

function harness() {
  const files = new Map(), dirs = new Set(), calls = [], pending = [], results = [];
  const h = { files, dirs, calls, pending, results, fault: null, hold: null };
  const path = (uri) => uri.replace(/\/$/, "");
  const dispatch = (method, options, work) => {
    calls.push({ method, uri: options.uri || options.dstUri });
    const finish = () => {
      const code = h.fault && h.fault(method, options);
      if (code) options.fail("injected", code);
      else work();
    };
    if (h.hold && h.hold(method, options)) pending.push({ method, options, finish });
    else finish();
  };
  const file = {
    readText(o) { dispatch("readText", o, () => files.has(o.uri) ? o.success({ text: files.get(o.uri) }) : o.fail("missing", 301)); },
    writeText(o) { dispatch("writeText", o, () => { files.set(o.uri, o.text); o.success(); }); },
    move(o) { dispatch("move", o, () => {
      if (!files.has(o.srcUri)) { o.fail("missing", 301); return; }
      files.set(o.dstUri, files.get(o.srcUri)); files.delete(o.srcUri); o.success();
    }); },
    delete(o) { dispatch("delete", o, () => { files.delete(o.uri); o.success(); }); },
    access(o) { dispatch("access", o, () => files.has(o.uri) || dirs.has(path(o.uri)) ? o.success() : o.fail("missing", 301)); },
    rmdir(o) { dispatch("rmdir", o, () => {
      const root = path(o.uri);
      if (!dirs.has(root)) { o.fail("missing", 301); return; }
      for (const key of [...files.keys()]) if (key.startsWith(root + "/")) files.delete(key);
      for (const key of [...dirs]) if (key === root || key.startsWith(root + "/")) dirs.delete(key);
      o.success();
    }); },
    get(o) { dispatch("get", o, () => {
      const root = path(o.uri);
      if (!dirs.has(root)) { o.fail("missing", 301); return; }
      o.success({ subFiles: [...files.keys()].filter((key) => key.startsWith(root + "/")).map((uri) => ({ uri, type: "file" })) });
    }); },
  };
  const global = { API_SETTING: {}, DEFAULT_API_SETTING: { Default: { name: "Default" } } };
  const context = vm.createContext({ file, global, console: { debug() {}, warn() {}, error() {} } });
  const strip = (code) => code.replace(/^import[\s\S]*?;\r?\n/gm, "").replace(/^export /gm, "");
  vm.runInContext(strip(source("storage.js")), context);
  vm.runInContext(source("api.js").match(/export function ensureUsingSourceValid\(\) \{[\s\S]*?\n\}/)[0].replace("export ", ""), context);
  vm.runInContext(strip(source("dataDelete.js")) + "\nglobalThis.hooks = { deviceDeletes, createDeleteController, deleteComicById, deleteChaptersById, deleteChapterById, acquireComicMutation, updateComicMeta, comicChapterUri };", context);
  h.hooks = context.hooks;
  h.global = global;
  h.book = (id, name = "Same") => {
    const list = JSON.parse(files.get("internal://files/comics.json") || "[]");
    list.push({ id, name }); files.set("internal://files/comics.json", JSON.stringify(list));
    dirs.add("internal://files/" + id); files.set("internal://files/" + id + "/1", "page");
  };
  h.books = () => JSON.parse(files.get("internal://files/comics.json"));
  h.session = (id) => h.hooks.deviceDeletes.beginSession(id);
  h.request = (fields = {}) => ({ type: "delete_item", protocol: 1, session: "hs1", requestId: "del_1", kind: "comic", comicId: "one", ...fields });
  h.send = (msg) => h.hooks.deviceDeletes.handle(msg, (result) => results.push(clone(result)));
  h.finish = async () => { assert.ok(pending.length); pending.shift().finish(); await tick(); };
  return h;
}

test("same-name comics: only specified full ID is removed; success waits for rmdir and atomic index commit", async () => {
  const h = harness(); h.book("one"); h.book("two"); h.session("hs1");
  h.hold = (method) => method === "rmdir" || method === "writeText";
  h.send(h.request({ comicId: "two" })); await tick();
  assert.equal(h.results.length, 0);
  assert.equal(h.pending[0].options.uri, "internal://files/two/");
  await h.finish();
  assert.equal(h.results.length, 0, "file removal is not index commit");
  assert.equal(h.books().length, 2);
  await h.finish();
  assert.equal(h.results[0].status, "success");
  assert.deepEqual(h.books().map((b) => b.id), ["one"]);
  assert.ok(h.files.has("internal://files/one/1"));
  assert.ok(!h.files.has("internal://files/two/1"));
});

for (const method of ["access", "rmdir"]) {
  test(method + " I/O failure retains the retryable index and never reports success", async () => {
    const h = harness(); h.book("one"); h.session("hs1");
    h.fault = (op) => op === method ? 300 : null;
    h.send(h.request()); await tick();
    assert.equal(h.results[0].status, "failed");
    assert.equal(h.books().length, 1);
    assert.ok(h.files.has("internal://files/one/1"));
  });
}

test("index failure is partial; a new retry removes the retained record after confirming directory absence", async () => {
  const h = harness(); h.book("one"); h.session("hs1");
  h.fault = (method) => method === "writeText" ? 300 : null;
  h.send(h.request()); await tick();
  assert.equal(h.results[0].status, "partial");
  assert.equal(h.results[0].filesState, "removed");
  assert.equal(h.books().length, 1);
  h.fault = null;
  h.send(h.request({ requestId: "del_retry" })); await tick();
  assert.equal(h.results[1].status, "success");
  assert.equal(h.results[1].filesState, "missing");
  assert.deepEqual(h.books(), []);
});

test("duplicate pending/completed messages and conflicts never execute another deletion", async () => {
  const h = harness(); h.book("one"); h.book("two"); h.session("hs1");
  h.hold = (method) => method === "rmdir";
  h.send(h.request()); await tick();
  h.send(h.request());
  assert.equal(h.results[0].status, "processing");
  h.send(h.request({ comicId: "two" }));
  assert.equal(h.results[1].code, "REQUEST_CONFLICT");
  await h.finish();
  h.send(h.request());
  assert.equal(h.results.at(-1).status, "success");
  assert.equal(h.calls.filter((c) => c.method === "rmdir").length, 1);
  assert.deepEqual(h.books().map((b) => b.id), ["two"]);
});

test("refresh handshake preserves an in-flight request and lost result can be queried using original identity", async () => {
  const h = harness(); h.book("one"); h.session("hs1");
  h.hold = (method) => method === "rmdir";
  h.send(h.request()); await tick(); h.session("hs2");
  await h.finish();
  h.results.length = 0; // final result lost
  h.send(h.request({ type: "delete_status", session: "hs2", requestSession: "hs1" }));
  assert.equal(h.results[0].status, "success");
  assert.equal(h.results[0].session, "hs1");
  assert.equal(h.calls.filter((c) => c.method === "rmdir").length, 1);
});

test("unknown result after device restart is not a new execution; old session cannot delete re-created content", async () => {
  const h = harness(); h.book("one"); h.session("hs1");
  h.send(h.request()); await tick(); h.book("one", "New copy");
  const restarted = h.hooks.createDeleteController(() => { throw new Error("must not execute"); });
  restarted.beginSession("hs2");
  const results = [];
  restarted.handle(h.request({ type: "delete_status", session: "hs2", requestSession: "hs1" }), (r) => results.push(r));
  restarted.handle(h.request(), (r) => results.push(r));
  assert.equal(results[0].status, "unknown");
  assert.equal(results[1].code, "SESSION_EXPIRED");
  assert.ok(h.files.has("internal://files/one/1"));
});

test("bounded request cache never evicts active-session identities into re-execution", async () => {
  const h = harness(); let executed = 0;
  const controller = h.hooks.createDeleteController(() => { executed++; return { status: "success" }; });
  controller.beginSession("hs1");
  for (let i = 0; i < 32; i++) { controller.handle(h.request({ requestId: "req_" + i }), () => {}); await tick(); }
  const results = [];
  controller.handle(h.request({ requestId: "req_32" }), (r) => results.push(r));
  controller.beginSession("hs2");
  controller.handle(h.request({ requestId: "req_0" }), (r) => results.push(r));
  assert.equal(executed, 32);
  assert.equal(results[0].code, "REQUEST_LIMIT");
  assert.equal(results[1].code, "SESSION_EXPIRED");
});

test("same-name sources are deleted only by exact key; disk and using pointer are committed before success", async () => {
  const h = harness();
  h.files.set("internal://files/sources.json", JSON.stringify([{ A: { name: "Same" } }, { B: { name: "Same" } }]));
  h.global.API_SETTING = { using: "B", A: { name: "Same" }, B: { name: "Same" } };
  h.session("hs1"); h.hold = (method) => method === "writeText";
  h.send(h.request({ kind: "source", comicId: undefined, sourceKey: "B" })); await tick();
  assert.equal(h.results.length, 0);
  assert.ok(h.global.API_SETTING.B);
  await h.finish();
  assert.equal(h.results[0].status, "success");
  assert.equal(h.global.API_SETTING.using, "A");
  assert.ok(!h.global.API_SETTING.B);
  assert.deepEqual(JSON.parse(h.files.get("internal://files/sources.json")), [{ A: { name: "Same" } }]);
});

test("source commit failure retains disk and memory; no false successful deletion", async () => {
  const h = harness(); h.files.set("internal://files/sources.json", '[{"A":{"name":"Same"}}]');
  h.global.API_SETTING = { using: "A", A: { name: "Same" } }; h.session("hs1");
  h.fault = (method) => method === "writeText" ? 300 : null;
  h.send(h.request({ kind: "source", sourceKey: "A" })); await tick();
  assert.equal(h.results[0].status, "failed");
  assert.ok(h.global.API_SETTING.A);
  assert.equal(JSON.parse(h.files.get("internal://files/sources.json")).length, 1);
});

test("malformed, missing and ambiguous targets never fall back to a matching name or arbitrary directory", async () => {
  const h = harness(); h.book("one"); h.session("hs1");
  for (const [requestId, comicId] of [["a", undefined], ["b", "../one"], ["c", "missing"]]) {
    h.send(h.request({ requestId, comicId, name: "Same" })); await tick();
    assert.equal(h.results.at(-1).status, "failed");
  }
  h.book("one"); h.send(h.request({ requestId: "d" })); await tick();
  assert.equal(h.results.at(-1).code, "TARGET_AMBIGUOUS");
  assert.equal(h.calls.filter((c) => c.method === "rmdir").length, 0);
});

test("a damaged index is not treated as an empty valid deletion target", async () => {
  const h = harness(); h.book("one"); h.files.set("internal://files/comics.json", "{broken"); h.session("hs1");
  h.send(h.request()); await tick();
  assert.equal(h.results[0].code, "INDEX_READ_FAILED");
  assert.ok(h.files.has("internal://files/one/1"));
  assert.equal(h.files.get("internal://files/comics.json.bad"), "{broken");
});

test("target write ownership survives parent release until native callback; delete returns busy", async () => {
  const h = harness(); h.book("one"); h.session("hs1");
  const lease = h.hooks.acquireComicMutation("one");
  const finishNative = lease.retain(); lease.release();
  h.send(h.request()); await tick();
  assert.equal(h.results[0].code, "TARGET_BUSY");
  finishNative();
  h.send(h.request({ requestId: "retry" })); await tick();
  assert.equal(h.results[1].status, "success");
});

test("device-page fallback retains the index when partial files or final access fail", async () => {
  const h = harness(); h.book("one");
  h.files.set("internal://files/one/2", "page2");
  h.fault = (method, options) => method === "rmdir" || (method === "delete" && options.uri.endsWith("/2")) ? 300 : null;
  const result = await h.hooks.deleteComicById("one", { fallback: true });
  assert.equal(result.status, "partial");
  assert.equal(h.books().length, 1);
  assert.ok(h.files.has("internal://files/one/2"));
});

test("late bookshelf scan metadata cannot recreate an index entry after a confirmed deletion", async () => {
  const h = harness(); h.book("one"); h.session("hs1");
  h.send(h.request()); await tick();
  assert.equal(h.results[0].status, "success");
  await h.hooks.updateComicMeta("one", (record) => ({ ...record, chapters:[{ downloaded:1 }] }), { requireExisting:true });
  assert.deepEqual(h.books(), []);
});

test("a stale result query cannot turn an executing deletion into a terminal failure", async () => {
  const h = harness(); h.book("one"); h.session("hs1"); h.hold = (method) => method === "rmdir";
  h.send(h.request()); await tick(); h.session("hs2");
  h.send(h.request({ type:"delete_status", requestSession:"hs1", session:"stale-query" }));
  assert.equal(h.results[0].status, "unknown");
  assert.equal(h.results[0].code, "SESSION_EXPIRED");
  await h.finish();
  assert.equal(h.results.at(-1).status, "success");
});

test("unexpected executor exception preserves unknown outcome instead of asserting no deletion happened", async () => {
  const h = harness();
  const controller = h.hooks.createDeleteController(() => { throw new Error("unexpected"); });
  controller.beginSession("hs1");
  const results = [];
  controller.handle(h.request(), (r) => results.push(r)); await tick();
  assert.equal(results[0].status, "unknown");
  assert.equal(results[0].indexState, "unknown");
});

function seedSerial(h, comic) {
  h.files.set("internal://files/comics.json", JSON.stringify([comic]));
  (comic.chapters || []).forEach((chapter) => {
    const root = chapter.storageId || comic.storageId || comic.id;
    h.dirs.add("internal://files/" + root);
    const dir = "internal://files/" + root + "/" + chapter.num + "　" + chapter.name;
    h.dirs.add(dir);
    h.files.set(dir + "/1", "page");
  });
}

test("chapter delete removes only the target directory, keeps cover/root and total_chapters, cleans local history", async () => {
  const h = harness();
  seedSerial(h, {
    id: "c1", name: "Serial", is_serial: true, total_chapters: 3, page_count: 60, size: 999,
    chapters: [
      { num: 1, name: "A", page_count: 20, downloaded: 20 },
      { num: 2, name: "B", page_count: 20, downloaded: 19 },
      { num: 3, name: "C", page_count: 20, downloaded: 20 },
    ],
  });
  h.files.set("internal://files/c1/cover", "cover");
  h.files.set("internal://files/history.json", JSON.stringify([
    { id: "local_c1", originalId: "c1", chapter: 2, chapterNum: 2, page: 5 },
    { id: "online_source_x", originalId: "x", chapter: 2, page: 1 },
  ]));

  const result = await h.hooks.deleteChaptersById("c1", [2]);
  assert.equal(result.status, "success");
  assert.deepEqual(Array.from(result.deleted), [2]);
  assert.equal(result.remaining, 2);
  const book = h.books()[0];
  assert.equal(book.total_chapters, 3, "total_chapters is the source total, not the downloaded count");
  assert.deepEqual(book.chapters.map((c) => c.num), [1, 3]);
  assert.equal(book.page_count, 40);
  assert.equal(typeof book.size, "number");
  assert.ok(h.files.has("internal://files/c1/cover"));
  assert.ok(h.files.has("internal://files/c1/1　A/1"));
  assert.ok(!h.files.has("internal://files/c1/2　B/1"));
  assert.ok(h.files.has("internal://files/c1/3　C/1"));
  assert.deepEqual(JSON.parse(h.files.get("internal://files/history.json")).map((item) => item.id), ["online_source_x"]);
  assert.ok(h.global.__comicsMutationSeq > 0);
});

test("deleting the last downloaded chapter removes the book, cover and root", async () => {
  const h = harness();
  seedSerial(h, {
    id: "c1", name: "Serial", is_serial: true, total_chapters: 9, page_count: 2,
    chapters: [{ num: 5, name: "E", page_count: 2, downloaded: 2 }],
  });
  h.files.set("internal://files/c1/cover", "cover");
  h.files.set("internal://files/history.json", JSON.stringify([
    { id: "local_c1", originalId: "c1", chapter: 5, chapterNum: 5, page: 1 },
  ]));

  const result = await h.hooks.deleteChaptersById("c1", [5]);
  assert.equal(result.status, "success");
  assert.equal(result.bookRemoved, true);
  assert.equal(result.remaining, 0);
  assert.deepEqual(h.books(), []);
  assert.ok(!h.dirs.has("internal://files/c1"));
  assert.ok(!h.files.has("internal://files/c1/cover"));
  assert.deepEqual(JSON.parse(h.files.get("internal://files/history.json")), []);
});

test("multi-root chapter deletion prunes empty version roots but keeps primary cover and shared roots", async () => {
  const h = harness();
  const comic = {
    id: "c1", storageId: "rootA", name: "Multi", is_serial: true, total_chapters: 3,
    chapters: [
      { num: 1, name: "A", page_count: 2, downloaded: 2, storageId: "stage1" },
      { num: 2, name: "B", page_count: 2, downloaded: 2, storageId: "stage2" },
      { num: 3, name: "C", page_count: 2, downloaded: 2, storageId: "rootA" },
    ],
  };
  seedSerial(h, comic);
  h.files.set("internal://files/comics.json", JSON.stringify([comic, { id: "c2", name: "Other", storageId: "stage2" }]));
  h.files.set("internal://files/rootA/cover", "cover");

  const first = await h.hooks.deleteChaptersById("c1", [1]);
  assert.equal(first.status, "success");
  assert.ok(!h.dirs.has("internal://files/stage1"), "per-chapter root no longer referenced is pruned");
  assert.ok(h.files.has("internal://files/rootA/cover"), "primary root keeps the cover");
  assert.ok(h.dirs.has("internal://files/stage2"), "root still referenced by another book is untouched");

  const shared = await h.hooks.deleteChaptersById("c1", [2]);
  assert.equal(shared.status, "success");
  assert.ok(!h.files.has("internal://files/stage2/2　B/1"));
  assert.ok(h.dirs.has("internal://files/stage2"), "shared root itself is never pruned");
  assert.deepEqual(h.books()[0].chapters.map((c) => c.num), [3]);

  const last = await h.hooks.deleteChaptersById("c1", [3]);
  assert.equal(last.status, "success");
  assert.equal(last.bookRemoved, true);
  assert.ok(!h.dirs.has("internal://files/rootA"));
  assert.ok(h.dirs.has("internal://files/stage2"), "other book's root survives whole-book cleanup");
});

test("a chapter directory used by another comic is rejected before any file removal", async () => {
  const h = harness();
  const comic = {
    id: "c1", name: "Shared", is_serial: true, total_chapters: 2,
    chapters: [
      { num: 1, name: "A", page_count: 1, downloaded: 1 },
      { num: 2, name: "B", page_count: 1, downloaded: 1 },
    ],
  };
  seedSerial(h, comic);
  h.files.set("internal://files/comics.json", JSON.stringify([comic, {
    id: "c2", name: "Other", is_serial: true, total_chapters: 1, storageId: "c1",
    chapters: [{ num: 1, name: "A", page_count: 1, downloaded: 1 }],
  }]));
  const result = await h.hooks.deleteChaptersById("c1", [1]);
  assert.equal(result.status, "failed");
  assert.equal(result.code, "SHARED_STORAGE");
  assert.ok(h.files.has("internal://files/c1/1　A/1"));
  assert.deepEqual(h.books()[0].chapters.map((c) => c.num), [1, 2]);
});

test("chapter index write failure is partial and a retry finalizes without touching other chapters", async () => {
  const h = harness();
  seedSerial(h, {
    id: "c1", name: "Serial", is_serial: true, total_chapters: 2,
    chapters: [
      { num: 1, name: "A", page_count: 1, downloaded: 1 },
      { num: 2, name: "B", page_count: 1, downloaded: 1 },
    ],
  });
  h.fault = (method) => method === "writeText" ? 300 : null;
  const failed = await h.hooks.deleteChaptersById("c1", [1]);
  assert.equal(failed.status, "partial");
  assert.equal(failed.filesState, "removed");
  assert.deepEqual(h.books()[0].chapters.map((c) => c.num), [1, 2]);
  assert.ok(!h.files.has("internal://files/c1/1　A/1"));

  h.fault = null;
  const retried = await h.hooks.deleteChaptersById("c1", [1]);
  assert.equal(retried.status, "success");
  assert.deepEqual(h.books()[0].chapters.map((c) => c.num), [2]);
  assert.ok(h.files.has("internal://files/c1/2　B/1"));
});

test("non-serial chapter deletion is equivalent to deleting the whole book", async () => {
  const h = harness();
  h.files.set("internal://files/comics.json", JSON.stringify([{
    id: "one", name: "Single", is_serial: false, page_count: 2,
    chapters: [{ num: 0, name: "", page_count: 2, downloaded: 2 }],
  }]));
  h.dirs.add("internal://files/one");
  h.files.set("internal://files/one/1", "page");
  h.files.set("internal://files/one/2", "page");

  const result = await h.hooks.deleteChaptersById("one", [0]);
  assert.equal(result.status, "success");
  assert.equal(result.bookRemoved, true);
  assert.deepEqual(h.books(), []);
  assert.ok(!h.dirs.has("internal://files/one"));
});
