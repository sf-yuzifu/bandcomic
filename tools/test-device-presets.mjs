// Device recommendation must follow the real panel width and stay bounded.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const source = fs.readFileSync(new URL("../src/config/deviceConfig.js", import.meta.url), "utf8");
const context = vm.createContext({});
vm.runInContext(source.replace(/^export /gm, "") + "\nglobalThis.recommendedImageSettings = recommendedImageSettings;", context);

test("device presets: recommendation uses the real screen width and clamps to 320-480", () => {
  assert.deepEqual(
    { ...context.recommendedImageSettings(336) },
    { imageSize: "336", imageQuality: "45" },
    "9 Pro 336px panel must not request a 480px image"
  );
  assert.deepEqual(
    { ...context.recommendedImageSettings(480) },
    { imageSize: "480", imageQuality: "50" }
  );
  assert.deepEqual(
    { ...context.recommendedImageSettings(600) },
    { imageSize: "480", imageQuality: "50" },
    "large panels stay at the 480 cap"
  );
  assert.deepEqual(
    { ...context.recommendedImageSettings(200) },
    { imageSize: "320", imageQuality: "45" },
    "tiny panels keep a 320 floor"
  );
});

test("device presets: unknown width keeps existing settings untouched", () => {
  assert.equal(context.recommendedImageSettings(0), null);
  assert.equal(context.recommendedImageSettings(undefined), null);
  assert.equal(context.recommendedImageSettings(null), null);
});
