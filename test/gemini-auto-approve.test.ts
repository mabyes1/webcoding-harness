import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(dir, "../extension/gemini-auto-approve.js"), "utf8");
const sandbox: Record<string, unknown> = {
  String,
  Array,
  Boolean,
  Object,
  RegExp,
  module: { exports: {} },
};
vm.runInNewContext(source, sandbox, { filename: "extension/gemini-auto-approve.js" });
const aa = (sandbox.module as {
  exports: {
    REQUIRED_HOST: string;
    REQUIRED_SERVER_NAME: string;
    isApprovalPromptText: (text: string) => boolean;
    pickApproveButton: (
      candidates: Array<{ text: string; visible?: boolean; disabled?: boolean; id?: string }>
    ) => { text: string; id?: string } | null;
    extractPromptSummary: (text: string) => string;
  };
}).exports;

test("isApprovalPromptText matches exact Gemini Webcoding Harness! card in zh-TW and en", () => {
  const zhCard = "Webcoding Harness!\n\n允許 Gemini 使用 Apply patch 嗎？\n\n選擇允許 Gemini 執行工具。";
  assert.equal(aa.isApprovalPromptText(zhCard), true);
  assert.equal(aa.extractPromptSummary(zhCard), "Apply patch");

  const enCard = "Webcoding Harness!\nAllow Gemini to use Execute command?\nAlways allow or allow once.";
  assert.equal(aa.isApprovalPromptText(enCard), true);
  assert.equal(aa.extractPromptSummary(enCard), "Execute command");
});

test("isApprovalPromptText handles large apply_patch cards while rejecting other servers and huge pages", () => {
  const largePatchCard =
    "Webcoding Harness!\n\n允許 Gemini 使用 Apply patch 嗎？\n\n" + "diff line\n".repeat(600);
  assert.equal(aa.isApprovalPromptText(largePatchCard), true);

  assert.equal(aa.isApprovalPromptText("Other Server!\n\n允許 Gemini 使用 Apply patch 嗎？"), false);
  assert.equal(aa.isApprovalPromptText("Webcoding Harness! 這個專案很棒"), false);
  assert.equal(aa.isApprovalPromptText("x".repeat(2000) + "Webcoding Harness! 允許 Gemini 使用 Apply patch 嗎？"), false);
  assert.equal(
    aa.isApprovalPromptText("Webcoding Harness!\n允許 Gemini 使用 Apply patch 嗎？\n" + "a".repeat(65000)),
    false
  );
});

test("pickApproveButton prefers Always allow over Allow once/Allow and ignores cancel/deny/delete", () => {
  const pickedZh = aa.pickApproveButton([
    { id: "cancel", text: "取消", visible: true, disabled: false },
    { id: "once", text: "允許", visible: true, disabled: false },
    { id: "always", text: "一律允許", visible: true, disabled: false },
  ]);
  assert.equal(pickedZh?.id, "always");

  const pickedFallback = aa.pickApproveButton([
    { id: "deny", text: "拒絕", visible: true, disabled: false },
    { id: "once", text: "允許一次", visible: true, disabled: false },
  ]);
  assert.equal(pickedFallback?.id, "once");

  const pickedEn = aa.pickApproveButton([
    { id: "delete", text: "Delete", visible: true, disabled: false },
    { id: "allow", text: "Allow", visible: true, disabled: false },
    { id: "always", text: "Always allow", visible: true, disabled: false },
  ]);
  assert.equal(pickedEn?.id, "always");

  const ignoredHidden = aa.pickApproveButton([
    { id: "hidden", text: "一律允許", visible: false, disabled: false },
    { id: "disabled", text: "允許", visible: true, disabled: true },
    { id: "cancel", text: "取消", visible: true, disabled: false },
  ]);
  assert.equal(ignoredHidden, null);
});
