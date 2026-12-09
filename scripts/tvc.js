/*
 * TVC — TradingView Copilot page helper
 * 注入到已開啟的 TradingView 圖表分頁（頁面主環境），提供 window.TVC：
 *   讀 K 線／指標、本機計算支撐壓力與 SMC、秒畫線、只清除 AI 繪圖。
 *
 * 核心技巧與演算法移植自 ChartPilot AI (MIT License)
 *   https://github.com/k68452633/ChartPilot-AI
 *   src/content/page-bridge.js、src/lib/quant.js
 *
 * 使用方式：把整份檔案內容貼進頁面執行一次（重複執行安全），之後呼叫：
 *   await TVC.analyze(n, history)    補足歷史後一次回傳 info／edge／levels／structure／patterns／studies（建議用這個）
 *   TVC.edge({costBps?})             趨勢／動能、依市場的摩擦閘門、日內時段、各時框出場價位
 *   TVC.patterns(n)                  因果 ATR ZigZag：W 底／M 頂、三角收斂、確認擺盪點、結構停損（精確畫圖座標）
 *   TVC.detectPatterns(bars)         同上的純函式版（離線測試用）
 *   await TVC.ensureBars(n)          往左補載歷史 K 線到至少 n 根（不移動畫面）
 *   TVC.info()                       商品／時框／K 線數
 *   TVC.bars(n)                      最近 n 根 K 線 [{time,open,high,low,close,volume}]
 *   TVC.studies()                    圖上指標與最新數值
 *   TVC.levels(n)                    支撐壓力區（近 n 根）、ATR、EMA20/50/200 與 RSI14（全部已載入 K 線）
 *   TVC.structure(n)                 目前趨勢與順勢 BOS（不含 FVG／訂單塊）
 *   TVC.smc(n)                       完整 SMC：BOS/CHoCH、未回補 FVG、訂單塊（回測無優勢，使用者指定才用）
 *   await TVC.draw([...items])       批次畫圖（暫存、鎖定、不存雲端）
 *   await TVC.clearAi()              只清除 TVC 畫的圖
 *   TVC.listAi()                     目前 TVC 畫的圖
 *   await TVC.setSymbol('BINANCE:ETHUSDT') / await TVC.setResolution('60')
 * 所有時間皆為 Unix 秒；所有回傳值皆為可 JSON 序列化的物件。
 */
(() => {
  'use strict';

  // ── 共用工具 ────────────────────────────────────────────────
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const normSec = (t) => {
    const n = Number(t);
    if (!Number.isFinite(n)) return null;
    return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
  };
  const hexToRgba = (hex, a = 0.18) => {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '').trim());
    return m ? `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${a})` : hex;
  };
  const toId = (v) => {
    if (v == null) return null;
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    try {
      const s = v.toString();
      if (s && s !== '[object Object]') return s;
    } catch (_) {}
    return v.id !== undefined ? String(v.id) : null;
  };
  const roundPrice = (v) => {
    if (!Number.isFinite(v)) return v;
    const a = Math.abs(v);
    return Number(v.toFixed(a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 6));
  };

  // ── TradingView 內部物件存取 ───────────────────────────────
  function api() {
    const a = window.TradingViewApi;
    if (!a) throw new Error('找不到 window.TradingViewApi：請確認此分頁是 TradingView 圖表頁 (/chart/) 且已載入完成。');
    return a;
  }
  function chart() {
    const a = api();
    try { if (typeof a.activeChart === 'function') return a.activeChart(); } catch (_) {}
    try { return a._chartWidgetCollection.activeChartWidget._value; } catch (_) {}
    throw new Error('找不到作用中的圖表。');
  }
  function widget() {
    try { return api()._chartWidgetCollection.activeChartWidget._value; } catch (_) {}
    throw new Error('找不到圖表元件。');
  }
  const symbolKey = () => {
    try { return String(chart().symbol() || '').toUpperCase(); } catch (_) { return ''; }
  };
  const tickerOf = (s) => (String(s).includes(':') ? String(s).split(':').pop() : String(s));

  // AI 繪圖追蹤表：放在 window 上，重複注入也不會遺失
  const AI = (window.__TVC_AI = window.__TVC_AI || []);

  // ── 讀取 ───────────────────────────────────────────────────
  function bars(n = 300) {
    const b = widget().model().mainSeries().bars();
    const last = b.lastIndex();
    if (last == null) throw new Error('K 線尚未載入完成。');
    const first = b.firstIndex() ?? 0;
    const want = Math.min(Math.max(Number(n) || 300, 1), 5000);
    const out = [];
    for (let i = Math.max(first, last - want + 1); i <= last; i++) {
      const v = b.valueAt(i);
      if (!v) continue;
      out.push({ time: normSec(v[0]), open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] || 0 });
    }
    return out;
  }

  /**
   * 確保圖表至少載入 n 根歷史 K 線（TradingView 預設只先載入約 300 根）。
   * 用 mainSeries().requestMoreData() 往左補資料，不會移動使用者的畫面。
   * 載到 n 根、到達最早資料 (endOfData) 或 4 秒沒有增加就停止。
   */
  async function ensureBars(n = 1000) {
    const ms = widget().model().mainSeries();
    const size = () => { try { return ms.bars().size() || 0; } catch (_) { return 0; } };
    const eod = () => { try { return !!(typeof ms.endOfData === 'function' ? ms.endOfData() : ms.endOfData); } catch (_) { return false; } };
    const target = Math.min(Math.max(Number(n) || 1000, 1), 20000);
    const before = size();
    let stalls = 0;
    while (size() < target && !eod() && stalls < 2 && typeof ms.requestMoreData === 'function') {
      const cur = size();
      try { ms.requestMoreData(Math.min(target - cur, 2000)); } catch (_) { break; }
      let grew = false;
      for (let t = 0; t < 4000; t += 200) {
        await sleep(200);
        if (size() > cur || eod()) { grew = size() > cur; break; }
      }
      stalls = grew ? 0 : stalls + 1;
    }
    const b = ms.bars();
    const first = b.valueAt(b.firstIndex());
    return { before, loaded: size(), requested: target, endOfData: eod(), firstBarTime: first ? normSec(first[0]) : null };
  }

  function info() {
    const c = chart();
    let vr = null;
    try { vr = c.getVisibleRange(); } catch (_) {}
    let count = null, firstDate = null;
    try {
      const b = widget().model().mainSeries().bars();
      count = b.size();
      firstDate = isoDate(normSec(b.valueAt(b.firstIndex())[0]));
    } catch (_) {}
    return { symbol: c.symbol(), resolution: c.resolution(), loadedBars: count, loadedFrom: firstDate, visibleRange: vr, aiDrawings: AI.length };
  }

  function studies() {
    const c = chart();
    return (c.getAllStudies() || []).map((s) => {
      const row = { id: String(s.id), name: s.name };
      try {
        const pl = c.getStudyById(s.id)?._study?.data?.();
        const li = pl?.lastIndex?.();
        const v = li != null ? pl.valueAt(li) : null;
        if (Array.isArray(v)) {
          row.values = v.slice(1).filter((x) => typeof x === 'number' && Number.isFinite(x)).map((x) => Number(x.toFixed(4)));
        }
      } catch (_) {}
      return row;
    });
  }

  // ── 本機量化（移植自 ChartPilot quant.js）──────────────────
  function calcAtr(bs, p = 14) {
    if (bs.length < 2) return 0;
    const trs = [];
    for (let i = 1; i < bs.length; i++) {
      const b = bs[i], pv = bs[i - 1];
      trs.push(Math.max(b.high - b.low, Math.abs(b.high - pv.close), Math.abs(b.low - pv.close)));
    }
    const s = trs.slice(-p);
    return s.reduce((a, v) => a + v, 0) / s.length;
  }
  // 以前 p 根的 SMA 當起始值（標準做法）；資料少於 p 根回傳 null
  function calcEma(vals, p) {
    if (vals.length < p) return null;
    const k = 2 / (p + 1);
    let e = vals.slice(0, p).reduce((a, v) => a + v, 0) / p;
    for (let i = p; i < vals.length; i++) e = vals[i] * k + e * (1 - k);
    return e;
  }
  // EMA 需要約 3 倍週期的暖機資料才會跟 TradingView 內建指標吻合
  const emaInfo = (cl, p) => {
    const v = calcEma(cl, p);
    return v == null ? null : { value: roundPrice(v), reliable: cl.length >= p * 3 };
  };
  const isoDate = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : null);
  function coverage(analysisBars, allBars) {
    const a0 = analysisBars[0], a1 = analysisBars[analysisBars.length - 1], i0 = allBars[0];
    return {
      analysisBars: analysisBars.length, analysisFrom: isoDate(a0?.time), analysisTo: isoDate(a1?.time),
      indicatorBars: allBars.length, indicatorFrom: isoDate(i0?.time),
    };
  }
  function calcRsi(cl, p = 14) {
    if (cl.length <= p) return null;
    let g = 0, l = 0;
    for (let i = 1; i <= p; i++) { const d = cl[i] - cl[i - 1]; d >= 0 ? (g += d) : (l -= d); }
    let ag = g / p, al = l / p;
    for (let i = p + 1; i < cl.length; i++) {
      const d = cl[i] - cl[i - 1];
      ag = (ag * (p - 1) + (d > 0 ? d : 0)) / p;
      al = (al * (p - 1) + (d < 0 ? -d : 0)) / p;
    }
    return al === 0 ? 100 : Number((100 - 100 / (1 + ag / al)).toFixed(2));
  }
  function pivots(bs, left = 3, right = 3) {
    const highs = [], lows = [];
    for (let i = left; i < bs.length - right; i++) {
      let isH = true, isL = true;
      for (let j = i - left; j <= i + right; j++) {
        if (j === i) continue;
        if (bs[j].high > bs[i].high) isH = false;
        if (bs[j].low < bs[i].low) isL = false;
        if (!isH && !isL) break;
      }
      if (isH) highs.push({ index: i, time: bs[i].time, price: roundPrice(bs[i].high) });
      if (isL) lows.push({ index: i, time: bs[i].time, price: roundPrice(bs[i].low) });
    }
    return { highs, lows };
  }

  /**
   * n＝支撐壓力／波段分析用的近期 K 線數（太多會混入過時價位）；
   * EMA／RSI 一律用「所有已載入的 K 線」（最多 5000）計算，先呼叫 ensureBars() 才會準。
   */
  function levels(n = 300) {
    const all = bars(5000);
    const bs = all.slice(-Math.max(15, Number(n) || 300));
    if (bs.length < 15) throw new Error('K 線不足 15 根，無法計算關鍵價位。');
    const last = bs[bs.length - 1];
    const atr = calcAtr(bs, 14);
    const cl = all.map((b) => b.close);
    const { highs, lows } = pivots(bs, 3, 3);
    const band = atr > 0 ? atr * 0.65 : last.close * 0.004;
    const clusters = [];
    for (const pt of [...highs, ...lows]) {
      const c = clusters.find((x) => Math.abs(x.mid - pt.price) <= band);
      if (c) {
        c.pts.push(pt);
        const ps = c.pts.map((x) => x.price);
        c.low = Math.min(...ps); c.high = Math.max(...ps);
        c.mid = ps.reduce((a, b) => a + b, 0) / ps.length;
        c.first = Math.min(c.first, pt.time); c.last = Math.max(c.last, pt.time);
      } else {
        clusters.push({ pts: [pt], low: pt.price, high: pt.price, mid: pt.price, first: pt.time, last: pt.time });
      }
    }
    const half = atr > 0 ? atr * 0.18 : last.close * 0.001;
    const span = Math.max(1, last.time - bs[0].time);
    const zones = clusters.map((c) => {
      let lo = c.low, hi = c.high;
      if (hi - lo < half * 2) { lo = c.mid - half; hi = c.mid + half; }
      return {
        role: c.mid >= last.close ? 'resistance' : 'support',
        midPrice: roundPrice(c.mid), zoneLow: roundPrice(lo), zoneHigh: roundPrice(hi),
        touches: c.pts.length,
        strength: Number((c.pts.length * 1.6 + (c.last - bs[0].time) / span).toFixed(2)),
        firstTouchTime: c.first, lastTouchTime: c.last,
        distanceAtr: atr > 0 ? Number((Math.abs(c.mid - last.close) / atr).toFixed(2)) : null,
      };
    });
    const win = bs.slice(-Math.min(120, bs.length));
    let hi = win[0], lo = win[0];
    for (const b of win) { if (b.high >= hi.high) hi = b; if (b.low <= lo.low) lo = b; }
    return {
      symbol: symbolKey(), resolution: chart().resolution(),
      lastClose: roundPrice(last.close), lastBarTime: last.time,
      coverage: coverage(bs, all),
      atr14: roundPrice(atr),
      ema20: emaInfo(cl, 20),
      ema50: emaInfo(cl, 50),
      ema200: emaInfo(cl, 200),
      rsi14: calcRsi(cl, 14),
      supports: zones.filter((z) => z.role === 'support').sort((a, b) => b.midPrice - a.midPrice).slice(0, 4),
      resistances: zones.filter((z) => z.role === 'resistance').sort((a, b) => a.midPrice - b.midPrice).slice(0, 4),
      swing: {
        high: { time: hi.time, price: roundPrice(hi.high) },
        low: { time: lo.time, price: roundPrice(lo.low) },
        impulse: lo.time < hi.time ? 'up' : 'down',
      },
      recentSwingHighs: highs.slice(-5),
      recentSwingLows: lows.slice(-5),
    };
  }

  // 結構突破（BOS／CHoCH）。2-2 碎形擺盪點要到右邊 2 根收完才算確認（無未來函數，與 ta-backtest signals.py 相同）
  function calcBreaks(bs) {
    const { highs, lows } = pivots(bs, 2, 2);
    let trend = 'neutral';
    const breaks = [];
    let sh = null, sl = null, hp = 0, lp = 0;
    const broken = new Set();
    for (let i = 3; i < bs.length; i++) {
      while (hp < highs.length && highs[hp].index <= i - 2) sh = highs[hp++];
      while (lp < lows.length && lows[lp].index <= i - 2) sl = lows[lp++];
      const b = bs[i];
      if (sh && b.close > sh.price && !broken.has(sh)) {
        broken.add(sh);
        breaks.push({ kind: trend === 'bearish' ? 'CHoCH_BULLISH' : 'BOS_BULLISH', level: sh.price, pivotTime: sh.time, breakTime: b.time });
        trend = 'bullish';
      }
      if (sl && b.close < sl.price && !broken.has(sl)) {
        broken.add(sl);
        breaks.push({ kind: trend === 'bullish' ? 'CHoCH_BEARISH' : 'BOS_BEARISH', level: sl.price, pivotTime: sl.time, breakTime: b.time });
        trend = 'bearish';
      }
    }
    return { trend, breaks };
  }

  /** 預設分析用的精簡結構：只回傳「目前這段趨勢」裡的順勢 BOS，不含 FVG／訂單塊（回測無優勢） */
  function structure(n = 300) {
    const bs = bars(n);
    if (bs.length < 20) throw new Error('K 線不足 20 根，無法判斷結構。');
    const { trend, breaks } = calcBreaks(bs);
    const bull = (k) => k.endsWith('BULLISH');
    const last = breaks[breaks.length - 1] || null;
    let trendBos = [];
    if (trend !== 'neutral') {
      const up = trend === 'bullish';
      let s = breaks.length;
      while (s > 0 && bull(breaks[s - 1].kind) === up) s--;
      trendBos = breaks.slice(s).filter((b) => b.kind.startsWith('BOS')).slice(-3);
    }
    return {
      coverage: { analysisBars: bs.length, analysisFrom: isoDate(bs[0].time), analysisTo: isoDate(bs[bs.length - 1].time) },
      marketBias: trend,
      lastBreak: last,          // 若是 CHoCH＝結構剛翻轉；回測中 CHoCH 抄底摸頭沒有優勢
      trendBos,                 // 目前這段趨勢裡的順勢 BOS（最多 3 個）
      note: '只含順勢 BOS；FVG／訂單塊回測無優勢，使用者指定要看才呼叫 TVC.smc()',
    };
  }

  /** 完整 SMC（含 FVG、訂單塊）。回測無優勢，只在使用者明確要求時呼叫 */
  function smc(n = 300) {
    const bs = bars(n);
    if (bs.length < 20) throw new Error('K 線不足 20 根，無法做 SMC 分析。');
    const atr = calcAtr(bs, 14);
    const last = bs[bs.length - 1];
    const { trend, breaks } = calcBreaks(bs);
    const minGap = atr > 0 ? atr * 0.12 : 0;
    const start = Math.max(2, bs.length - 120);
    const fvgs = [];
    for (let i = start; i < bs.length; i++) {
      const b0 = bs[i - 2], b2 = bs[i];
      if (b2.low - b0.high > minGap) {
        let top = b2.low, filled = false;
        const bottom = b0.high;
        for (let k = i + 1; k < bs.length; k++) { if (bs[k].low <= bottom) { filled = true; break; } if (bs[k].low < top) top = bs[k].low; }
        if (!filled && top > bottom) fvgs.push({ type: 'bullish_fvg', bottom: roundPrice(bottom), top: roundPrice(top), startTime: bs[i - 1].time });
      }
      if (b0.low - b2.high > minGap) {
        let bottom = b2.high, filled = false;
        const top = b0.low;
        for (let k = i + 1; k < bs.length; k++) { if (bs[k].high >= top) { filled = true; break; } if (bs[k].high > bottom) bottom = bs[k].high; }
        if (!filled && top > bottom) fvgs.push({ type: 'bearish_fvg', bottom: roundPrice(bottom), top: roundPrice(top), startTime: bs[i - 1].time });
      }
    }
    const obs = [];
    for (let i = start; i < bs.length - 1; i++) {
      const pv = bs[i - 1], d = bs[i];
      if (atr > 0 && Math.abs(d.close - d.open) < atr * 1.25) continue;
      if (d.close > d.open && pv.close < pv.open && !bs.slice(i + 1).some((x) => x.close < pv.low)) {
        obs.push({ type: 'bullish_ob', low: roundPrice(pv.low), high: roundPrice(pv.high), time: pv.time });
      }
      if (d.close < d.open && pv.close > pv.open && !bs.slice(i + 1).some((x) => x.close > pv.high)) {
        obs.push({ type: 'bearish_ob', low: roundPrice(pv.low), high: roundPrice(pv.high), time: pv.time });
      }
    }
    return {
      symbol: symbolKey(), resolution: chart().resolution(),
      coverage: {
        analysisBars: bs.length, analysisFrom: isoDate(bs[0].time), analysisTo: isoDate(last.time),
        fvgAndObBars: bs.length - start, fvgAndObFrom: isoDate(bs[start].time),
      },
      marketBias: trend, lastClose: roundPrice(last.close), lastBarTime: last.time, atr14: roundPrice(atr),
      structureBreaks: breaks.slice(-5), unmitigatedFvgs: fvgs.slice(-6), orderBlocks: obs.slice(-4),
      evidence: 'FVG 回補率＝同距離隨機價位、訂單塊回測為負：只當描述，不當進場或目標依據',
    };
  }

  // ── 因果型態座標（移植自 ta-backtest：indicators.zigzag、patterns.classic_patterns）──
  // 只用已發生的 K 線：擺盪點在「反向走了 2×ATR 的那根」才算確認；型態觸發＝收盤突破頸線／趨勢線。
  const resSec = (res) => {
    const r = String(res || '').trim().toUpperCase();
    if (/^\d+$/.test(r)) return Number(r) * 60;
    const m = /^(\d*)([SHDWM])$/.exec(r);
    return m ? Number(m[1] || 1) * { S: 1, H: 3600, D: 86400, W: 604800, M: 2592000 }[m[2]] : null;
  };
  const isIntraday = (res) => { const s = resSec(res); return s != null && s < 86400; };

  // 三角收斂的時框規則（ta-backtest 三角收斂研究＋另一份獨立研究交叉比對，2026-12-09）
  const TRIANGLE_RULES = {
    '1D+': '加密日線是唯一兩份研究三期都為正的設定：setup=waiting 的三角形用 oco 雙向停損掛單（上緣上方買、下緣下方賣，'
      + '每根日 K 收盤後依 oco.next 更新價位，成交一邊就取消另一邊；確認後第一次碰線就算成交，有 ocoTouched＝已碰過、不再新掛），或收盤突破次根開盤進場。停損 plan.struct（最後反向擺盪點外 0.25×ATR，'
      + '限 1～4 ATR）或 plan.atr15，+1R 移保本、看 3R。不在三角形裡進場、不做邊線反彈、不依趨勢或形狀猜方向；三角收斂不套用日線趨勢濾網。'
      + '美股日線沒有優勢。仍是待前向驗證的候選。',
    '4H': '4H 三角收斂只做紙上記錄：保留期約 0。只用收盤突破、次根開盤進場，不掛盤中單（OCO）；不套用日線趨勢濾網（三段期間會翻號）；'
      + 'apexFrac ≥ 0.9 降級。突破後 15 根內收盤反穿另一側（busted）＝失敗反向候選，也只做紙上記錄。',
    intraday: '1H 以下的三角收斂扣成本後全為負：不做，只用來細修高時框的進場點。',
  };
  const r2 = (v) => (Number.isFinite(v) ? Number(v.toFixed(2)) : null);

  // 每根的 ATR14（前 14 根真實波幅的簡單平均；第一根用 high-low），與 ta-backtest indicators.atr 相同
  function atrSeries(bs, p = 14) {
    const n = bs.length, out = new Array(n).fill(NaN);
    let s = 0;
    const tr = bs.map((b, i) => {
      const pc = i ? bs[i - 1].close : b.close;
      return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    });
    for (let i = 0; i < n; i++) {
      s += tr[i];
      if (i >= p) s -= tr[i - p];
      if (i >= p - 1) out[i] = s / p;
    }
    return out;
  }

  // ATR ZigZag：價格從極值反向走 mult×ATR 才確認該極值。回傳 [{i, price, kind(+1 高／-1 低), confirm}]
  function zigzag(bs, a, mult = 2.0) {
    const n = bs.length;
    const s = a.findIndex((v) => Number.isFinite(v));
    if (s < 0) return [];
    const piv = [];
    let trend = 0, hi = s, lo = s;
    for (let i = s; i < n; i++) {
      const thr = mult * a[i];
      if (!Number.isFinite(thr)) continue;
      const h = bs[i].high, l = bs[i].low;
      if (trend === 0) {
        if (h > bs[hi].high) hi = i;
        if (l < bs[lo].low) lo = i;
        if (h - bs[lo].low >= thr && lo < i) { piv.push({ i: lo, price: bs[lo].low, kind: -1, confirm: i }); trend = 1; hi = i; }
        else if (bs[hi].high - l >= thr && hi < i) { piv.push({ i: hi, price: bs[hi].high, kind: 1, confirm: i }); trend = -1; lo = i; }
      } else if (trend === 1) {
        if (h >= bs[hi].high) hi = i;
        else if (bs[hi].high - l >= thr) { piv.push({ i: hi, price: bs[hi].high, kind: 1, confirm: i }); trend = -1; lo = i; }
      } else {
        if (l <= bs[lo].low) lo = i;
        else if (h - bs[lo].low >= thr) { piv.push({ i: lo, price: bs[lo].low, kind: -1, confirm: i }); trend = 1; hi = i; }
      }
    }
    return piv;
  }

  /**
   * 純函式：輸入 K 線陣列，回傳 W 底／M 頂、三角收斂、確認擺盪點、目前的結構停損。
   * 參數與 ta-backtest 回測相同：zigzag 2×ATR、兩底（頂）差 ≤ 0.75×ATR、確認後 60 根內收盤突破、停損緩衝 0.25×ATR。
   * opts.forming＝最後一根還沒收盤（觸發在這根就標 unconfirmed，要等收盤確認）。
   */
  function detectPatterns(bs, opts = {}) {
    const zzMult = opts.zigzagAtr ?? 2.0, tolAtr = opts.tolAtr ?? 0.75, maxWait = opts.maxWait ?? 60, buf = opts.bufferAtr ?? 0.25;
    const n = bs.length;
    const a = atrSeries(bs, 14);
    const piv = zigzag(bs, a, zzMult);
    const c = bs.map((b) => b.close);
    const T = (i) => bs[i].time, P = roundPrice;
    const firstBeyond = (start, end, lvl, above) => {
      for (let k = start; k < Math.min(end, n); k++) { const L = lvl(k); if (above ? c[k] > L : c[k] < L) return k; }
      return null;
    };
    const extC = (s, e, f) => { let m = f === 'min' ? Infinity : -Infinity; for (let k = s; k <= e; k++) m = Math[f](m, c[k]); return m; };
    const trig = (k) => (k == null ? null : { time: T(k), close: P(c[k]), barsAgo: n - 1 - k, unconfirmed: !!opts.forming && k === n - 1 });
    const wm = [], tri = [], events = [];
    for (let j = 2; j < piv.length; j++) {
      const p0 = piv[j - 2], p1 = piv[j - 1], p2 = piv[j];
      const t0 = p2.confirm + 1;
      const tol = tolAtr * a[p2.i];
      if (Math.abs(p2.price - p0.price) <= tol) {
        const long = p2.kind === -1, sd = long ? 1 : -1;
        const neck = p1.price;
        const ext = long ? Math.min(p0.price, p2.price) : Math.max(p0.price, p2.price);
        const k = firstBeyond(t0, t0 + maxWait, () => neck, long);
        const e = k ?? n - 1;
        const intact = t0 > e || (long ? extC(t0, e, 'min') >= ext - tol : extC(t0, e, 'max') <= ext + tol);
        const status = k != null ? (intact ? 'triggered' : 'invalidated') : t0 + maxWait > n ? (intact ? 'pending' : 'invalidated') : 'expired';
        if (status === 'triggered') events.push({ type: 'DoubleTopBottom', k, side: sd });
        const ak = a[e], ref = k != null ? c[k] : neck, stop = ext - sd * buf * ak, risk = sd * (ref - stop);
        wm.push({
          type: long ? 'double_bottom' : 'double_top', side: long ? 'long' : 'short', status,
          points: [p0, p1, p2].map((p) => ({ time: T(p.i), price: P(p.price) })),   // 第一底(頂)、頸線點、第二底(頂)
          patternConfirmTime: T(p2.confirm),
          neckline: { price: P(neck), startTime: T(p1.i), endTime: T(e) },
          trigger: trig(k),
          structStop: P(stop),                                  // 型態極值外 0.25×ATR
          entryRef: P(ref),                                     // 已觸發＝觸發收盤；未觸發＝頸線
          target1to2: P(ref + sd * 2 * risk), riskAtr: r2(risk / ak),
          measuredMove: P(2 * neck - ext),                      // 教科書量度目標：回測最差，只當參考
        });
      }
      if (j >= 3) {
        const Q = piv.slice(j - 3, j + 1);
        const hs = Q.filter((p) => p.kind === 1), ls = Q.filter((p) => p.kind === -1);
        if (hs.length === 2 && ls.length === 2) {
          const tolf = 0.3 * a[p2.i];
          if (hs[1].price <= hs[0].price + tolf && ls[1].price >= ls[0].price - tolf
              && (hs[0].price - ls[0].price) > (hs[1].price - ls[1].price) * 1.15) {
            const su = (hs[1].price - hs[0].price) / (hs[1].i - hs[0].i);
            const sl = (ls[1].price - ls[0].price) / (ls[1].i - ls[0].i);
            const up = (kk) => hs[1].price + su * (kk - hs[1].i);
            const lo = (kk) => ls[1].price + sl * (kk - ls[1].i);
            let k = null, sd = 0, apex = false;
            for (let kk = t0; kk < Math.min(t0 + maxWait, n); kk++) {
              if (up(kk) <= lo(kk)) { apex = true; break; }
              if (c[kk] > up(kk)) { k = kk; sd = 1; break; }
              if (c[kk] < lo(kk)) { k = kk; sd = -1; break; }
            }
            const status = k != null ? 'triggered' : (apex || t0 + maxWait <= n) ? 'expired' : 'pending';
            if (status === 'triggered') events.push({ type: 'Triangle', k, side: sd });
            const e = k ?? n - 1, ak = a[e];
            const sLong = ls[1].price - buf * ak, sShort = hs[1].price + buf * ak;
            // 三角收斂研究（兩份獨立回測交叉比對，2026-12-09）新增的欄位
            const F = p2.confirm;
            const insideAtConfirm = c[F] <= up(F) && c[F] >= lo(F);
            const apexIdx = su < sl ? (ls[1].price - hs[1].price + su * hs[1].i - sl * ls[1].i) / (su - sl) : Infinity;
            const apexFrac = Number.isFinite(apexIdx) && apexIdx > Q[0].i ? r2((e - Q[0].i) / (apexIdx - Q[0].i)) : null;
            // 停損兩種：最後反向擺盪點外 0.25×ATR（距離限制在 1～4 ATR），或 1.5×ATR；都是 +1R 移保本、看 3R
            const plan = (sdx, entry, aa) => {
              const raw = sdx > 0 ? entry - (ls[1].price - buf * aa) : hs[1].price + buf * aa - entry;
              const leg = (d) => ({ stop: P(entry - sdx * d), be1R: P(entry + sdx * d), target3R: P(entry + 3 * sdx * d), riskAtr: r2(d / aa) });
              return { entry: P(entry), struct: { ...leg(Math.min(Math.max(raw, aa), 4 * aa)), clamped: raw < aa || raw > 4 * aa }, atr15: leg(1.5 * aa) };
            };
            const t = {
              type: 'triangle', status, side: sd > 0 ? 'long' : sd < 0 ? 'short' : null,
              upper: { startTime: T(hs[0].i), startPrice: P(hs[0].price), endTime: T(e), endPrice: P(up(e)) },
              lower: { startTime: T(ls[0].i), startPrice: P(ls[0].price), endTime: T(e), endPrice: P(lo(e)) },
              patternConfirmTime: T(p2.confirm),
              setup: insideAtConfirm ? 'waiting' : 'breakoutAtConfirm',   // 確認時仍在線內＝等待中；已在線外＝直接當收盤突破
              lastSwing: { high: P(hs[1].price), low: P(ls[1].price) },
              apexFrac,                                                // 突破（或目前）走到頂點的比例
              trigger: trig(k),
              breakoutLevel: { long: P(up(e)), short: P(lo(e)) },  // 未觸發時＝目前上下緣，收盤突破才算
              structStop: sd > 0 ? P(sLong) : sd < 0 ? P(sShort) : { long: P(sLong), short: P(sShort) },
            };
            if (k != null) {
              t.beyondLastSwing = sd > 0 ? c[k] > hs[1].price : c[k] < ls[1].price;   // false＝只穿過斜線
              t.plan = plan(sd, c[k], ak);                                            // 參考價＝觸發收盤，實際在次根開盤進場
              // 失敗反向（Busted）：突破後 15 根內收盤反穿另一側（突破時的下緣與最後擺盪點較遠者）
              const lvl = sd > 0 ? Math.min(lo(k), ls[1].price) : Math.max(up(k), hs[1].price);
              for (let q = k + 1; q <= Math.min(k + 15, n - 1); q++) {
                if (sd > 0 ? c[q] < lvl : c[q] > lvl) {
                  const d = 1.5 * a[q];                                                 // 回測規則：1.5×ATR、1:2、次根開盤
                  t.busted = { ...trig(q), side: sd > 0 ? 'short' : 'long', level: P(lvl),
                    entryRef: P(c[q]), stop: P(c[q] + sd * d), target1to2: P(c[q] - 2 * sd * d) };
                  break;
                }
              }
            } else if (status === 'pending') {
              // 研究規則：確認後第一次盤中碰到上下緣＝OCO 成交日。已收完的 K 棒碰過線就不再給新掛單
              const lastDone = opts.forming ? n - 2 : n - 1;
              for (let kk = t0; kk <= lastDone; kk++) {
                const hu = bs[kk].high >= up(kk), hl = bs[kk].low <= lo(kk);
                if (hu || hl) {
                  t.ocoTouched = { time: T(kk), side: hu && hl ? 'both' : hu ? 'buy' : 'sell', barsAgo: n - 1 - kk,
                    buyStop: P(up(kk)), sellStop: P(lo(kk)) };
                  break;
                }
              }
            }
            if (status === 'pending' && !t.ocoTouched) {
              // 雙向停損掛單（OCO）：價位隨趨勢線移動，每根 K 棒收盤後都要更新
              const ob = opts.forming ? n - 1 : n, bar = opts.barSec || (n > 1 ? bs[n - 1].time - bs[n - 2].time : 0);
              const aa = a[opts.forming && n > 1 ? n - 2 : n - 1];
              const at = (idx) => bs[n - 1].time + (idx - (n - 1)) * bar;
              if (up(ob) > lo(ob) && aa > 0) {
                const L = bs[n - 1], hitU = opts.forming && L.high >= up(ob), hitL = opts.forming && L.low <= lo(ob);
                t.oco = {
                  forBarTime: at(ob), buyStop: P(up(ob)), sellStop: P(lo(ob)),
                  next: [1, 2].map((j) => ({ time: at(ob + j), buyStop: P(up(ob + j)), sellStop: P(lo(ob + j)) })),
                  long: plan(1, up(ob), aa), short: plan(-1, lo(ob), aa),
                  touchedThisBar: hitU && hitL ? 'both' : hitU ? 'buy' : hitL ? 'sell' : null,
                };
              }
            }
            tri.push(t);
          }
        }
      }
    }
    // 目前的結構停損（4H 規則）：最近一個已確認的擺盪低點（多）／高點（空）外 0.25×ATR，1:2 目標
    const aL = a[n - 1], cL = c[n - 1];
    const lastPiv = (kind) => { for (let q = piv.length - 1; q >= 0; q--) if (piv[q].kind === kind) return piv[q]; return null; };
    const mk = (p, sd) => {
      if (!p || !(aL > 0)) return null;
      const stop = p.price - sd * buf * aL, dist = sd * (cL - stop);
      return { pivotTime: T(p.i), pivotPrice: P(p.price), stop: P(stop), distAtr: r2(dist / aL),
        valid: dist >= 0.3 * aL && dist <= 6 * aL, target1to2: P(cL + sd * 2 * dist) };
    };
    return {
      atr14: P(aL), zigzag: piv, events, wm, triangles: tri,
      swings: piv.slice(-6).map((p) => ({ kind: p.kind > 0 ? 'high' : 'low', time: T(p.i), price: P(p.price), confirmTime: T(p.confirm) })),
      structStop: { long: mk(lastPiv(-1), 1), short: mk(lastPiv(1), -1) },
    };
  }

  /**
   * 圖上用的型態座標：W 底／M 頂、三角收斂（只列等待突破中的，或 maxAgeBars 根內已觸發的）、最近確認擺盪點、結構停損。
   * 偵測用全部已載入 K 線（ZigZag 較穩），只回傳近 n 根內形成的型態。
   * opts.maxAgeBars：已觸發型態最多回報到幾根前（預設 60＝回測的最長持有根數，更舊的對現在的交易沒有意義）。
   */
  function patterns(n = 300, opts = {}) {
    const maxAge = Number.isFinite(Number(opts.maxAgeBars)) ? Number(opts.maxAgeBars) : 60;
    const all = bars(5000);
    if (all.length < 60) throw new Error('K 線不足 60 根，無法偵測型態。');
    const sec = resSec(chart().resolution());
    const last = all[all.length - 1];
    const forming = sec != null && last.time + sec > Date.now() / 1000;
    const r = detectPatterns(all, { forming, barSec: sec });
    const cutoff = all[Math.max(0, all.length - Math.max(20, Number(n) || 300))].time;
    const live = (p) => p.patternConfirmTime >= cutoff
      && (p.status === 'pending' || (p.status === 'triggered' && p.trigger.barsAgo <= maxAge));
    // 同一個觸發（或同時都在等待）的三角形只留最新畫出的那個：還沒突破前又出現新三角形＝重畫，用最新的線
    const byKey = new Map();
    for (const t of r.triangles.filter(live)) byKey.set(t.trigger ? `${t.trigger.time}|${t.side}` : 'pending', t);
    const tf = sec == null ? null : sec >= 86400 ? '1D+' : sec >= 14400 ? '4H' : 'intraday';
    const tri = [...byKey.values()].sort((x, y) => x.patternConfirmTime - y.patternConfirmTime).map((t) => {
      const warn = [];
      if (tf === '4H' && t.apexFrac != null && t.apexFrac >= 0.9) warn.push('4H 走到頂點 90% 以上才突破：降級');
      if (t.beyondLastSwing === false) warn.push('只穿過斜線、收盤沒過最後擺盪點：不一定是真突破，降級');
      if (t.setup === 'breakoutAtConfirm') warn.push('確認時價格已在線外：沒有等待期，直接當收盤突破處理');
      if (t.oco && t.oco.touchedThisBar) warn.push('這根 K 棒盤中已碰到掛單價：依成交那一邊管理部位，取消另一邊');
      if (t.ocoTouched && tf === '1D+') warn.push(`線已在 ${isoDate(t.ocoTouched.time)} 盤中被碰過（研究規則那天 OCO 已成交）：不要再新掛 OCO；沒有部位就只等收盤突破`);
      return { ...t, warnings: warn };
    });
    return {
      symbol: symbolKey(), resolution: chart().resolution(), lastClose: roundPrice(last.close), lastBarTime: last.time,
      lastBarForming: forming, atr14: r.atr14,
      coverage: { detectBars: all.length, detectFrom: isoDate(all[0].time), reportFrom: isoDate(cutoff), maxAgeBars: maxAge },
      wm: r.wm.filter(live).slice(-3),
      triangles: tri.slice(-2),
      swings: r.swings,
      structStop: r.structStop,
      rules: 'W/M、三角收斂：收盤突破頸線／趨勢線才算觸發、次根開盤進場、不等回測；trigger.unconfirmed＝最後一根尚未收盤。'
        + '停損：1D 用 1.5×ATR（+1R 移保本看 3R）或 2×ATR 吊燈；4H 用 structStop（0.3～6 ATR 內才有效）＋ 1:2。measuredMove 回測最差。',
      triangleRules: TRIANGLE_RULES[tf] || TRIANGLE_RULES.intraday,
    };
  }

  // ── 繪圖（暫存模式：鎖定、不可選、不存雲端、不進復原、不進物件樹）──
  const FLAGS = { lock: true, disableSelection: true, disableSave: true, disableUndo: true, showInObjectsTree: false };

  function track(ids, kind) {
    const clean = ids.filter(Boolean);
    if (clean.length) AI.push({ ids: clean, symbol: symbolKey(), kind });
  }
  function anchor(c, fracFromRight) {
    try {
      const vr = c.getVisibleRange();
      if (vr && vr.to > vr.from) return Math.floor(vr.to - (vr.to - vr.from) * fracFromRight);
    } catch (_) {}
    return bars(1)[0].time;
  }
  function priceToTicks() {
    try {
      const si = widget().model().mainSeries().symbolInfo();
      if (si?.pricescale && si?.minmov) return si.pricescale / si.minmov;
    } catch (_) {}
    return 100;
  }
  async function shape(c, pt, opts) {
    const id = toId(await c.createShape(pt, { ...FLAGS, ...opts }));
    if (!id) throw new Error(`無法建立圖形 ${opts.shape}`);
    return id;
  }
  async function multi(c, pts, opts) {
    const id = toId(await c.createMultipointShape(pts, { ...FLAGS, ...opts }));
    if (!id) throw new Error(`無法建立圖形 ${opts.shape}`);
    return id;
  }

  /**
   * 批次畫圖。items 每項：
   *  { kind:'hline', price, color?, label? }
   *  { kind:'zone', low, high, startTime?, endTime?, color?, label? }   矩形區間＋中央標籤
   *  { kind:'trend_line', startTime, startPrice, endTime, endPrice, color? }
   *  { kind:'fib', startTime, startPrice, endTime, endPrice }
   *  { kind:'position', direction:'long'|'short', entry, stop, target, time? }
   *  { kind:'text', price, time?, label, color? }
   */
  async function draw(items) {
    if (!Array.isArray(items) || !items.length) throw new Error('items 不可為空陣列。');
    const c = chart();
    const defStart = anchor(c, 0.78);
    const defEnd = anchor(c, 0.0);
    const created = [], errors = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i] || {};
      const col = it.color;
      try {
        if (it.kind === 'hline') {
          const id = await shape(c, { price: Number(it.price), time: anchor(c, 0.06) }, {
            shape: 'horizontal_line',
            text: it.label || undefined,
            overrides: { linecolor: col || '#2962FF', linewidth: it.width || 2, linestyle: it.style ?? 0, showPrice: true, showLabel: !!it.label, textcolor: col || '#2962FF', horzLabelsAlign: 'right' },
          });
          track([id], 'hline'); created.push({ i, kind: 'hline', id });
        } else if (it.kind === 'zone' || it.kind === 'rectangle') {
          const lo = Number(it.low ?? it.zoneLow ?? it.startPrice), hi = Number(it.high ?? it.zoneHigh ?? it.endPrice);
          if (!Number.isFinite(lo) || !Number.isFinite(hi)) throw new Error('zone 需要 low 與 high。');
          const t2 = normSec(it.endTime) || defEnd;
          let t1 = normSec(it.startTime) || defStart;
          // 區間太窄時往左延伸（至少可視寬度的 45%），避免標籤被截斷
          const minW = Math.max(0, (defEnd - defStart) / 0.78 * 0.45);
          if (t2 - t1 < minW) t1 = t2 - minW;
          const zc = col || '#089981';
          const id = await multi(c, [{ time: t1, price: lo }, { time: t2, price: hi }], {
            shape: 'rectangle',
            overrides: { color: zc, backgroundColor: hexToRgba(zc, 0.18), fillBackground: true, transparency: 82, linewidth: 1 },
          });
          let labelId = null;
          if (it.label) {
            try {
              // 標籤放在「區間可見部分」偏左的位置，避免長標籤超出右緣
              const vis1 = Math.max(t1, anchor(c, 1.0));
              labelId = await shape(c, { time: Math.floor(vis1 + (t2 - vis1) * 0.4), price: (lo + hi) / 2 }, { shape: 'text', text: String(it.label), overrides: { color: zc, fontsize: 12 } });
            } catch (_) {}
          }
          track([id, labelId], 'zone'); created.push({ i, kind: 'zone', id });
        } else if (it.kind === 'trend_line' || it.kind === 'fib') {
          const isFib = it.kind === 'fib';
          const id = await multi(c, [
            { time: normSec(it.startTime) || defStart, price: Number(it.startPrice) },
            { time: normSec(it.endTime) || defEnd, price: Number(it.endPrice) },
          ], isFib ? { shape: 'fib_retracement' } : { shape: 'trend_line', overrides: { linecolor: col || '#2962FF', linewidth: it.width || 2, linestyle: it.style ?? 0 } });
          track([id], it.kind); created.push({ i, kind: it.kind, id });
        } else if (it.kind === 'position') {
          const entry = Number(it.entry), stop = Number(it.stop), target = Number(it.target);
          if (![entry, stop, target].every(Number.isFinite)) throw new Error('position 需要 entry、stop、target。');
          const isLong = it.direction !== 'short';
          // 預設放在最新 K 棒上，倉位框往右延伸到未來空白處，不會蓋住歷史 K 線與區間標籤
          const id = await shape(c, { price: entry, time: normSec(it.time) || bars(1)[0].time }, { shape: isLong ? 'long_position' : 'short_position' });
          const ticks = priceToTicks();
          try {
            c.getShapeById(id).setProperties({
              stopLevel: Math.round(Math.abs(entry - stop) * ticks),
              profitLevel: Math.round(Math.abs(target - entry) * ticks),
            });
          } catch (_) {}
          track([id], 'position');
          created.push({ i, kind: 'position', id, riskReward: Number((Math.abs(target - entry) / Math.abs(entry - stop)).toFixed(2)) });
        } else if (it.kind === 'text') {
          const id = await shape(c, { price: Number(it.price), time: normSec(it.time) || anchor(c, 0.1) }, { shape: 'text', text: String(it.label || ''), overrides: { color: col || '#F59E0B', fontsize: 12 } });
          track([id], 'text'); created.push({ i, kind: 'text', id });
        } else {
          throw new Error(`不支援的 kind：${it.kind}`);
        }
      } catch (err) {
        errors.push({ i, kind: it.kind, error: err?.message || String(err) });
      }
    }
    return { drawn: created.length, created, errors };
  }

  /** 只清除 TVC 在目前商品上畫的圖；絕不動使用者自己的繪圖 */
  async function clearAi() {
    const c = chart();
    const cur = symbolKey();
    let removed = 0;
    for (let k = AI.length - 1; k >= 0; k--) {
      const e = AI[k];
      if (e.symbol && cur && tickerOf(e.symbol) !== tickerOf(cur)) continue;
      for (const id of e.ids) {
        try { c.getShapeById(id)?.getProperties?.()?.lock?.setValue?.(false); } catch (_) {}
        try { c.removeEntity(id); removed++; } catch (_) {}
      }
      AI.splice(k, 1);
    }
    return { removedEntities: removed, remainingTracked: AI.length };
  }

  function listAi() {
    return AI.map((e) => ({ kind: e.kind, symbol: e.symbol, ids: e.ids }));
  }

  // ── 切換商品／時框（請節制使用，避免被當成爬蟲）─────────────
  async function setSymbol(sym) {
    const c = chart();
    const target = String(sym).trim().toUpperCase();
    c.setSymbol(String(sym));
    for (let t = 0; t < 15000; t += 150) {
      await sleep(150);
      if (tickerOf(String(c.symbol()).toUpperCase()) === tickerOf(target)) {
        try { if (widget().model().mainSeries().bars().lastIndex() != null) { await sleep(300); return { symbol: c.symbol(), settled: true }; } } catch (_) {}
      }
    }
    return { symbol: c.symbol(), settled: false };
  }
  async function setResolution(res) {
    const w = widget();
    const target = String(res).trim();
    w.setResolution(target);
    for (let t = 0; t < 8000; t += 150) {
      await sleep(150);
      try { if (String(w.getResolution()) === target && w.model().mainSeries().bars().lastIndex() != null) { await sleep(300); return { resolution: target, settled: true }; } } catch (_) {}
    }
    return { resolution: target, settled: false };
  }

  /**
   * 判斷市場與來回成本（bps）。加密現貨 25、永續 10（TradingView 代號 .P 或 type=swap）、美股／ETF 10。
   * 其他市場預設 10，請用 TVC.edge({ costBps }) 依實際費率覆寫。
   */
  const CRYPTO_EX = /^(BINANCE|BINANCEUS|BYBIT|OKX|OKEX|COINBASE|BITGET|KRAKEN|BITSTAMP|BITFINEX|KUCOIN|GATEIO|GATE|HTX|HUOBI|MEXC|BINGX|DERIBIT|BITMEX|CRYPTO|CRYPTOCAP|UPBIT|BITHUMB|POLONIEX|GEMINI|PHEMEX|WOONETWORK|BLOFIN|PIONEX|PYTH|COINEX|LBANK|WHITEBIT|BITVAVO|BTSE)$/;
  function marketInfo() {
    let si = null;
    try { si = widget().model().mainSeries().symbolInfo(); } catch (_) {}
    const full = symbolKey();
    const ex = String(si?.exchange || si?.listed_exchange || (full.includes(':') ? full.split(':')[0] : '')).toUpperCase();
    const type = String(si?.type || '').toLowerCase();
    const specs = (Array.isArray(si?.typespecs) ? si.typespecs : []).map((x) => String(x).toLowerCase());
    const tk = tickerOf(full);
    const crypto = type === 'crypto' || specs.includes('crypto') || CRYPTO_EX.test(ex);
    if (crypto) {
      const perp = /\.P$/.test(tk) || /PERP/.test(tk) || type === 'swap' || specs.includes('perpetual') || specs.includes('swap');
      return perp ? { market: 'crypto_perp', costBps: 10, exchange: ex, type } : { market: 'crypto_spot', costBps: 25, exchange: ex, type };
    }
    if (['stock', 'fund', 'dr', 'structured'].includes(type) || specs.includes('etf') || specs.includes('common')) {
      return { market: 'stock', costBps: 10, exchange: ex, type };
    }
    return { market: type || 'unknown', costBps: 10, exchange: ex, type, note: '非加密／美股：預設 10bp，請依實際費率用 TVC.edge({ costBps }) 覆寫' };
  }

  /**
   * 依 America/New_York 時鐘（自動跟隨美東夏令時間）分類「現在」的交易時段。
   */
  function nySession(unixSec) {
    const dt = new Date((unixSec ? unixSec * 1000 : Date.now()));
    try {
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
        }).formatToParts(dt).map((p) => [p.type, p.value]),
      );
      const wd = parts.weekday;
      const hr = Number(parts.hour) % 24;
      const nyTime = `${wd} ${String(hr).padStart(2, '0')}:${parts.minute} NY`;
      let bucket = 'Late_Transition';
      // 量能＝1H 成交額 ÷ 近 30 日平均（2025–2026、12 幣中位數）；振幅＝單根高低差。時段只代表量與波動，回測中沒有穩定的方向優勢。
      let volNote = '美盤收盤後過渡時段（量能約 0.59×、振幅約 79bp）';
      if (wd === 'Sat' || wd === 'Sun') {
        bucket = 'Weekend';
        volNote = '週末低流動性（量能約 0.48×、振幅約 65bp）：停損窄、成本佔 R 高，1H/4H 突破降級';
      } else if (hr >= 8 && hr < 12) {
        bucket = 'US_Open_Overlap';
        volNote = '美股開盤重疊高峰（量能約 1.27×、振幅約 122bp）：依 ATR 縮倉、勿壓縮停損';
      } else if (hr >= 12 && hr < 16) {
        bucket = 'US_Afternoon_Fix';
        volNote = '美盤午後＋ETF 定價窗（量能約 0.83×、振幅約 96bp）';
      } else if (hr >= 3 && hr < 8) {
        bucket = 'London';
        volNote = '歐洲／倫敦時段（量能約 0.72×、振幅約 77bp）';
      } else if (hr >= 19 || hr < 3) {
        bucket = 'Asia';
        volNote = '亞洲時段（量能約 0.66×、振幅約 82bp）';
      }
      return { nyTime, bucket, volNote };
    } catch (_) {
      return { nyTime: null, bucket: 'unknown', volNote: '無法解析紐約時區' };
    }
  }

  /**
   * 有實證支持的「趨勢／動能＋執行摩擦＋時段＋出場」狀態（v1.5，見 references/evidence.md）。
   * 注意最後一根可能還沒收盤；donchian 的 high/low 是「不含最後一根」的前 N 根高低點（收盤突破它才算訊號）。
   * opts.costBps：覆寫來回成本（bps），例如現貨掛單 maker 費率較低時。
   */
  function edge(opts = {}) {
    const bs = bars(5000);
    if (bs.length < 60) throw new Error('K 線不足 60 根，無法計算趨勢狀態。');
    const cl = bs.map((b) => b.close);
    const n = bs.length, last = bs[n - 1];
    const sma = (p) => (n >= p ? cl.slice(-p).reduce((a, v) => a + v, 0) / p : null);
    const ret = (p) => (n > p ? cl[n - 1] / cl[n - 1 - p] - 1 : null);
    const chan = (p, end) => {
      const w = bs.slice(Math.max(0, end - p), end);
      return w.length < p ? null : { high: Math.max(...w.map((b) => b.high)), low: Math.min(...w.map((b) => b.low)) };
    };
    const lastBreakout = (p, look = 10) => {
      for (let i = n - 1; i >= Math.max(p + 1, n - look); i--) {
        const ch = chan(p, i), chp = chan(p, i - 1);
        if (!ch || !chp) break;
        if (bs[i].close > ch.high && !(bs[i - 1].close > chp.high)) return { dir: 'up', barsAgo: n - 1 - i, time: bs[i].time, level: roundPrice(ch.high) };
        if (bs[i].close < ch.low && !(bs[i - 1].close < chp.low)) return { dir: 'down', barsAgo: n - 1 - i, time: bs[i].time, level: roundPrice(ch.low) };
      }
      return null;
    };
    const s50 = sma(50), s100 = sma(100), s200 = sma(200);
    const e20 = calcEma(cl, 20), e50 = calcEma(cl, 50);
    const bias = e20 != null && e50 != null
      ? (last.close > e50 && e20 > e50 ? 'up' : last.close < e50 && e20 < e50 ? 'down' : 'neutral') : 'neutral';
    const c20 = chan(20, n - 1), c55 = chan(55, n - 1);
    const r = (v) => (v == null ? null : Number((v * 100).toFixed(2)));

    // 執行摩擦閘門：1.5×ATR 停損寬度下，來回成本吃掉多少 R（自家回測：1H 兩平成本 ≤ 11bp）。成本依市場而定
    const res = chart().resolution();
    const mk = marketInfo();
    const costBps = Number.isFinite(Number(opts.costBps)) ? Number(opts.costBps) : mk.costBps;
    const atr14 = calcAtr(bs, 14);
    const riskDist = atr14 > 0 ? 1.5 * atr14 : null;
    const riskFrac = riskDist && last.close > 0 ? riskDist / last.close : null;
    const cR = (bps) => (riskFrac ? Number((bps / 1e4 / riskFrac).toFixed(3)) : null);
    const costR = cR(costBps);
    const highFriction = costR != null && costR > 0.12;
    const isCrypto = mk.market.startsWith('crypto');
    // 已有趨勢持倉的移動停損參考：近 20 根最高（低）價 ∓ 2×ATR（與回測的吊燈出場一樣追蹤極值）
    const w20 = bs.slice(-20);
    const hh20 = Math.max(...w20.map((b) => b.high)), ll20 = Math.min(...w20.map((b) => b.low));
    const pz = bs.length >= 60 ? detectPatterns(bs).structStop : null;
    const intraday = isIntraday(res);
    let session = null;
    if (intraday) {
      session = { ...nySession(), basis: '現在的紐約時間（不是最後一根 K 棒）' };
      if (!isCrypto) session.volNote = '量能／振幅倍數來自加密貨幣資料，不適用此市場';
    }

    return {
      symbol: symbolKey(), resolution: chart().resolution(), lastClose: roundPrice(last.close), lastBarTime: last.time,
      trendBias: bias,                                   // 收盤 vs EMA50 且 EMA20 vs EMA50（回測中當高時框濾網最有用）
      aboveSma: { sma50: s50 == null ? null : last.close > s50, sma100: s100 == null ? null : last.close > s100, sma200: s200 == null ? null : last.close > s200 },
      momentumPct: { ret20: r(ret(20)), ret60: r(ret(60)) },   // 時間序列動能：20／60 根報酬
      donchian20: c20 && { high: roundPrice(c20.high), low: roundPrice(c20.low), lastBreakout: lastBreakout(20) },
      donchian55: c55 && { high: roundPrice(c55.high), low: roundPrice(c55.low), lastBreakout: lastBreakout(55) },
      friction: {
        market: mk.market,                               // crypto_spot／crypto_perp／stock／其他
        costBps,                                         // 這次採用的來回成本
        riskDistPct: r(riskFrac),                        // 1.5×ATR 初始停損寬度（%）
        costR,                                           // 來回成本吃掉多少 R
        spotCostR: isCrypto ? cR(25) : null,             // 加密：現貨 25bp 時
        perpCostR: isCrypto ? cR(10) : null,             // 加密：永續 10bp 時
        highFriction,                                    // costR > 0.12R 即高摩擦（如加密 1H），實證扣費後幾乎必虧
        note: highFriction
          ? `高摩擦警示：1.5×ATR 停損過窄，來回 ${costBps}bp 成本超過 0.12R，不建議直接開單（改看 4H/1D）`
          : '摩擦可控：停損距離足以吸收交易成本（仍須配合日線方向）',
        ...(mk.note ? { marketNote: mk.note } : {}),
      },
      session,                                           // 只在 1H／4H 等日內時框回傳；日線以上為 null（時段無意義）
      execution: atr14 > 0 ? {
        atr14: roundPrice(atr14),
        stop15Atr: { long: roundPrice(last.close - riskDist), short: roundPrice(last.close + riskDist) },   // 新單初始停損（1D）
        breakeven1R: { long: roundPrice(last.close + riskDist), short: roundPrice(last.close - riskDist) },
        target3R: { long: roundPrice(last.close + 3 * riskDist), short: roundPrice(last.close - 3 * riskDist) },
        structStop: pz,                                  // 新單初始停損（4H）：最近確認擺盪點外 0.25×ATR，valid＝0.3～6 ATR
        existingTrendTrail2Atr: {                        // 已有趨勢持倉的移動停損參考，不是新單的初始停損
          long: roundPrice(hh20 - 2 * atr14), short: roundPrice(ll20 + 2 * atr14),
          note: '持倉中才用：近 20 根最高價 −2×ATR（多）／最低價 +2×ATR（空），只往有利方向移動',
        },
        avoidLimitPullbackOnBreakout: true,              // 實證顯示突破等回踩限價單會錯過大波段、吃滿假突破
        byTimeframe: {                                   // 型態進出場研究（訓練 ≤2022／驗證 2023–24／保留 2025–26 都較好的做法）
          '1D': '新單 stop15Atr，+1R 移保本看 3R；或 2×ATR 吊燈移動停損',
          '4H': 'structStop（擺盪點外 0.25×ATR）＋ 1:2 停利；只在來回 ≤10bp（永續／掛單）評估，現貨 25bp 不適用',
          '1H': '現貨 25bp 成本下所有出場都虧（兩平 ≤ 11bp），只用來細修進場',
          entry: 'W/M 收盤確認突破頸線、次根進場，不等回測；波段多單用突破前高，不買更高低點；斐波那契只當觀察區',
          triangle: '見 patterns().triangleRules：1D 用 oco 雙向掛單或收盤突破；4H 只做紙上記錄、不用日線濾網；1H 不做',
          avoid: '量度目標一次全出、週末低量突破、逆日線方向（三角收斂例外）',
        },
      } : null,
    };
  }

  /**
   * 一次完成：補足歷史 → 趨勢狀態＋支撐壓力＋順勢結構＋型態座標＋指標（建議分析時都用這個）。
   * 預設不含 FVG／訂單塊（回測無優勢）；使用者指定要看再呼叫 TVC.smc()。
   */
  async function analyze(n = 300, history = 1000) {
    const load = await ensureBars(Math.max(history, n));
    return { info: info(), load, edge: edge(), levels: levels(n), structure: structure(n), patterns: patterns(n), studies: studies() };
  }

  window.TVC = {
    version: '1.6.1', info, bars, ensureBars, analyze, edge, studies, levels, structure, patterns, detectPatterns,
    smc, draw, clearAi, listAi, setSymbol, setResolution,
  };
  return { ok: true, version: window.TVC.version, ...info() };
})();
