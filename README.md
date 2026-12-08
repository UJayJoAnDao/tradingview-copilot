# TradingView Copilot（免 API 版）

讓 AI **不用 API Key** 也能幫你看 TradingView：直接從網頁讀出精確的 K 線數字、在本機算支撐壓力與 SMC 結構，
再把區間、水平線、斐波那契、盈虧比倉位框畫回圖上。

核心技巧與演算法移植自 [ChartPilot AI](https://github.com/k68452633/ChartPilot-AI)（MIT License），感謝原作者。

```
tradingview-copilot/
├── SKILL.md                 # 給 Claude 的技能說明（工作流程、API、分析守則、實證權重、安全規則）
├── scripts/tvc.js           # 注入 TradingView 頁面的 helper，提供 window.TVC
└── references/
    ├── evidence.md          # 回測與文獻的實證結論（哪些方法有用、哪些沒用）
    ├── templates.md         # 20 組常用看盤指令範本
    └── pine-v6.md           # Pine Script v6 語法鐵則
```

## 用法一：Claude（全自動，推薦）

Claude Code 或 Claude 桌面版 ＋ Claude in Chrome 擴充功能。把整個資料夾放到 `~/.claude/skills/tradingview-copilot/`，
然後直接說：「幫我看一下 BTC 日線，畫支撐壓力」。Claude 會自己開分頁、注入、讀數據、畫圖、回報。

## 用法二：任何 AI 訂閱（ChatGPT、Gemini…），半自動

這些 App 不能在網頁裡執行程式，但你可以當「搬運工」，一樣不用 API：

1. 打開 TradingView 圖表，按 `F12` → **Console**。
   第一次貼程式時 Chrome 會擋，照提示輸入 `allow pasting` 按 Enter。
2. 把 `scripts/tvc.js` 整份貼進去，按 Enter，看到 `{ok: true, ...}` 就成功了。
3. 貼這行，它會先補載 1000 根歷史 K 線（讓 EMA200 算得準），再把數據複製到剪貼簿：
   ```js
   copy(JSON.stringify(await TVC.analyze(300, 1000)))
   ```
4. 打開 ChatGPT 或 Gemini，貼上下面的「提示詞」，再貼上剛剛複製的數據。
5. AI 會回你一行 `await TVC.draw([...])`，複製回 Console 執行，線就畫上去了。
   清掉 AI 畫的線：`await TVC.clearAi()`

### 提示詞（複製給 ChatGPT／Gemini）

```text
你是專業的 TradingView 圖表分析助手。我會貼上從圖表直接讀出的 JSON 數據
（info＝商品與時框，edge＝趨勢與動能狀態（trendBias、20/60 根動能、Donchian 20/55 通道與最近突破），
levels＝支撐壓力區／ATR／EMA20/50/200／RSI14／波段高低，
smc＝BOS/CHoCH、未回補 FVG、訂單塊，coverage＝實際用了哪段期間的 K 線；所有時間是 Unix 秒）。

規則：
1. 一律用繁體中文（台灣用語），直接講重點。
2. 所有價位與時間只能來自數據，禁止猜測。開頭用一行交代資料範圍（取自 coverage）；
   ema200.reliable 是 false 時要註明「EMA200 僅供參考」。
3. 證據權重（依 12 幣種＋77 檔美股的歷史回測）：順著趨勢的收盤突破（Donchian、順勢 BOS、型態頸線突破）
   是首選；支撐反彈、掃流動性、RSI 超買超賣、諧波、斐波那契在回測中都沒有優勢，只能當參考並要註明；
   FVG 不要當「會被回補的磁鐵」；1 小時以下時框扣成本後是負期望。主要設定要標證據等級（強／中／弱／無）。
4. 條列：(1) 趨勢與動能（先看 edge）、市場結構 (2) 關鍵支撐與壓力 (3) 進場／停損／停利與盈虧比
   （至少 1:2；沒有好機會就直說「目前無明確設定」並說明在等什麼）(4) 觀點失效價位。
5. 最後輸出「一行」可以直接貼進瀏覽器 Console 的程式碼，畫出 3～8 個重點：
   await TVC.draw([ ... ])
   可用的 item：
   { kind:'zone', low, high, startTime, color, label }   // 區間，startTime 用該價位的 firstTouchTime
   { kind:'hline', price, color, label }
   { kind:'trend_line', startTime, startPrice, endTime, endPrice, color }
   { kind:'fib', startTime, startPrice, endTime, endPrice }
   { kind:'position', direction:'long'|'short', entry, stop, target }
   { kind:'text', price, label, color }
   配色：支撐／多 #089981，壓力／空 #F23645，中性 #2962FF 或 #F59E0B。標籤用簡短繁中。
6. 提醒這不是投資建議。

數據如下：
```

## 安全說明

- `tvc.js` 只在你的瀏覽器裡執行，不連任何外部伺服器，不讀 cookie 或帳號資料。貼進 Console 前可以自己看過一遍（約 500 行）。
- AI 畫的圖都是**暫存**的（鎖定、不存雲端），重新整理就消失，不會弄亂你在 TradingView 雲端的版面；`clearAi()` 只刪 AI 畫的，不動你自己的線。
- 刻意不提供「存到 TradingView 雲端」：頻繁自動存檔可能被當成爬蟲而限制帳號。想保留就自己在圖上畫或按 Ctrl+S。
- 這是透過 TradingView 網頁內部物件操作，不是官方 API；TradingView 改版可能讓它失效，使用風險自負。
- AI 的分析不是投資建議。

## 授權

MIT。核心技巧與量化演算法來自 ChartPilot AI（Copyright (c) 2026 ChartPilot AI contributors，MIT License）。
