---
name: tradingview-copilot
description: 不用任何 LLM API Key，直接操作使用者瀏覽器裡已開啟的 TradingView 圖表：毫秒讀取 K 線與指標、在本機算出支撐壓力／ATR／EMA／RSI／SMC（BOS、CHoCH、FVG、訂單塊），並把支撐壓力區、水平線、趨勢線、斐波那契、多空盈虧比倉位框直接畫在圖上，再用繁體中文給出交易計畫。當使用者說「看盤」「分析這張圖」「幫我畫支撐壓力」「標出 SMC」「畫斐波那契」「規劃多單／空單」「清掉 AI 畫的線」「開盤前檢查」，或提到 TradingView 圖表分析、畫線時使用。也用於撰寫 Pine Script v6（見 references/pine-v6.md）。
---

# TradingView Copilot（免 API 版）

核心技巧移植自 ChartPilot AI（MIT，https://github.com/k68452633/ChartPilot-AI）：
**不截圖、不模擬滑鼠**，而是在 TradingView 頁面裡直接呼叫它內部的 `window.TradingViewApi`，
讀出精確的 K 線數值、用程式算價位、用「時間＋價格」座標直接下指令畫圖。比看圖操作快幾十倍，而且價格不會看錯。

## 需要的工具

能在使用者「已登入的 TradingView 分頁」**頁面主環境**執行 JavaScript 的瀏覽器工具。
- Claude Code / Claude App：Claude in Chrome 的 `javascript_tool`（mcp__claude-in-chrome__*）。
- 其他 AI 或手動：把程式貼進 Chrome DevTools Console 執行（見 README.md）。

## 工作流程

1. **開分頁**：`tabs_context_mcp` → 在自己的分頁群組開 TradingView 圖表。使用者有指定商品就帶 `?symbol=交易所:代號`（例 `https://tw.tradingview.com/chart/?symbol=BINANCE:BTCUSDT`）；使用者明確要用他目前那個分頁才用那個。
2. **注入 helper**：讀取 `scripts/tvc.js` 全文，原封不動用 `javascript_tool` 執行一次。回傳 `{ok:true, symbol, resolution, ...}` 即成功。
   - 注入前先檢查 `typeof window.TVC` ——同一頁已注入過（`'object'`）就不要重注。頁面重新整理後需要重注。
   - 剛開頁時 K 線可能還沒載入：先執行 `await new Promise(r=>setTimeout(r,3000))` 再注入，或遇到「K 線尚未載入完成」就等一下重試。
3. **讀數據**（一次呼叫取齊）：
   ```js
   await TVC.analyze(300, 1000)
   ```
   - 先往左補載歷史到至少 1000 根（TradingView 預設只載入約 300 根，約 0.2 秒、不會移動畫面），再算 levels／smc。
   - 第 1 個參數＝支撐壓力與 SMC 用的「近期分析窗」（預設 300 根；太長會混進過時價位，短時框可用 300～500）。
   - 第 2 個參數＝補載歷史根數。EMA／RSI 用全部已載入的 K 線計算；`ema200.reliable` 為 `false`（資料不足 600 根）時要在報告註明「EMA200 僅供參考」。
   - 需要原始 K 線才用 `TVC.bars(n)`，別把幾百根全部印出來——只取需要的欄位或最後幾根。
4. **分析**：依下方「分析守則」整理結論。所有價位與時間戳**只能**來自步驟 3 的回傳值，禁止心算或猜。
5. **畫圖**：先 `await TVC.clearAi()` 清掉自己上次畫的，再一次 `await TVC.draw([...])` 畫完。
6. **截圖確認**：`computer` screenshot 看一下畫得對不對（標籤有沒有被截斷、區間位置對不對），有問題修正後重畫。
7. **回覆**：用繁體中文給結論（格式見下）。結束時分頁可留給使用者看；使用者沒要看就關掉。

## TVC API

| 呼叫 | 說明 |
|---|---|
| `await TVC.analyze(n=300, history=1000)` | 補載歷史 → 回傳 `{info, load, levels, smc, studies}`，分析一律用這個 |
| `await TVC.ensureBars(n)` | 往左補載到至少 n 根（到最早資料為止），回傳 `{before, loaded, endOfData}` |
| `TVC.info()` | 商品、時框、已載入 K 線數與起始日期、可視時間範圍、目前 AI 繪圖數 |
| `TVC.bars(n=300)` | 最近 n 根 `{time,open,high,low,close,volume}`（time 為 Unix 秒） |
| `TVC.studies()` | 圖上指標名稱與最新一根的數值 |
| `TVC.levels(n=300)` | `lastClose, lastBarTime, coverage, atr14, ema20/50/200 {value, reliable}, rsi14, supports[], resistances[], swing{high,low,impulse}, recentSwingHighs/Lows` |
| `TVC.smc(n=300)` | `coverage, marketBias, structureBreaks[](BOS/CHoCH), unmitigatedFvgs[], orderBlocks[]` |

`coverage` 說明實際用了哪些資料：`analysisBars／analysisFrom～analysisTo`（支撐壓力、SMC 結構）、
`indicatorBars／indicatorFrom`（EMA、RSI）、`fvgAndObBars／fvgAndObFrom`（FVG 與訂單塊只看最近 120 根）。
| `await TVC.draw(items)` | 批次畫圖，回傳 `{drawn, created[], errors[]}` |
| `await TVC.clearAi()` | **只**清除 TVC 在目前商品畫的圖，不碰使用者自己的繪圖 |
| `TVC.listAi()` | TVC 畫過的圖 |
| `await TVC.setSymbol('BINANCE:ETHUSDT')` | 切換商品並等 K 線載入 |
| `await TVC.setResolution('60')` | 切換時框（`1`,`5`,`15`,`60`,`240`,`1D`,`1W`…） |

`supports[]` / `resistances[]` 每筆：`zoneLow, zoneHigh, midPrice, touches, strength, firstTouchTime, lastTouchTime, distanceAtr`。
`touches` 越多、`strength` 越高越重要；`distanceAtr` 是離現價幾個 ATR。

### draw items

```js
{ kind:'zone',  low, high, startTime?, endTime?, color?, label? }   // 矩形區間＋中央標籤；endTime 省略＝延伸到畫面右緣
{ kind:'hline', price, color?, label? }                              // 水平線
{ kind:'trend_line', startTime, startPrice, endTime, endPrice, color? }
{ kind:'fib',   startTime, startPrice, endTime, endPrice }           // 斐波那契回撤：從波段起點拉到終點
{ kind:'position', direction:'long'|'short', entry, stop, target, time? }  // 盈虧比倉位框
{ kind:'text',  price, time?, label, color? }
```

- 區間起點用該價位的 `firstTouchTime`（或結構形成的時間），終點省略讓它延伸到最新 K 棒。
- 配色：支撐／需求／多 `#089981`；壓力／供給／空 `#F23645`；中性關鍵位、趨勢線 `#2962FF` 或 `#F59E0B`。
- 標籤用繁體中文、要短（例：「壓力 57.3k–59.1k（4 次觸及）」）。
- 一次畫 3～8 個重點就好，不要把所有區間都畫上去。

## 分析守則（來自 ChartPilot 的系統提示詞）

- 一律繁體中文、台灣用語（支撐、壓力、停損、停利、盈虧比、均線、回撤、突破、假突破），直接講重點，不客套。
- **絕對禁止憑空猜價格或時間戳**；所有數字都要來自 TVC 的回傳值。
- 報告開頭用一行交代**資料範圍**（取自 `coverage`），例：
  「資料：BINANCE:BTCUSDT 日線，支撐壓力與結構看近 300 根（2026-02-12～2026-12-08），均線用 1000 根計算。」
- 交易觀點必須條列：
  1. 市場結構與動能證據（均線排列、HH/HL 或 LH/LL、RSI、SMC bias）
  2. 關鍵支撐與壓力價位
  3. 進場／停損／停利與盈虧比；**盤面沒有高勝率機會就直說「目前無明確設定」**，並說明在等什麼條件
  4. **觀點失效價位（Invalidation）**
- 盈虧比規劃至少 1:2；停損放在結構外（前低／前高外），可參考 1～1.5 倍 ATR。
- 結尾提醒風險管理，不做獲利保證；這不是投資建議。

常用指令範本（使用者說的話 → 你要做的事）見 `references/templates.md`。

## 安全規則（重要）

- AI 繪圖一律是**暫存模式**（鎖定、不可選、`disableSave`、不進復原、不進物件樹）：不會寫進使用者的 TradingView 雲端版面，重新整理就消失。
- **不要**主動把圖存到 TradingView 雲端，也**不要**呼叫 `saveChartToServer`。使用者想保留，請他自己在圖上重畫或按 Ctrl+S；頻繁存雲端可能被 TradingView 視為爬蟲而限制帳號。
- 清除只用 `TVC.clearAi()`。**絕不**呼叫 `removeAllShapes`、`removeAllStudies` 之類會刪掉使用者自己繪圖或指標的方法，除非使用者明確要求且已確認。
- 切換商品／時框要節制：一次任務最多切 3 次、間隔 ≥ 1.5 秒；做完多時框分析要切回原本的商品與時框。
- `window.TradingViewApi` 是 TradingView 的內部物件，非官方 API，改版可能失效。遇到 `找不到 window.TradingViewApi` 或方法不存在，告訴使用者可能是 TradingView 改版，不要硬試。
- 只在 `*.tradingview.com` 頁面執行 TVC；不要讀取或回傳 cookie、帳號資料。

## Pine Script

使用者要寫或修 Pine Script 時，遵守 `references/pine-v6.md` 的 v6 語法鐵則，產出完整程式碼給使用者貼進 Pine 編輯器。
