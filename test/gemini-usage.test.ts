import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(dir, "../extension/gemini-usage.js"), "utf8");
const sandbox: Record<string, unknown> = {
  URL,
  Map,
  Set,
  Date,
  Math,
  Number,
  String,
  Array,
  Boolean,
  Object,
  setTimeout,
  clearTimeout,
  module: { exports: {} },
};
vm.runInNewContext(source, sandbox, { filename: "extension/gemini-usage.js" });
const usage = (sandbox.module as { exports: {
  parseGeminiAccountKey: (url: string) => string | null;
  isGeminiUsageUrl: (url: string) => boolean;
  buildGeminiUsageUrl: (accountKey: string) => string;
  parseGeminiUsageLines: (lines: string[]) => {
    plan: string;
    updatedText: string;
    items: Array<{ label: string; percent: number; percentText: string; resetText: string }>;
  };
} }).exports;

const ORIGIN = "https://" + "gemini.google.com";

test("parseGeminiAccountKey handles multi-account, default, and non-Gemini URLs", () => {
  assert.equal(usage.parseGeminiAccountKey(`${ORIGIN}/u/3/app/abc123?hl=zh-TW`), "u/3");
  assert.equal(usage.parseGeminiAccountKey(`${ORIGIN}/u/0/usage`), "u/0");
  assert.equal(usage.parseGeminiAccountKey(`${ORIGIN}/app`), "default");
  assert.equal(usage.parseGeminiAccountKey("https://chatgpt.com/"), null);
  assert.equal(usage.parseGeminiAccountKey("not a url"), null);
});

test("isGeminiUsageUrl and buildGeminiUsageUrl round-trip account keys", () => {
  assert.equal(usage.isGeminiUsageUrl(`${ORIGIN}/u/3/usage?hl=zh-TW&pageId=none`), true);
  assert.equal(usage.isGeminiUsageUrl(`${ORIGIN}/usage`), true);
  assert.equal(usage.isGeminiUsageUrl(`${ORIGIN}/u/3/app`), false);

  assert.equal(usage.buildGeminiUsageUrl("u/3"), `${ORIGIN}/u/3/usage`);
  assert.equal(usage.buildGeminiUsageUrl("default"), `${ORIGIN}/usage`);
});

test("parseGeminiUsageLines parses Traditional Chinese Gemini Pro usage limits", () => {
  const parsed = usage.parseGeminiUsageLines([
    "用量限制",
    "PRO",
    "方案限制決定了你在一段時間內可使用的 Gemini 額度。",
    "剛才更新",
    "目前用量",
    "已使用 4%",
    "重設時間：下午11:53",
    "每週上限",
    "重設時間：12月27日下午11:53",
    "已使用 3%",
  ]);

  assert.equal(parsed.plan, "PRO");
  assert.equal(parsed.updatedText, "剛才更新");
  assert.equal(parsed.items.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.items[0])), {
    label: "目前用量",
    percent: 4,
    percentText: "已使用 4%",
    resetText: "重設時間：下午11:53",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.items[1])), {
    label: "每週上限",
    percent: 3,
    percentText: "已使用 3%",
    resetText: "重設時間：12月27日下午11:53",
  });
});

test("parseGeminiUsageLines parses English Gemini usage limits", () => {
  const parsed = usage.parseGeminiUsageLines([
    "Usage limits",
    "ULTRA",
    "Updated just now",
    "Current usage",
    "72% used",
    "Resets at 11:53 PM",
    "Weekly limit",
    "18% used",
    "Resets Dec 27, 11:53 PM",
  ]);

  assert.equal(parsed.plan, "ULTRA");
  assert.equal(parsed.updatedText, "Updated just now");
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0]?.label, "Current usage");
  assert.equal(parsed.items[0]?.percent, 72);
  assert.equal(parsed.items[0]?.resetText, "Resets at 11:53 PM");
  assert.equal(parsed.items[1]?.label, "Weekly limit");
  assert.equal(parsed.items[1]?.percent, 18);
  assert.equal(parsed.items[1]?.resetText, "Resets Dec 27, 11:53 PM");
});
