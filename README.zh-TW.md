# WebCoding Harness

**讓網頁版的 ChatGPT、Gemini、Claude 直接在你自己的電腦上做事。** 它們可以讀程式、改程式、跑指令、看 git 紀錄，還能操作你的瀏覽器。每一步你都看得到，做了就收不回的事一定先問你。

[English](README.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/status-page-zh-dark.png">
    <img src="docs/images/status-page-zh-light.png" width="420" alt="狀態頁：即時列出 ChatGPT、Gemini、Claude 的每一次工具呼叫">
  </picture>
</p>

WebCoding Harness 是一個跑在你電腦上的 [MCP](https://modelcontextprotocol.io) 伺服器。把它加進聊天 App 的自訂 connector 之後，AI 就能在你指定的專案資料夾裡工作：讀檔、搜尋、套 patch、跑測試、看 git，也能在你自己的 Chrome 或 Edge 裡點網頁。

- **你的電腦、你指定的資料夾。** AI 只碰得到你列出來的工作區，指令用你自己的帳號執行。
- **每一步都看得到。** 本機有一個狀態頁，也會顯示在瀏覽器側邊欄。每次呼叫都即時列出：哪個 AI、為什麼、結果如何。
- **鑰匙在你手上。** 預設模式下，刪整個資料夾、force push、格式化磁碟這類做了就收不回的指令，一定等你按「是」。管理員權限平常是關的，要你用驗證器 App 的碼核准才會打開，最多 30 分鐘。
- **中間沒有第三方。** 我沒有架任何帳號系統或雲端服務，也不收任何使用數據。你用自己的通道（tunnel）把伺服器開出去，聊天 App 直接連到你的電腦。

> **目前狀態：早期版本。** 我自己每天在 Windows 11 上搭配網頁版 ChatGPT 和 Gemini 使用。系統匣圖示、核准對話框和 Admin YOLO 是 Windows 專屬功能。

## 目錄

- [整體架構](#整體架構)
- [需要什麼](#需要什麼)
- [安裝](#安裝)
  1. [下載程式](#1-下載程式)
  2. [先在本機試跑](#2-先在本機試跑)
  3. [讓網頁版 AI 連得到](#3-讓網頁版-ai-連得到)
  4. [加進聊天 App](#4-加進聊天-app)
  5. [Windows：開機自動啟動＋系統匣圖示](#5-windows開機自動啟動系統匣圖示)
  6. [瀏覽器擴充：側邊欄和 browser_use](#6-瀏覽器擴充側邊欄和-browser_use)
  7. [選配：Admin YOLO](#7-選配admin-yolowindows)
- [工具一覽](#工具一覽)
- [安全性](#安全性)
- [設定](#設定)
- [已知限制](#已知限制)
- [疑難排解](#疑難排解)
- [移除](#移除)
- [開發](#開發)
- [致謝](#致謝) · [授權](#授權)

## 整體架構

```
 ChatGPT / Gemini / Claude          （它們的伺服器來呼叫你的）
            │  HTTPS，第一次連線時輸入你的密碼
            ▼
 你的通道：Tailscale Funnel 或 Cloudflare Tunnel
            │
            ▼
 你電腦上的 WebCoding Harness              127.0.0.1:8790/mcp
   ├── 檔案、搜尋、patch、git、指令        （只限你的工作區）
   ├── 狀態頁                              127.0.0.1:8791   ◄── Chrome 側邊欄
   ├── browser_use  ──────────────────►  你 Chrome／Edge 裡的擴充
   └── desktop_use  ──────────────────►  Windows 桌面上開著的其他程式
```

聊天 App 跑在各家公司的機房裡，連不到你的 `localhost`。通道能讓你的電腦有一個公開的 HTTPS 網址，不用動路由器。通道開在你自己的免費 Tailscale 或 Cloudflare 帳號上，中間不會經過我的任何伺服器。

## 需要什麼

- **Node.js 22.18 以上**（開發時用 24）。TypeScript 直接執行，不用編譯。
- **git**，git 相關工具會用到。
- **Windows 10 或 11**：系統匣圖示、核准對話框、Admin YOLO 需要。它們用 Windows 內建的 C# 編譯器建置，不必另外裝 SDK。
- **Chrome 或 Edge**：要用側邊欄或 `browser_use` 才需要。
- **通道**：只有網頁版 AI 需要。可以用免費的 [Tailscale](https://tailscale.com) 帳號（Funnel），或者自己有網域的話用 [Cloudflare](https://www.cloudflare.com)。

## 安裝

### Windows：一行裝完

在 PowerShell 貼上：

```powershell
irm https://raw.githubusercontent.com/mabyes1/webcoding-harness/main/scripts/windows/setup.ps1 | iex
```

它會問你這台電腦叫什麼、AI 可以在哪個資料夾工作。接著自動下載 Node.js 和程式、產生登入密碼、開好 Tailscale Funnel、設定登入時自動啟動和系統匣圖示，最後從外網實際連一次確認。需要的話，它也會一步步帶你裝好[瀏覽器擴充](#6-瀏覽器擴充側邊欄和-browser_use)。結束時會列出要填進聊天 App 的內容，接著看[第 4 步](#4-加進聊天-app)就好。

要你自己動手的只有：同意安裝 Tailscale、登入 Tailscale、第一次允許 Funnel，以及裝擴充時按幾下（瀏覽器規定這一步只能由你自己來）。

- **更新：** 再貼一次同一行。名稱、資料夾、網址和密碼都會保留。
- **用自己的通道，或之後要改設定：** 從 clone 下來的資料夾或 `%LOCALAPPDATA%\WebCodingHarness\app` 執行 `scripts\windows\setup.ps1`，例如加上 `-PublicUrl https://mcp.example.com` 或 `-Workspace C:\src`。
- **語言：** 安裝程式、系統匣選單和登入頁有英文和繁體中文，會跟著你的 Windows 和瀏覽器設定。安裝程式可以用 `-Language en` 或 `-Language zh-TW` 指定。安裝程式要加別的語言，就在 `scripts/windows/lang/` 多放一個檔案，並在 `setup.ps1` 的 `Get-TranslationName` 加一行。
- **有好幾台電腦：** 每台各裝一次，各自加成一個 connector。用電腦的名字取名，例如 `laptop`、`office`，每個聊天 App 都用同一個名字。如果你在 Gemini 使用瀏覽器擴充的自動核准，那邊的名稱必須包含 `Webcoding Harness!`，例如 `Webcoding Harness! laptop`。

下面是手動安裝，做的是同樣的事；Linux 和 macOS 也請照這個做。

### 1. 下載程式

```
git clone https://github.com/mabyes1/webcoding-harness.git
cd webcoding-harness
npm install
```

### 2. 先在本機試跑

```
npm start -- --workspace C:\src\my-project
```

狀態頁在 <http://127.0.0.1:8791/>，MCP 端點是 `http://127.0.0.1:8790/mcp`。這樣啟動沒有登入，所以伺服器只回應發給 `localhost` 的請求。

**本機的 MCP 用戶端**也可以用 stdin/stdout 連，例如 Claude Code、Codex、Claude Desktop 這類會自己啟動伺服器的程式：

```json
{
  "mcpServers": {
    "webcoding": {
      "command": "node",
      "args": ["C:/path/to/webcoding-harness/src/main.ts", "--stdio", "--workspace", "C:/src/my-project"]
    }
  }
}
```

這種方式只服務那一個用戶端，沒有狀態頁，也沒有登入。

### 3. 讓網頁版 AI 連得到

**a. 設一組登入密碼**，至少 12 個字元，存在資料夾裡的檔案中，這樣它不會出現在任何指令列上：

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.webcoding-harness" | Out-Null
notepad "$env:USERPROFILE\.webcoding-harness\oauth-password.txt"
```

在 Linux 或 macOS 上，檔案位置是 `~/.webcoding-harness/oauth-password.txt`。也可以改用環境變數 `WEBCODING_OAUTH_PASSWORD`。

**b. 開一條通道**到 port 8790，記下它的 HTTPS 網址。三選一：

| | 網址 | 做法 |
| --- | --- | --- |
| **Tailscale Funnel**（不需要網域） | `https://<電腦名>.<tailnet>.ts.net` | 安裝 Tailscale 並登入，然後執行 `tailscale funnel --bg 8790`。第一次會要你替 tailnet 開啟 HTTPS 和 Funnel。加了 `--bg` 的話，重開機後還在。第一個請求可能要等 40 秒左右，那是在申請憑證。 |
| **Cloudflare Tunnel**（用自己的網域） | `https://mcp.example.com` | 依序執行 `cloudflared tunnel login`、`cloudflared tunnel create webcoding`、`cloudflared tunnel route dns webcoding mcp.example.com`，最後 `cloudflared tunnel run --url http://localhost:8790 webcoding`。要常駐的話，把它裝成服務。 |
| **快速試用** | `https://<亂數>.trycloudflare.com` | `cloudflared tunnel --url http://localhost:8790`。每次啟動網址都會變，connector 也得跟著重設。 |

**c. 用那個網址啟動伺服器：**

```
npm start -- --workspace C:\src\my-project --public-url https://mcp.example.com
```

有公開網址卻沒設密碼的話，伺服器會拒絕啟動。用其他主機名稱送來的請求，它也一律拒絕。確認通道有通的方法：開 `https://mcp.example.com/healthz`，應該會回 `{"status":"ok",…}`。

### 4. 加進聊天 App

網址要在後面加上 `/mcp`，例如 `https://mcp.example.com/mcp`。App 會帶你到這台伺服器的登入頁，輸入一次密碼就好，之後 App 會自己保存 token。每個 App 各有自己的 token，也各自記得自己的工作目錄。

選單位置常常改，以下是 2026 年 12 月的樣子：

- **ChatGPT**：先在 *Settings → Apps → Advanced settings* 打開 *Developer mode*（開發人員模式），再用這個網址建立一個 App 或 connector，驗證方式選 OAuth。有些帳號是在 *Plugins → Add → Create MCP App*。Business 和 Enterprise 的工作區，要管理員先允許自訂 MCP connector。（[OpenAI 說明](https://help.openai.com/en/articles/12584461)）
- **Gemini**：*Settings → Connected Apps → Custom apps*（設定 → 已連結的應用程式 → 自訂應用程式），加入網址。這個功能需要開啟 *Keep Activity*（保留活動記錄），而且目前只有英文介面。在對話裡打 `@` 就能選到它。（[Google 說明](https://support.google.com/gemini/answer/17209137)）
- **Claude**：*Customize → Connectors → Add custom connector*（Team 和 Enterprise 方案在 *Organization settings → Connectors*）。網址裡不要帶 port。（[Anthropic 說明](https://support.claude.com/en/articles/11175166)）

接著就可以跟 AI 說：「用 WebCoding 看看我的專案裡有什麼，然後跑一下測試。」AI 連上時，伺服器會告訴它這些工具怎麼用，也會把工作區的 `AGENTS.md`／`CLAUDE.md` 交給它。

### 5. Windows：開機自動啟動＋系統匣圖示

確認能用之後，可以交給 Windows 自動啟動：

```powershell
.\scripts\windows\install-autostart.ps1 -Workspace 'C:\src\my-project' -PublicUrl 'https://mcp.example.com'
```

這個腳本會建一個小小的系統匣程式，並註冊一個「登入時啟動」的排程工作。它用你自己的帳號、在你的桌面工作階段裡執行，不需要管理員權限。系統匣程式會在背景跑伺服器，不開主控台視窗；伺服器停了會自動重啟。

圖示顏色代表伺服器狀態：

| 圖示 | 意思 |
| --- | --- |
| 綠色 | 正常回應 |
| 琥珀色 | 啟動中，或沒有回應 |
| 紅色 | 十分鐘內停了五次，放棄重啟 |
| 灰色 | 你手動停掉了 |

- **左鍵點**圖示：開啟狀態頁。
- **右鍵**可以：
  - 切換一般模式和 YOLO 模式（只到下次重啟為止）；
  - 開啟 Admin YOLO；
  - 複製 connector 網址或登入密碼；
  - 停止、啟動或重啟伺服器；
  - 打開資料夾、瀏覽器擴充的資料夾或伺服器記錄檔。

通道不在這裡面。Tailscale 或 cloudflared 照第 3 步的設定，自己保持開著。

其他用法：
- **多個工作區**：`-Workspace 'app=C:\src\app','docs=C:\src\docs'`。
- **其他設定**：`-Mode yolo`、`-Port 8790`。
- **改了參數或更新程式碼之後，**再跑一次這個腳本，它會把執行中的伺服器換掉。
- **如果 PowerShell 說不能執行腳本，**執行一次 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`，允許本機腳本。

### 6. 瀏覽器擴充：側邊欄和 `browser_use`

`extension/` 資料夾是一個 Chrome 擴充，Edge 也能用。它做兩件事：

- 把狀態頁放進瀏覽器側邊欄，跟聊天視窗並排。在 ChatGPT、Gemini 或 Claude 的分頁上，側邊欄只顯示那個 AI 的呼叫。
- 讓 AI 透過 `browser_use` 工具操作你的瀏覽器。

安裝步驟：

1. 打開 `chrome://extensions`，開啟*開發人員模式*。
2. 選*載入未封裝項目*，挑 `extension` 資料夾。
3. 把它釘選在工具列，點它的按鈕打開側邊欄。

資料夾更新之後（例如 `git pull`），只要兩分鐘內沒有 AI 在用瀏覽器，擴充就會自己重新載入。這時側邊欄會關掉，再打開就好。0.6.2 以前的版本，要最後一次手動到 `chrome://extensions` 重新載入，或重開瀏覽器。

第一次使用時，它會要求配對。狀態頁會顯示這個請求和一組四位數代碼，側邊欄也會顯示同一組代碼。你按下*允許*之前，什麼事都不會發生。之後想取消配對，可以在狀態頁的連線資訊裡移除。

`browser_use` 的行為：

- **用自己的分頁。** 每個 AI 都在自己開的背景分頁裡工作，分頁會歸成 *WebCoding · ChatGPT*（或 Gemini、Claude）群組，你自己的分頁維持在前面。它只有在「接手」你的分頁之後才會在裡面操作，而它被告知只有你要求時才能接手。它可以把分頁還給你，但不能關掉你的分頁。
- **網頁轉成文字。** 網頁會以精簡文字回傳，可操作的元素都有編號，例如 `[12] button "Save"`、`[3] textbox "Email" = "a@b.c"`，AI 用編號來操作。只有在要求時才截圖。
- **跟著網頁變化操作。** 擴充 0.4.0 起會在本機監看操作中的分頁。已知的步驟可以用 `sequence` 一次送出，等網站更新後接著做。傳入上次看到的版本 `since` 可只取文字差異。[操作範例和測速方式](docs/browser-live.md)
- **真的輸入。** 點擊和按鍵都透過瀏覽器的偵錯介面送出，網頁收到的是真正的輸入。連著偵錯介面時，Chrome 上方會出現一條提示列，說這個擴充正在對瀏覽器偵錯；按提示列上的*取消*，就能把分頁收回來。
- **不碰密碼。** 密碼欄位一律不輸入。

### 7. 選配：Admin YOLO（Windows）

Admin YOLO 讓 AI 在你核准後以系統管理員身分跑指令，每次最多 30 分鐘。用**系統管理員身分**開 PowerShell，安裝一次：

```powershell
.\scripts\windows\install-admin-yolo.ps1
```

它會顯示一個 QR code，用 Google Authenticator 或 Microsoft Authenticator 這類驗證器 App 掃描。QR code 是由提權後的安裝程式畫出來的，不會存成任何你的帳號（或 AI）讀得到的檔案。

用起來是這樣：

- **AI 申請。** AI 需要時會呼叫 `admin_mode` 並附上理由。這時螢幕角落會跳出一個小視窗，狀態頁也會出現一張卡片。你在那裡輸入驗證器 App 上的當下代碼，或者拒絕。
- **碼不經過 AI。** 代碼直接送給一個以 SYSTEM 身分執行的小程式，不經過 AI，也不經過聊天服務。你也可以從系統匣選單自己打開 Admin YOLO，這時會跳 UAC 確認。
- **開啟期間，** `exec_admin_command` 會以 SYSTEM 身分執行 PowerShell。狀態頁會顯示何時關閉，並有一個「立刻關閉」的按鈕。
- **何時關閉。** 時間到（最多 30 分鐘）、你手動關、或伺服器每次啟動時，它都會關閉。
- **輸錯代碼。** 每組代碼只能用一次。連錯五次會鎖 15 分鐘，之後每次加倍。
- **稽核記錄。** 它執行過的所有指令，都記在 `C:\ProgramData\WebCodingHarness\Admin\public\audit.log`。

你的一般帳號可以啟動這個排程工作，但不能修改它，也讀不到金鑰。其他參數：

- `-ShowQr`：再顯示一次 QR code。
- `-NewSecret`：換一組新金鑰。
- `-Uninstall`：移除 Admin YOLO。

## 工具一覽

| 工具 | 用途 |
| --- | --- |
| `server_info` | 版本、工作區、模式、呼叫者目前的工作目錄，以及工作區的 `AGENTS.md`／`CLAUDE.md` |
| `get_default_cwd`／`set_default_cwd` | 相對路徑從哪裡算起；進入某個資料夾或切換工作區 |
| `list_dir` | 列出資料夾裡的檔案和子資料夾，一層或幾層 |
| `list_files` | 用 glob 找檔案，略過隱藏檔、相依套件和 git 忽略的路徑 |
| `read_file` | 讀文字檔，可以指定行數範圍 |
| `search_text` | 搜尋文字或正規表示式，附上下文。超過 10 秒就停，並說明搜到哪裡 |
| `apply_patch` | 用一份 patch 新增、修改、搬移、刪除檔案，要嘛全部成功、要嘛全部不動。哪一段對不上，會指出是第幾段、檔案裡最接近的位置，以及哪一行不同 |
| `exec_command` | 在 PowerShell（Windows）或 `sh` 執行指令。跑比較久的指令會繼續執行，並回傳一個 session |
| `write_stdin`／`read_output`／`kill_session` | 對執行中的指令輸入、翻閱很長的輸出、停掉它和它啟動的所有程式 |
| `request_permissions` | 被擋下來的指令，請你核准 |
| `check_exec_environment` | 模式、shell、執行中的指令、裝了哪些程式 |
| `git_status`／`git_diff`／`git_log` | 分支和變更、差異、歷史 |
| `browser_use` | 透過擴充操作你的 Chrome 或 Edge |
| `desktop_use` | 在背景讀取和操作其他開著的 Windows 程式 |
| `view_image` | 看 PNG、JPEG、GIF、WebP 圖片 |
| `human_help_me` | 請你幫一個小忙，例如在某個 App 裡點一下、插個裝置、做個決定。桌面會跳出小視窗，狀態頁也有卡片；兩者都沒有時，AI 會在對話裡問你 |
| `admin_mode`／`exec_admin_command` | Admin YOLO，裝了才有 |

## 安全性

連任何東西之前，先讀這一段。

- **誰能呼叫。** 有公開網址時，每個用戶端都要先用你的密碼登入。任何 App 都能自行註冊，但要在登入頁輸入過密碼才拿得到 token。
  - token 是隨機產生的，伺服器只存雜湊值。每個 token 有效一天，會自動續期，最長一年。
  - 密碼連錯五次會鎖住登入，錯越多次鎖越久。
  - 伺服器只接受 `localhost` 和你設定的公開網址。
- **碰得到什麼。** 只有你列出的工作區，工作區以外的地方碰不到，透過捷徑（symlink）也一樣。但是指令是用你的帳號執行的，所以一個指令能做到你能做的任何事，包括工作區以外的事。
- **模式。**
  - **一般模式（預設）：** 日常指令直接執行。做了就收不回的指令，會在桌面跳出「是／否」對話框等你決定。這個對話框是 Windows 專屬，其他系統上這類指令會直接被拒絕。
  - **YOLO 模式：** 你的帳號能做的事全部直接執行，不再詢問。
  - 判斷是讀指令文字來做的。它防的是手滑，防不了刻意偽裝的指令。
- **管理員權限**只能經由 Admin YOLO 取得：要你的代碼，最多 30 分鐘，伺服器每次啟動都會關掉。AI 可以申請，但它永遠不能自己切換模式。
- **狀態頁**只聽 127.0.0.1，用獨立的 port。會修改狀態的操作只接受 JSON，並拒絕跨站請求，所以一般網頁用不了它；瀏覽器擴充也只有你配對過的那一個能連進來。千萬不要把狀態頁的 port 接到通道上。
- **記錄只留在你的電腦。** 工具呼叫保留 7 天，請求記錄和系統匣記錄到一定大小會輪替。密碼、token 和 Admin YOLO 代碼都不會寫進記錄。
- **哪些東西會離開你的電腦。** 工具回傳的所有內容，例如檔案內容、指令輸出、網頁文字，都會送到你連接的聊天服務，並依它的條款處理。不想貼進那個聊天室的機密，就不要放在工作區裡。
- **提示注入（prompt injection）。** AI 讀到的文字，例如網頁、issue、檔案內容，可能試圖誘導它做事。一般模式和狀態頁是讓你「看得到」，它們不是沙盒。

## 設定

完整選項請看 `npm start -- --help`。常用的有：

| 選項 | 預設 | |
| --- | --- | --- |
| `--workspace <路徑>` 或 `名稱=路徑` | 目前資料夾 | 可重複，第一個是新用戶端的起點 |
| `--public-url <https://主機>` | 無 | 你的通道網址，可重複，需要設定密碼 |
| `--mode trusted\|yolo` | `trusted` | 見[安全性](#安全性) |
| `--name <名稱>` | 主機名稱 | 告訴 AI 這台電腦叫什麼 |
| `--port`／`--host` | `8790`／`127.0.0.1` | MCP 端點 |
| `--console-port` | port + 1 | 狀態頁，永遠只在 127.0.0.1；設 `0` 關閉 |
| `--data-dir` | `~/.webcoding-harness` | 狀態和記錄存放處 |
| `--stdio` | | 用 stdin/stdout 服務一個本機用戶端 |

大部分選項也有對應的環境變數，例如 `WEBCODING_WORKSPACES`、`WEBCODING_PUBLIC_URLS`、`WEBCODING_MODE`。機密一律不從指令列讀取：

- **登入密碼：** `WEBCODING_OAUTH_PASSWORD` 或 `oauth-password.txt`。
- **固定的 bearer token：** 給無法用瀏覽器登入的腳本用，`WEBCODING_AUTH_TOKEN` 或 `auth-token.txt`，至少 24 個字元。

資料夾裡有什麼：

| 檔案 | |
| --- | --- |
| `oauth-password.txt` | 你的登入密碼（如果用檔案設定） |
| `oauth-state.json` | 註冊過的聊天 App 和 token 雜湊值 |
| `owner-state.json` | 每個 App 的工作區和工作目錄 |
| `browser-pairings.json` | 配對過的擴充（只存雜湊值） |
| `activity/` | 每一次工具呼叫，一天一個檔，保留 7 天 |
| `logs/` | `requests.jsonl`（每個請求一行，不含 token）和系統匣的 `server.log` |
| `bin/`、`tray.json` | 系統匣程式和它的設定 |

## `desktop_use` 的行為

- 透過 Windows UI Automation 把視窗讀成文字，控制項都有編號，再請控制項自己按下去。它不移動滑鼠、不打鍵盤，也不會讓別的視窗一直擋在前面，你可以繼續做自己的事。
- 慢的是 AI 在兩次呼叫之間思考，不是按按鈕。所以它可以直接叫控制項的名字、不必先查，也可以一次送出一整串步驟；這些步驟不到一秒就做完，中間開出來的對話框也會接著操作。
- 你叫它做的事它就直接做，不會再問一次，傳送、付款、刪除也一樣。Trusted 模式的核准只管指令，不管這個工具。視窗裡的文字有可能想誘騙 AI 做事，內容來自陌生人的視窗要小心。
- 它不碰瀏覽器（那是 `browser_use` 的事）、密碼管理器、登入提示、以系統管理員執行的程式，以及這個伺服器自己的視窗，所以 AI 沒辦法自己核准自己。密碼欄位不讀也不填。
- AI 在視窗裡讀到的內容會送到它背後的公司。不想讓它看到的先關掉。
- 螢幕關閉時，Windows 會凍結小算盤這類 Store App，這時操作不了。
- 它不能按鍵盤按鍵、拖曳或點座標。沒有向 Windows 描述控制項的程式（例如很多遊戲）操作不了。

要給同一台電腦上、已經有自己檔案工具的 AI（例如 Claude Code）使用：

```
claude mcp add --scope user webcoding-desktop -- node C:\path\to\webcoding-harness\src\main.ts --stdio --tools desktop_use --data-dir C:\path\to\its-own-data
```

## 已知限制

- **圖片。** ChatGPT 和 Gemini 不會把工具回傳的圖片交給 AI，例如 `view_image` 和截圖。伺服器會告訴 AI 這件事，讓它改用文字判斷。
- **核准要人在電腦前。** Admin YOLO 的視窗和核准對話框都在你的桌面上。
- **平台。** 系統匣圖示、核准對話框、Admin YOLO、`desktop_use`，以及 `view_image` 的縮圖功能，是 Windows 專屬功能。
- **大資料夾。** 工作區非常大時，`search_text` 可能到 10 秒上限就停。改在單一專案裡搜尋就好。
- **伺服器被強制結束。** 如果伺服器程序被直接砍掉，它啟動的指令可能還會繼續跑。

## 疑難排解

| 狀況 | 檢查什麼 |
| --- | --- |
| connector 連不上 | 開 `https://<你的網址>/healthz` 應該有回應。沒有的話，就是通道沒開，或指到錯的 port |
| 請求被拒，或一直沒出現登入頁 | `--public-url` 必須和通道網址完全一致：`https://` 加主機名稱，不帶 port，也不帶 `/mcp` |
| 忘記密碼 | 系統匣圖示按右鍵 →「複製登入密碼」，或打開 `~/.webcoding-harness/oauth-password.txt` |
| 密碼不被接受，之後一段時間都不能用 | 連錯五次會鎖住登入，錯越多次鎖越久。等一下再試 |
| 每次 git 都卡 20 秒左右 | 檢查 git 設定裡有沒有網路路徑（`//server/share`），例如寫在 `safe.directory` 裡。git 會等它逾時 |
| 擴充配對不起來 | 伺服器和狀態頁都要在執行中。打開側邊欄，再到狀態頁按*允許* |
| Chrome 上方出現「正在偵錯」的提示列 | `browser_use` 工作時本來就會出現，最後一次操作後兩分鐘會自己消失 |
| PowerShell 說不能執行腳本 | `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` |

## 移除

1. 執行 `.\scripts\windows\uninstall-autostart.ps1`。它會停掉伺服器和系統匣圖示，並移除登入時啟動的排程工作。
2. 如果裝過 Admin YOLO，用系統管理員身分的 PowerShell 執行 `.\scripts\windows\install-admin-yolo.ps1 -Uninstall`。
3. 到 `chrome://extensions` 移除擴充，並在聊天 App 裡移除 connector。
4. 刪掉 `~/.webcoding-harness`，登入資料、歷史和記錄就全部清掉了。用一行指令安裝的話，`%LOCALAPPDATA%\WebCodingHarness` 也一起刪掉。
5. 關掉通道。Tailscale 的做法是 `tailscale funnel reset`，它會移除你用 Funnel 分享的所有東西。

## 開發

```
npm test
npm run typecheck
node test/e2e/browser-use.e2e.ts   # 在無頭 Edge 裡，用真的擴充測過每一個 browser_use 動作
node test/e2e/desktop-use.e2e.ts   # 用真的視窗測 desktop_use（限 Windows，會出現小測試視窗幾秒）
```

```
src/main.ts      進入點：設定、HTTP 監聽、請求記錄
src/app.ts       整個 HTTP 介面，寫成一個 fetch(request) 函式
src/mcp.ts       每個請求建立一次 MCP 伺服器（stateless，沒有 session id）
src/tools/       一個工具一個檔：參數、說明、AI 讀到的文字
src/core/        真正做事的地方：路徑、檔案、patch、git、指令。完全不知道 MCP 的存在
src/oauth/       登入：用戶端註冊、密碼頁、token
src/console/     狀態頁和它的 API，在 127.0.0.1 的獨立 port
src/platform/    只有特定作業系統能做的事：核准對話框、Admin YOLO 橋接、桌面小程式
scripts/windows/ 登入自動啟動、系統匣程式、Admin YOLO 小程式、桌面小程式（C#）
extension/       Chrome 擴充：側邊欄、配對、browser_use
```

伺服器在協定層是 stateless 的。它從不發 `Mcp-Session-Id`，所以伺服器重啟時用戶端完全感覺不到。需要保存的東西，都依呼叫者身分存在磁碟上。同一個端點同時支援 2026-07-28 版協定（ChatGPT 用）和 2025 版協定（Gemini 用）。

`test/golden/` 存的是從 coding-tools-mcp 錄下來的回應（見[致謝](#致謝)），測試會重放同樣的呼叫，確認行為有沿用下來。

## 致謝

我以 xyTom 的開源專案 [coding-tools-mcp](https://github.com/xyTom/coding-tools-mcp)（Apache-2.0）為起點，做了 WebCoding Harness。工具介面（名稱、參數、說明）和許多行為沿用自它；我改用 TypeScript、在官方 MCP SDK 上從頭實作，協定相關的程式碼因此精簡很多。我著重的是讓這套工具在網頁版 AI 上好用：ChatGPT、Gemini、Claude 的 connector 與內建登入、新舊兩版 MCP 協定、即時狀態頁和側邊欄、透過自家擴充的瀏覽器自動化，以及 Windows 整合（系統匣、核准對話框、Admin YOLO）。

`desktop_use` 的構想和幾項安全設計，來自研究 Saad Kamal 與貢獻者的 [Opensky](https://github.com/saadkamal/opensky)（MIT）；程式碼是自己寫的。

## 授權

[Apache License 2.0](LICENSE)，出處聲明見 [NOTICE](NOTICE)。
