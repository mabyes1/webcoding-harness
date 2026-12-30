# Live browser actions / 瀏覽器連續操作

Use extension 0.4.0 and the matching server. Restart the server after updating; from 0.6.2 the extension reloads itself. Check that `browser_use` with `action: "capabilities"` lists `sequence`. Older clients can continue to request full text one action at a time.

For a custom MCP connection in ChatGPT, [refresh the tool metadata](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata) after a schema change. Open Settings → Plugins → your connection → Refresh tools, then start a new chat. The extension's `capabilities` response and the tool schema ChatGPT saved can differ.

更新並重啟伺服器後（0.6.2 起擴充會自己重新載入），用 `capabilities` 確認擴充支援 `sequence`。如果是 ChatGPT 自訂 MCP 連線，還要到「設定 → 外掛程式 → 你的 WebCoding 連線 → 重新整理工具」。看到「工具已重新整理」後再開新對話。只開新對話可能沿用舊定義。

先用 `open_tab` 或 `inspect` 讀網頁。假設搜尋框是 [1]、搜尋按鈕是 [3]，而且已知網站會在查詢完成後建立唯一一個 `#more` 按鈕，可以一次送出以下操作。將 `since` 換成上次回傳的 `page.revision`，省略就會收到完整頁面文字。

```json
{
  "action": "sequence",
  "since": "17e612e8-f70",
  "steps": [
    { "action": "type_text", "element": 1, "text": "Keyboard" },
    {
      "action": "click",
      "element": 3,
      "wait_for": { "condition": "element_enabled", "selector": "#more" }
    },
    { "action": "click", "selector": "#more" }
  ]
}
```

Use up to 20 steps on the same document. Each step can use a numbered element or a known unique CSS selector. A step can wait for an observable result. When the next target depends on a decision, end the sequence and read the result. Check `completed`, step messages and wait outcomes before continuing. A timeout, failure, document or URL change, or a newly opened tab stops subsequent steps. Earlier inputs can already have taken effect. Do not replay them blindly.

擴充在分頁內用 `MutationObserver` 和輸入、焦點、捲動等事件監看變化，閒置約兩分鐘後停止。事件只通知本機擴充重新判斷條件。短暫安靜不保證網路請求已完成，非同步操作應明訂 `wait_for`。CSS 和沒有產生 DOM 事件的變化仍有定時檢查。頁面內容只在需要回傳時重新整理成文字，模型在工具回覆時才收到。網站 JS 建立的控制項可以用正常輸入操作，工具沒有開放執行任意網站程式碼。

The last complete view per tab stays in extension memory for comparison. With a matching `since`, the body diff shows removed lines with `-` and added lines with `+`. The header always reflects the current page. A missing or stale baseline, a change of owner, document, URL or filter, a partial view, or a diff larger than the full result falls back to the regular view. Use `inspect` without `since` to resync. For long pages, narrow both calls with the same `within`, `find` or `viewport_only`.

## Local benchmark / 本機測速

Headless Edge 159 on Windows, background tab, real extension and local MCP calls. Each run opens the same local test page, warms up the debugger with one text input, then times typing a query, selecting a region, clicking Search, waiting for the site to enable More after a 120 ms timer, and clicking More. Each run checks the resulting text. The timed section excludes page opening, debugger startup, remote network and model inference. Bytes count UTF-8 text blocks only.

| Extension and mode | Six runs (ms) | Median (ms) | Calls | Reply text (bytes) |
| --- | --- | ---: | ---: | ---: |
| 0.3.3 full | 2781, 2283, 2519, 2278, 2282, 2283 | 2283 | 4 | 44011 |
| 0.4.0 full | 416, 449, 424, 402, 420, 428 | 422 | 4 | 44109 |
| 0.4.0 delta | 420, 433, 428, 437, 426, 418 | 427 | 4 | 1772 |
| 0.4.0 sequence + delta | 431, 429, 441, 438, 428, 438 | 434.5 | 1 | 716 |

新版逐步操作就已大幅縮短本機等待。背景分頁在送出滑鼠移動後可能很晚才回覆，已連上偵錯介面的分頁現在只短暫等候，再送出帶座標的按下及放開事件。連續操作和差異回傳額外省下的是模型往返與重複文字。表中數字只適用於這個案例。

Run in PowerShell from the repository root. To compare a previous extension, point `WEBCODING_E2E_EXTENSION` at that version's extension directory and use only `full`. The runner uses a temporary server and browser profile.

```powershell
$env:BROWSER_BENCH = 'full,delta,sequence'
node test/e2e/browser-use.e2e.ts
Remove-Item Env:BROWSER_BENCH
```
