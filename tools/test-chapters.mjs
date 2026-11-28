// Mount the real chapter selection/manage page with fake Vela file APIs.
// Covers both the download-selection handoff and chapter deletion refresh.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const strip = (code) => code.replace(/^import[\s\S]*?;\r?\n/gm, "").replace(/^export \{[^\n]*;\r?\n/gm, "").replace(/^export /gm, "");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const clone = (value) => JSON.parse(JSON.stringify(value));

const pageSource = read("../src/pages/chapters/chapters.ux").match(/<script>([\s\S]*?)<\/script>/)[1];

function harness() {
  const h = { files: new Map(), dirs: new Set(), routes: [], toasts: [], gc: 0, back: 0 };
  const path = (uri) => uri.replace(/\/$/, "");
  const scan = (root) => [
    ...[...h.dirs].filter((dir) => dir.startsWith(root + "/") && !dir.slice(root.length + 1).includes("/"))
      .map((uri) => ({ uri, type: "dir", subFiles: scan(uri) })),
    ...[...h.files].filter(([uri]) => uri.startsWith(root + "/") && !uri.slice(root.length + 1).includes("/"))
      .map(([uri, bytes]) => ({ uri, type: "file", length: bytes.length })),
  ];
  const file = {
    readText(o) { h.files.has(o.uri) ? o.success({ text: h.files.get(o.uri) }) : o.fail("missing", 301); },
    writeText(o) { h.files.set(o.uri, o.text); o.success(); },
    move(o) {
      if (!h.files.has(o.srcUri)) { o.fail("missing", 301); return; }
      h.files.set(o.dstUri, h.files.get(o.srcUri));
      h.files.delete(o.srcUri);
      o.success();
    },
    delete(o) { h.files.delete(o.uri); if (o.success) o.success(); },
    access(o) { h.files.has(o.uri) || h.dirs.has(path(o.uri)) ? o.success() : o.fail("missing", 301); },
    rmdir(o) {
      const root = path(o.uri);
      if (!h.dirs.has(root)) { o.fail("missing", 301); return; }
      for (const key of [...h.files.keys()]) if (key.startsWith(root + "/")) h.files.delete(key);
      for (const key of [...h.dirs]) if (key === root || key.startsWith(root + "/")) h.dirs.delete(key);
      o.success();
    },
    get(o) {
      const root = path(o.uri);
      if (h.dirs.has(root)) { o.success({ type: "dir", subFiles: scan(root) }); return; }
      if (h.files.has(root)) { o.success({ type: "file", length: h.files.get(root).length }); return; }
      o.fail("missing", 301);
    },
  };
  const global = {
    API_SETTING: { using: "src", src: { apiUrl: "https://source.test", photoPath: "/photo/<id>/<chapter>" } },
    APP_SETTING: {},
    getTime: () => "12:00",
    createConfirmGuard: () => () => true,
    runGC: () => { h.gc++; },
  };
  const quiet = { debug() {}, warn() {}, error() {} };
  const context = vm.createContext({
    global, file, console: quiet, Promise, URL,
    router: {
      push: (route) => h.routes.push(route),
      replace: (route) => h.routes.push(route),
      back: () => { h.back++; },
    },
    prompt: { showToast: (toast) => h.toasts.push(toast) },
    setTimeout, clearTimeout,
  });
  vm.runInContext(strip(read("../src/components/routerParams.js")), context);
  vm.runInContext(strip(read("../src/components/storage.js")), context);
  vm.runInContext(strip(read("../src/components/dataDelete.js")), context);
  vm.runInContext(
    "global.$route = { parseParam, serializeParams };" +
    "global.$storage = { readComics, scanComicStorage };" +
    "global.$delete = { deleteChaptersById };" +
    "global.$api = { getSourceContext: () => ({ key: 'src' }) };",
    context
  );
  vm.runInContext(pageSource.replace(/^import .*;\r?\n/gm, "")
    .replace("export default ", "globalThis.definition = "), context);
  const t = (key, values) => key + (values ? JSON.stringify(values) : "");
  h.mount = (params) => Object.assign({}, context.definition, clone(context.definition.private), {
    $t: t,
    $element: () => ({ scrollTo() {}, scrollBy() {} }),
  }, params);
  h.books = () => JSON.parse(h.files.get("internal://files/comics.json") || "[]");
  h.seed = (comic) => {
    h.files.set("internal://files/comics.json", JSON.stringify([comic]));
    (comic.chapters || []).forEach((chapter) => {
      const root = "internal://files/" + (chapter.storageId || comic.storageId || comic.id);
      h.dirs.add(root);
      const dir = root + "/" + chapter.num + "　" + chapter.name;
      h.dirs.add(dir);
      for (let page = 1; page <= (chapter.page_count || 0); page++) {
        h.files.set(dir + "/" + page, "page" + page);
      }
    });
  };
  return h;
}

async function settle() {
  for (let i = 0; i < 4; i++) await tick();
}

test("chapters delete mode lists serial chapters, deletes the selection, refreshes and backs out on the last chapter", async () => {
  const h = harness();
  h.seed({
    id: "c1", name: "Serial", is_serial: true, total_chapters: 3, page_count: 6, size: 300,
    chapters: [
      { num: 1, name: "A", page_count: 2, downloaded: 2 },
      { num: 2, name: "B", page_count: 2, downloaded: 2 },
      { num: 3, name: "C", page_count: 2, downloaded: 2 },
    ],
  });
  h.files.set("internal://files/c1/cover", "cover");
  h.files.set("internal://files/history.json", JSON.stringify([
    { id: "local_c1", originalId: "c1", chapter: 2, chapterNum: 2, page: 1 },
  ]));

  const page = h.mount({ mode: "delete", comicId: "c1" });
  await page.onInit();
  await settle();
  assert.deepEqual(Array.from(page.chapterList.map((chapter) => chapter.num)), [1, 2, 3]);
  assert.equal(page.total_chapters, 3);
  assert.equal(page.chapterList[0].dlState, "dl-full");

  page.toggleChapter(2);
  assert.equal(page.selectedChapters.length, 1);
  page.confirmAction();
  await settle();
  assert.equal(h.books()[0].total_chapters, 3);
  assert.deepEqual(h.books()[0].chapters.map((chapter) => chapter.num), [1, 3]);
  assert.deepEqual(Array.from(page.chapterList.map((chapter) => chapter.num)), [1, 3]);
  assert.equal(h.back, 0);
  assert.ok(h.files.has("internal://files/c1/cover"));
  assert.deepEqual(JSON.parse(h.files.get("internal://files/history.json")), []);

  page.selectAll();
  assert.deepEqual(Array.from(page.selectedChapters), [1, 3]);
  page.confirmAction();
  await settle();
  assert.deepEqual(h.books(), []);
  assert.equal(h.back, 1, "deleting the last chapters returns to the shelf");
  assert.ok(!h.files.has("internal://files/c1/cover"));
  assert.equal(h.gc, 2);
});

test("chapters download mode marks existing pages and hands the selection to the download executor", async () => {
  const h = harness();
  h.seed({
    id: "src_5", name: "Book", is_serial: true, total_chapters: 4, page_count: 6,
    chapters: [{ num: 2, name: "B", page_count: 2, downloaded: 2 }],
  });

  const page = h.mount({
    mode: "download", id: "5", sourceToken: "token", total_chapters: "4",
    name: "Book", page_count: 12, cover: "https://cover.test/5",
  });
  await page.onInit();
  await settle();
  assert.equal(page.chapterList.length, 4);
  assert.deepEqual(Array.from(page.chapterList.map((chapter) => chapter.num)), [1, 2, 3, 4]);
  assert.equal(page.chapterList[1].dlState, "dl-full");
  assert.equal(page.chapterList[0].dlState, "");

  page.toggleChapter(1);
  page.toggleChapter(3);
  page.confirmAction();
  assert.equal(h.routes.length, 1);
  assert.equal(h.routes[0].uri, "/pages/download");
  assert.equal(h.routes[0].params.id, "5");
  assert.equal(h.routes[0].params.sourceToken, "token");
  assert.deepEqual(JSON.parse(h.routes[0].params.selectedChapters), [1, 3]);

  page.confirmAction();
  assert.equal(h.routes.length, 1, "double tap cannot push the download page twice");
});

test("chapters delete mode treats a non-serial book as empty and never calls delete", async () => {
  const h = harness();
  h.files.set("internal://files/comics.json", JSON.stringify([
    { id: "single", name: "Single", is_serial: false, chapters: [{ num: 0, name: "" }] },
  ]));
  const page = h.mount({ mode: "delete", comicId: "single" });
  await page.onInit();
  await settle();
  assert.equal(page.chapterList.length, 0);
  page.confirmAction();
  await settle();
  assert.equal(h.toasts.at(-1).message.startsWith("download.selectAtLeastOne"), true);
  assert.equal(h.books().length, 1);
});
