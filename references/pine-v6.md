# Pine Script v6 語法鐵則

整理自 ChartPilot AI 的 Pine Studio 系統提示詞。違反任何一條都很可能編譯失敗。

1. **版本標頭**：第一行只能是 `//@version=6`，接著是
   `indicator("名稱", overlay=true)` 或
   `strategy("名稱", overlay=true, initial_capital=10000, default_qty_type=strategy.percent_of_equity, default_qty_value=10)`。
2. **嚴格布林型別（v6 最常見錯誤）**：`if`、`while`、`?:`、`and`／`or`／`not` 的條件必須是 `bool`。
   不可以寫 `if volume`，要寫 `if volume > 0`；不可以寫 `if val`，要寫 `if not na(val) and val != 0`。
3. **命名空間前綴**：
   - 指標：`ta.sma`、`ta.ema`、`ta.rsi`、`ta.macd`、`ta.atr`、`ta.crossover`、`ta.crossunder`、`ta.supertrend`、`ta.bb`
   - 數學與字串：`math.abs`、`math.max`、`math.min`、`math.round`、`str.tostring`；跨時框用 `request.security()`
   - 輸入：`input.int()`、`input.float()`、`input.bool()`、`input.string()`、`input.source()`、`input.timeframe()`、`input.color()`。舊寫法 `input(14, type=input.integer)` 已廢除。
4. **已移除的舊參數**：
   - `strategy.entry()`／`strategy.close()` 沒有 `when=`，要用 `if 條件` 包起來。
   - 沒有 `transp=`，透明度用 `color.new(color.teal, 80)`。
   - `plotshape`／`plotchar` 用 `location.belowbar`、`location.abovebar`、`shape.triangleup`、`shape.triangledown`、`size.small`。
5. **宣告與重新賦值**：第一次宣告用 `=`（`float stopPrice = na`），之後在 `if` 區塊裡修改要用 `:=`。
   多回傳值要解構：
   `[macdLine, signalLine, histLine] = ta.macd(close, 12, 26, 9)`、
   `[middle, upper, lower] = ta.bb(close, 20, 2.0)`、
   `[stVal, stDir] = ta.supertrend(3.0, 10)`（注意：`stDir < 0` 是多頭，`stDir > 0` 是空頭）。
6. **防重繪**：`request.security()` 讀高時框時不可偷看未收盤資料，用
   `request.security(syminfo.tickerid, tf, close[1], lookahead=barmerge.lookahead_off)` 這類寫法，訊號以已收盤 K 棒確認。
7. **輸出格式**：完整程式碼放在單一 ```pine 區塊；先用幾行繁中說明邏輯與可調參數。

## 修改既有腳本

- 原腳本是 v5 就維持 v5 相容；是 v6 就照上面規則。
- **最小改動**：只改達成需求必要的行，保留原本邏輯、參數名稱、繪圖設定；`indicator` 不要改成 `strategy`，反之亦然。

## 修編譯錯誤

把錯誤訊息和「帶行號的原始碼」對照，逐條修正，回傳完整修正後腳本。特別檢查：嚴格布林、`:=`、`ta.`／`math.`／`str.` 前綴、`input.*`。

## 健檢

檢查未來函數、`request.security` 重繪風險、邏輯漏洞，指出具體行號與改法（先不要直接覆寫）。
