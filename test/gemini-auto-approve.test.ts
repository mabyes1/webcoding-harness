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
    readCard: (text: string) => { questions: number; connector: string } | null;
    isSameName: (left: string, right: string) => boolean;
    pickApproveButton: (
      candidates: Array<{ text: string; visible?: boolean; disabled?: boolean; id?: string }>
    ) => { text: string; id?: string } | null;
    extractPromptSummary: (text: string) => string;
  };
}).exports;

test("the connector is the line above the question, in zh-TW and en", () => {
  const zhCard = "Laptop\n\n允許 Gemini 使用 Apply patch 嗎？\n\n選擇允許 Gemini 執行工具。";
  assert.deepEqual({ ...aa.readCard(zhCard) }, { questions: 1, connector: "Laptop" });
  assert.equal(aa.extractPromptSummary(zhCard), "Apply patch");

  const enCard = "Laptop\nAllow Gemini to use Execute command?\nAlways allow or allow once.";
  assert.deepEqual({ ...aa.readCard(enCard) }, { questions: 1, connector: "Laptop" });
  assert.equal(aa.extractPromptSummary(enCard), "Execute command");
  assert.equal(aa.readCard(zhCard + "\n" + "diff line\n".repeat(600))?.connector, "Laptop", "a long payload below");
});

test("a name counts only as the whole line above the question", () => {
  const asks = "\n允許 Gemini 使用 Send mail 嗎？\n";
  const connector = (text: string) => aa.readCard(text)?.connector ?? null;
  assert.equal(aa.isSameName(connector("I will use office for this.\nMail" + asks + "to: office")!, "office"), false, "mentioned around another card");
  assert.equal(aa.isSameName(connector("office mail" + asks)!, "office"), false, "part of another name");
  assert.equal(connector("允許 Gemini 使用 Send mail 嗎？\noffice"), "", "the title is not in this part of the card");
  assert.equal(connector("office 這個專案很棒"), null, "nothing is asked");
  assert.equal(aa.readCard("office" + asks + "Mail" + asks)?.questions, 2, "two cards at once");
  assert.equal(aa.isSameName(" Laptop ", "laptop"), true);
  assert.equal(aa.isSameName("", ""), false, "no name matches nothing");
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
