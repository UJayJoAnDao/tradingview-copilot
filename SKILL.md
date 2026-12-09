---
name: tradingview-copilot
description: 不用任何 LLM API Key，直接操作使用者瀏覽器裡已開啟的 TradingView 圖表：毫秒讀取 K 線與指標、在本機算出趨勢濾網／Donchian／支撐壓力／ATR／EMA／RSI、無未來函數的 W 底／M 頂／三角收斂座標與結構停損，並把頸線、趨勢線、支撐壓力區、停損線、多空盈虧比倉位框直接畫在圖上，再用繁體中文給出有回測依據的交易計畫。當使用者說「看盤」「分析這張圖」「幫我畫支撐壓力」「標出 SMC」「畫斐波那契」「規劃多單／空單」「清掉 AI 畫的線」「開盤前檢查」，或提到 TradingView 圖表分析、畫線時使用。也用於撰寫 Pine Script v6（見 references/pine-v6.md）。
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
   - 注入前先檢查 `window.TVC && window.TVC.version`：和 `scripts/tvc.js` 結尾的 `version` 相同就不要重注；不存在或版本較舊（技能更新過）就重注（重複執行安全，AI 繪圖追蹤表會保留）。頁面重新整理後需要重注。
   - 剛開頁時 K 線可能還沒載入：先執行 `await new Promise(r=>setTimeout(r,3000))` 再注入，或遇到「K 線尚未載入完成」就等一下重試。
3. **讀數據**（一次呼叫取齊）：
   ```js
   await TVC.analyze(300, 1000)
   ```
   - 先往左補載歷史到至少 1000 根（TradingView 預設只載入約 300 根，約 0.2 秒、不會移動畫面），再算 edge／levels／structure／patterns。
   - 第 1 個參數＝支撐壓力、結構與型態回報用的「近期分析窗」（預設 300 根；型態偵測本身用全部已載入 K 線，只回報近 n 根內形成的）。
   - 預設**不含** FVG／訂單塊（回測無優勢）。使用者明確要看 SMC 才另外呼叫 `TVC.smc()`。
   - 第 2 個參數＝補載歷史根數。EMA／RSI 用全部已載入的 K 線計算；`ema200.reliable` 為 `false`（資料不足 600 根）時要在報告註明「EMA200 僅供參考」。
   - 需要原始 K 線才用 `TVC.bars(n)`，別把幾百根全部印出來——只取需要的欄位或最後幾根。
4. **分析**：依下方「分析守則」整理結論。所有價位與時間戳**只能**來自步驟 3 的回傳值，禁止心算或猜。
5. **畫圖**：先 `await TVC.clearAi()` 清掉自己上次畫的，再一次 `await TVC.draw([...])` 畫完。
6. **截圖確認**：`computer` screenshot 看一下畫得對不對（標籤有沒有被截斷、區間位置對不對），有問題修正後重畫。
7. **回覆**：用繁體中文給結論（格式見下）。結束時分頁可留給使用者看；使用者沒要看就關掉。

## TVC API

| 呼叫 | 說明 |
|---|---|
| `await TVC.analyze(n=300, history=1000)` | 補載歷史 → 回傳 `{info, load, edge, levels, structure, patterns, studies}`，分析一律用這個 |
| `TVC.edge({costBps?})` | 趨勢／動能＋摩擦＋出場：`trendBias`、`aboveSma{50,100,200}`、`momentumPct{ret20,ret60}`、`donchian20/55`、`friction{market,costBps,costR,highFriction,…}`、`session`（日內時框才有，日線以上為 `null`）、`execution{stop15Atr,breakeven1R,target3R,structStop,existingTrendTrail2Atr,byTimeframe}` |
| `TVC.patterns(n=300, {maxAgeBars:60})` | 無未來函數的 ATR ZigZag（2×ATR）型態座標：`wm[]`（W 底／M 頂）、`triangles[]`（只列等待突破中的，或 60 根內已觸發的；含 `setup`、`oco`、`plan`、`busted`、`warnings`）、`triangleRules`（依時框的三角收斂做法）、`swings[]`（已確認擺盪點）、`structStop{long,short}`、`lastBarForming` |
| `TVC.structure(n=300)` | `marketBias`、`lastBreak`、`trendBos[]`（目前這段趨勢裡的順勢 BOS） |
| `await TVC.ensureBars(n)` | 往左補載到至少 n 根（到最早資料為止），回傳 `{before, loaded, endOfData}` |
| `TVC.info()` | 商品、時框、已載入 K 線數與起始日期、可視時間範圍、目前 AI 繪圖數 |
| `TVC.bars(n=300)` | 最近 n 根 `{time,open,high,low,close,volume}`（time 為 Unix 秒） |
| `TVC.studies()` | 圖上指標名稱與最新一根的數值 |
| `TVC.levels(n=300)` | `lastClose, lastBarTime, coverage, atr14, ema20/50/200 {value, reliable}, rsi14, supports[], resistances[], swing{high,low,impulse}, recentSwingHighs/Lows` |
| `TVC.smc(n=300)` | 完整 SMC：`structureBreaks[](BOS/CHoCH), unmitigatedFvgs[], orderBlocks[]`。回測無優勢，**使用者指定才呼叫** |
| `await TVC.draw(items)` | 批次畫圖，回傳 `{drawn, created[], errors[]}` |
| `await TVC.clearAi()` | **只**清除 TVC 在目前商品畫的圖，不碰使用者自己的繪圖 |
| `TVC.listAi()` | TVC 畫過的圖 |
| `await TVC.setSymbol('BINANCE:ETHUSDT')` | 切換商品並等 K 線載入 |
| `await TVC.setResolution('60')` | 切換時框（`1`,`5`,`15`,`60`,`240`,`1D`,`1W`…） |

`coverage` 說明實際用了哪些資料：`analysisBars／analysisFrom～analysisTo`（支撐壓力、結構）、
`indicatorBars／indicatorFrom`（EMA、RSI）、`detectBars／reportFrom`（型態偵測與回報範圍）。

`patterns` 每個型態：
- `wm[]`：`type`（double_bottom／double_top）、`status`（triggered＝已收盤突破頸線；pending＝型態成立、等突破）、`points[3]`（第一底、頸線點、第二底的時間與價格）、`neckline{price,startTime,endTime}`、`trigger{time,close,barsAgo,unconfirmed}`、`structStop`、`entryRef`、`target1to2`、`measuredMove`（教科書目標，回測最差）。
- `triangles[]`：`upper`／`lower`（各自的 `startTime,startPrice,endTime,endPrice`，直接拿去畫 `trend_line`）、`breakoutLevel{long,short}`、`trigger`、`structStop`，以及：
  - `setup`：`waiting`＝第 4 個轉折確認時價格還在兩條線之間（真正在等的三角形）；`breakoutAtConfirm`＝確認時已在線外，沒有等待期，直接當收盤突破處理。
  - `lastSwing{high,low}`、`apexFrac`（突破或目前走到頂點的比例）。
  - 等待中（`status:'pending'`）才有 `oco`：`forBarTime` 這根 K 棒的 `buyStop`／`sellStop`、`next[]`（之後兩根的價位，線是斜的，每根收盤後要更新）、`long`／`short` 兩套計畫、`touchedThisBar`（盤中已碰到哪一邊）。確認後已收完的 K 棒若碰過上下緣，就不給 `oco`，改回 `ocoTouched`（`time`、`side`）：研究規則是第一次碰線就算成交，之後不再重新掛單，沒有部位就只等收盤突破。
  - 已觸發才有 `beyondLastSwing`（false＝只穿過斜線）、`plan`（參考價＝觸發收盤）、`busted`（15 根內收盤反穿另一側＝失敗反向，1.5×ATR、1:2）。
  - `plan`／`oco.long|short`：`struct`（最後反向擺盪點外 0.25×ATR，距離限 1～4 ATR，`clamped` 表示被限制過）與 `atr15`（1.5×ATR），各有 `stop`、`be1R`、`target3R`、`riskAtr`。
  - `warnings[]`：降級理由（4H 頂點 ≥ 90%、只穿過斜線、確認時已在線外、盤中已碰到掛單價）。
- `trigger.unconfirmed === true`：觸發在還沒收盤的最後一根，**要等收盤確認**，不能說已突破。
- `structStop.long/short`：最近確認擺盪點外 0.25×ATR；`valid` 為 false（離現價 <0.3 或 >6 ATR）就不要用它當 4H 停損。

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
- 型態一律用 `patterns` 的座標：頸線＝`trend_line` 從 `neckline.startTime` 到 `neckline.endTime`（兩端同價）；三角收斂＝`upper`、`lower` 兩條 `trend_line`。不要自己目測連線。
- `text` 標籤會從錨點往右延伸：價格放在極值外約 0.8～1.8×ATR（頂在上、底在下），才不會蓋住 K 棒；錨點時間離最新 K 棒少於約 40 根時，改用 `TVC.bars(45)[0].time` 當錨點並在文字結尾加「→」，否則長標籤會被右緣截斷。
- 畫面跑到舊區段時（例如剛切時框），先捲回最新 K 棒再畫：`TradingViewApi._chartWidgetCollection.activeChartWidget._value.model().timeScale().scrollToRealtime()`。
- 配色：支撐／需求／多 `#089981`；壓力／供給／空 `#F23645`；中性關鍵位、趨勢線 `#2962FF` 或 `#F59E0B`。
- 標籤用繁體中文、要短（例：「壓力 57.3k–59.1k（4 次觸及）」）。
- 一次畫 3～8 個重點就好，不要把所有區間都畫上去。

## 分析守則（來自 ChartPilot 的系統提示詞）

- 一律繁體中文、台灣用語（支撐、壓力、停損、停利、盈虧比、均線、回撤、突破、假突破），直接講重點，不客套。
- **絕對禁止憑空猜價格或時間戳**；所有數字都要來自 TVC 的回傳值。
- 報告開頭用一行交代**資料範圍**（取自 `coverage`），例：
  「資料：BINANCE:BTCUSDT 日線，支撐壓力與結構看近 300 根（2026-02-12～2026-12-08），均線用 1000 根計算。」
- 交易觀點必須條列：
  1. 趨勢與動能（**先看 `edge`**：`trendBias`、20／60 根動能、Donchian 通道位置與最近突破），再補均線排列、`structure` 的順勢 BOS、`patterns` 的已觸發／待觸發型態。
     `edge()` 算的是**目前時框**；分析 4H／1H 時要另外取日線方向：`await TVC.setResolution('1D')` → `TVC.edge()` → 切回原時框（算在切換次數限制內）。
  2. 關鍵支撐與壓力價位
  3. 進場／停損／停利與盈虧比；**盤面沒有高勝率機會就直說「目前無明確設定」**，並說明在等什麼條件
  4. **觀點失效價位（Invalidation）**
- 盈虧比至少 1:2。出場依時框選（對應 `edge().execution.byTimeframe`，回測三段期間都較好的做法）：
  - **1D**：新單 `stop15Atr` 停損＋達 `+1R` 移到保本、看 `3R`，或 `2×ATR` 吊燈移動停損。
  - **4H**：`structStop`（型態或擺盪點外 `0.25×ATR`）＋ 1:2 停利；只在來回 ≤10bp（永續或掛單）成本下評估過。
  - 已經有倉位才用 `existingTrendTrail2Atr` 當移動停損參考，不要拿來當新單的初始停損。
  - 不要用教科書「量度目標」一次全出（回測最差）。
- 進場時機：
  - **W底／M頂**用**收盤確認突破頸線**、次根進場；不要等回測頸線掛限價（成交的多半是失敗的突破），也不要晚一根。
  - **波段多單**用「突破前一個擺盪高點」，不要「買更高低點」（4H、1D 三段期間都較好；空單沒有一致結果）。
  - **斐波那契**價位只當觀察區：和假價位 0.45／0.70 表現相同。
- **三角收斂**（兩份獨立回測交叉比對，照 `patterns().triangleRules`）：
  - 突破前**不猜方向**：日線趨勢、形狀（上升／下降三角）都約五成；價格靠近哪條線也只有 60–68%。不在三角形裡進場、不做邊線反彈。
  - **加密日線**：`setup:'waiting'` 的三角形用 `oco` 雙向停損掛單（上緣上方買進停損、下緣下方賣出停損，成交一邊取消另一邊），每根日 K 收盤後依 `oco.next` 更新價位；或等收盤突破、次根開盤進場。停損 `plan.struct` 或 `plan.atr15`，+1R 移保本、看 3R。這是兩份研究三期都為正的唯一設定，但仍是待前向驗證的候選。
  - **4H**：只做紙上記錄。用收盤突破，不掛盤中單；**不套用日線趨勢濾網**（順逆的優劣在三段期間會翻號）；`apexFrac ≥ 0.9` 降級；`busted` 只記錄、不實單。
  - **1H 以下、美股日線**：沒有優勢，不做。
  - `beyondLastSwing === false`（只穿過斜線）要降級；上升三角被斜線「跌破」多半是斜線追上價格，不是真的跌破。
  - 預期勝率約 25%，多數是保本或小虧，靠少數 3R 撐起獲利。
- 報告必須檢查 `edge().friction` 與 `edge().session`：
  - `friction` 依市場算成本：加密現貨 25bp、永續 10bp、美股／ETF 10bp（`friction.market`）。使用者有實際費率就用 `TVC.edge({ costBps })` 覆寫。
  - `friction.highFriction === true`（`costR > 0.12R`，例如加密 1H）：明確警示摩擦過高、不建議直接開單。
  - `session` 只在日內時框（1H／4H）回傳，用的是**現在**的紐約時間；日線以上是 `null`，不要談時段。
  - **時段沒有穩定的方向優勢**：2023–24 最好的時段到 2025–26 不延續。時段只用來控制部位與成本。週末與低波動時 ATR 小、停損窄，成本吃掉更多 R，1H／4H 週末突破要降級。
- 主要進場設定要標**證據等級**（強／中／弱／無，依下節），例：「設定：日線順勢突破 Donchian20（證據：中）」。
- 結尾提醒風險管理，不做獲利保證；這不是投資建議。

## 實證權重（文獻＋自家回測，細節見 `references/evidence.md`）

2026-12 用 12 個幣種（2017～2026）與 77 檔美股（1995～2026）做過回測，每種方法有數百到數萬次訊號。檢驗方式：
- 和隨機進場比較，加日線濾網的版本只和同日線狀態的隨機進場比；
- 跑 3 個種子的洗牌假資料；
- 樣本內外切分隔離；
- 跨幣種區塊重抽樣算區間。

**沒有任何方法的扣成本平均 R 區間完全高於零。**給計畫時照這個權重：

| 類型 | 加密貨幣 | 美股大型股 | 怎麼用 |
|---|---|---|---|
| 順日線趨勢的突破／動能：Donchian 20/55 收盤突破、順勢 BOS、三角收斂與雙頂底頸線收盤突破、大實體位移 K（FVG 形成） | **弱～中**（修正後日線扣成本 +0.11～+0.15R／筆，12 幣中 9～11 個為正，但 95% 區間都跨零） | 無 | 首選設定，但只是研究假設；4H 只有 Donchian55＋日線同向勉強為正（+0.02R） |
| 持倉型趨勢濾網：收盤 > SMA50、20～60 日動能 > 0 | **中～強**（Sharpe 與回撤都勝過一直持有） | 弱（只降回撤、不增報酬） | 決定「能不能做多／該不該減碼」 |
| 多時框：只做與日線 `trendBias` 同向的 4H／1H 訊號 | **有幫助但幅度小**（改善多半來自日線方向本身，不是型態） | — | 逆日線方向的設定降級；**三角收斂例外**（4H 三角順逆日線的優劣跨期翻號，不當濾網） |
| 三角收斂：加密日線雙向停損掛單（OCO）＋ 1.5×ATR／結構停損、+1R 保本、3R | **弱～中**（兩份獨立回測三期都為正，約 +0.14～+0.35R；區間多半跨零） | 無 | 唯一建議的三角收斂實單設定，仍待前向驗證；4H 只做紙上、1H 不做 |
| 進場時段（紐約時鐘：亞洲／倫敦／美盤開盤／午後／週末） | **無穩定方向優勢**（最佳時段跨期翻轉） | — | 只用來調部位與避開高成本時段，不當進場理由 |
| 逆勢／反轉：支撐壓力區反彈、掃流動性（假跌破收回）、RSI 30/70、CHoCH 抄底摸頭、訂單塊回測 | 無（多數為負） | 無 | 不可當主要進場理由；要提就註明「回測無優勢」 |
| 諧波（加特利、蝙蝠、蝴蝶、螃蟹）、斐波那契回撤價位 | 無（不比隨機假價位好） | 無 | 使用者要求才畫，並註明不是高勝率依據 |
| 「FVG 會被回補」當目標價 | 無（回補率＝同距離隨機價位） | 無 | FVG 只當動能證據，不當磁鐵 |
| 1 小時以下時框的任何設定 | 扣成本後全為負（12 幣、所有出場方式的損益兩平成本 ≤ 11 bps，現貨 25 bps） | — | 只用來細修進場點，方向與設定看日線／4H |

- 支撐壓力區仍可用來**放停損與停利**（結構外），只是「碰到就反彈」本身沒有優勢。
- 優勢很小、回撤很常見：強調部位控制（單筆風險 ≤ 1～2%），不要因為「型態很漂亮」放大部位。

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
