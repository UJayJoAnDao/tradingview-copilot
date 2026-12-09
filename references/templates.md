# 常用指令範本

改寫自 ChartPilot AI 內建的 20 組圖表範本，並依 `references/evidence.md` 的回測結果調整（v1.6）。
左邊是使用者常說的話，右邊是要做的事。沒寫要畫的就只分析、不畫圖。

- 「讀」＝ `TVC.analyze()` 回傳的 `edge`／`levels`／`structure`／`patterns`。
- 「畫」＝ `TVC.draw()`。型態一律用 `patterns` 的座標畫，不要用肉眼猜頸線或趨勢線。

主線永遠是：**日線趨勢濾網 → 收盤突破（Donchian、頸線、三角收斂邊線、順勢 BOS）→ 結構／ATR 停損與依時框出場**。
三角收斂例外：不套用日線趨勢濾網；加密日線可用雙向停損掛單（見 `patterns().triangleRules`）。
逆勢反彈、FVG、訂單塊、斐波那契、諧波都不是進場理由。

## 讀圖（只分析，不畫）

| 使用者說 | 做法 |
|---|---|
| 30 秒快篩、現在怎樣 | 讀 edge＋patterns。精簡條列：日線 `trendBias`、20／60 根動能、Donchian 位置與最近突破、有無已觸發或待觸發的型態、`friction`。結論只給「順勢等突破／已觸發可規劃／觀望」與觸發價。 |
| 趨勢判斷 | 讀 edge（`trendBias`、`aboveSma`、`momentumPct`）＋ structure（`marketBias`、`trendBos`）＋ levels（EMA 20/50/200）。說明趨勢方向與「收盤跌破哪裡才算轉向」。 |
| 現在進場划算嗎、位置好不好 | 讀 edge＋patterns。先看是否順日線方向、`friction.highFriction`；再看有沒有剛觸發的收盤突破。停損用該時框規則（1D：`stop15Atr`；4H：`structStop`），算盈虧比。沒有觸發就說「等收盤突破 X」。 |
| 我有多單／空單怎麼辦 | 讀 edge。持倉的移動停損用 `execution.existingTrendTrail2Atr`（只往有利方向移）；1D 新倉已到 +1R 就把停損移到成本。結構跌破（多單收盤跌破最近確認擺盪低點）就離場。不要用量度目標一次全出。 |
| 進場前檢查 | 讀 edge＋patterns。五關各標 ✅／⚠️／❌：(1) 順日線方向（三角收斂跳過這關，改看 `warnings`） (2) 是收盤突破、不是盤中刺穿（`trigger.unconfirmed` 為 true 就是還沒收盤）(3) 停損距離在 0.3～6 ATR（`structStop.*.valid`）(4) 盈虧比 ≥ 1:2 (5) `friction.highFriction` 為 false。結論「可規劃進場」或「建議觀望」。 |

## 畫圖

| 使用者說 | 做法 |
|---|---|
| 畫支撐壓力 | 讀 levels。畫最重要的 2～3 個支撐區、2～3 個壓力區（zone＋繁中標籤）。說明這些區間是用來**放停損與突破觸發價**，「碰到就反彈」回測沒有優勢。 |
| 畫 W 底／M 頂、頸線 | 讀 patterns.wm。頸線用 `trend_line`（`neckline.startTime`→`neckline.endTime`，價格都是 `neckline.price`），兩個底（頂）用 `text` 標在 `points[0]`、`points[2]`；已觸發就加結構停損 `hline`（`structStop`）與 1:2 倉位框（`entryRef`→`target1to2`）。待觸發的寫「收盤站上頸線才算」。 |
| 畫三角收斂 | 讀 patterns.triangles＋`triangleRules`。上緣、下緣各一條 `trend_line`（`upper`／`lower` 的起訖點），再標最後擺盪高低點（`lastSwing`）。先說 `setup`：`waiting`＝還在等；`breakoutAtConfirm`＝確認時已出線，直接當收盤突破。等待中：日線標 `oco.buyStop`／`oco.sellStop` 兩條 `hline`（標籤「買進停損」「賣出停損」，註明每天更新）；4H 標 `breakoutLevel` 收盤觸發價。已觸發：用 `plan.atr15` 或 `plan.struct` 畫 `position`（entry→target3R），並列出 `warnings`。有 `busted` 就標出反穿那根，註明「失敗反向，只做紙上記錄」。不要說「上升三角看多」：回測方向約五成。 |
| 三角收斂掛單、每天更新 | 讀 patterns.triangles 裡 `status:'pending'` 且 `setup:'waiting'` 的那個。只在**加密日線**給：今天（`oco.forBarTime`）的買進停損＝`oco.buyStop`、賣出停損＝`oco.sellStop`，兩邊各自的停損／+1R 保本／3R（`oco.long`、`oco.short`，先列 `atr15`，再列 `struct`）。提醒：兩張單同時掛、成交一邊就取消另一邊；趨勢線是斜的，每根日 K 收盤後依 `oco.next` 改價；`touchedThisBar` 不是 null 就表示今天盤中已碰到，改為管理已成交的那一邊；有 `ocoTouched`（沒有 `oco`）＝確認後已有一根碰過線，那天就是 OCO 成交日，不要再給新掛單。4H 不給掛單，只給收盤觸發價；1H 不做。 |
| 規劃多單／空單 | 讀 edge＋patterns＋levels。只做順日線方向（三角收斂例外，見上一列）。進場＝收盤突破後**次根開盤**（不等回測）。停損：1D 用 `stop15Atr`，4H 用 `structStop`。目標：1D 到 +1R 移保本、看 3R；4H 用 1:2。畫 `position`。方向逆日線就先警告並降級。 |
| 趨勢線、通道 | 讀 patterns.swings（已確認的擺盪點）。連兩個以上同方向的擺盪點畫 `trend_line`。收盤突破才算訊號；提醒趨勢線本身沒有回測優勢。 |
| 盤整箱型 | 讀 bars＋patterns.swings 找盤整的上下緣，畫 zone 箱體與上下緣 `hline`。箱體邊緣是**收盤突破的觸發價**；箱內高拋低吸回測無優勢，不建議。 |
| 前高前低 | 讀 patterns.swings 或 bars。畫最近確認的擺盪高低點 `hline`。用途是放結構停損（在外面 0.25×ATR）與當突破觸發價。 |
| ATR 停損停利線 | 讀 edge.execution。1D 畫 `stop15Atr`、`breakeven1R`、`target3R`；4H 畫 `structStop` 與 `target1to2`。標明「新單初始停損」與「持倉移動停損（`existingTrendTrail2Atr`）」不同。 |
| SMC、FVG、訂單塊（使用者指定才做） | 呼叫 `TVC.smc()`。可以畫，但標籤註明「回測無優勢：FVG 回補率＝隨機價位、訂單塊回測為負」，不當進場或目標依據。 |
| 斐波那契（使用者指定才做） | 讀 levels 的 `swing.high/low` 畫 fib。註明「0.382／0.5／0.618 和假價位 0.45／0.70 表現相同，只當觀察區」。 |

## 組合流程

| 使用者說 | 做法 |
|---|---|
| 完整分析、一條龍 | clearAi → `analyze()` → 條列：日線方向與動能、Donchian 與最近突破、已觸發／待觸發型態、關鍵支撐壓力、摩擦與時段 → 畫 3～6 個重點（型態頸線或邊線、結構停損、一個符合時框規則的倉位框）→ 失效價位。 |
| 開盤前檢查 | clearAi → `analyze()` → 標最近確認擺盪高低點與 Donchian20／55 上下緣（今天的突破觸發價）→ 整理劇本：順勢突破劇本、觀望條件。日內時框才看 `edge.session`，只拿來調部位。 |
| 多時框共振 | 記住原時框 → `setResolution('1D')` 讀 `edge().trendBias` → 切 4H 讀 `patterns`，只留與日線同向的觸發（三角收斂不過濾，只標順逆）→ 切回原時框畫圖。最多切 3 次。1H 只用來細修進場點（現貨成本下扣費為負）。 |
| 突破後要不要等回測 | 不等。回測研究：W／M 突破後 10 根內**沒有**回測的那批每筆 +0.9～+1.5R，會回測讓限價單成交的那批是 −0.2～−0.5R。收盤確認突破，次根進場。 |
| 假突破、破底翻 | 讀 patterns＋bars。標出被刺穿又收回的擺盪點。回測：掃流動性後反手**沒有**優勢，只能當「原本那個突破失敗、該出場」的訊號，不建議反手開倉。唯一的候選是 4H 三角收斂的 `busted`（15 根內收盤反穿另一側），兩份研究保留期都為正，但只做紙上記錄。 |
| 順勢加碼 | 讀 edge＋patterns。日線同向、新的收盤突破（Donchian20、順勢 BOS、新型態觸發）才加碼；同幣種同方向不疊太多倉，總風險控制在 6% 以內。 |
