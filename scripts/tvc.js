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
 *   await TVC.analyze(n, history)    補足歷史後一次回傳 info／edge／levels／smc／studies（建議用這個）
 *   TVC.edge()                       有實證支持的趨勢／動能狀態（趨勢方向、20/60 根動能、Donchian 20/55）
 *   await TVC.ensureBars(n)          往左補載歷史 K 線到至少 n 根（不移動畫面）
 *   TVC.info()                       商品／時框／K 線數
 *   TVC.bars(n)                      最近 n 根 K 線 [{time,open,high,low,close,volume}]
 *   TVC.studies()                    圖上指標與最新數值
 *   TVC.levels(n)                    支撐壓力區（近 n 根）、ATR、EMA20/50/200 與 RSI14（全部已載入 K 線）
 *   TVC.smc(n)                       BOS/CHoCH、未回補 FVG、訂單塊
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

  function smc(n = 300) {
    const bs = bars(n);
    if (bs.length < 20) throw new Error('K 線不足 20 根，無法做 SMC 分析。');
    const atr = calcAtr(bs, 14);
    const last = bs[bs.length - 1];
    const { highs, lows } = pivots(bs, 2, 2);
    let trend = 'neutral';
    const breaks = [];
    let sh = highs[0] || null, sl = lows[0] || null, hp = 0, lp = 0;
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
   * 依 America/New_York 時鐘（自動跟隨美東夏令時間）分類交易時段。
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
   * 有實證支持的「趨勢／動能＋執行摩擦＋時段＋非對稱出場」狀態（v1.4，見 references/evidence.md）。
   * 注意最後一根可能還沒收盤；donchian 的 high/low 是「不含最後一根」的前 N 根高低點（收盤突破它才算訊號）。
   */
  function edge() {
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

    // 執行摩擦閘門：1.5×ATR 停損寬度下，來回成本吃掉多少 R（自家回測：1H 兩平成本 ≤ 11bp）
    const atr14 = calcAtr(bs, 14);
    const riskDist = atr14 > 0 ? 1.5 * atr14 : null;
    const riskFrac = riskDist && last.close > 0 ? riskDist / last.close : null;
    const spotCostR = riskFrac ? Number((0.0025 / riskFrac).toFixed(3)) : null;
    const perpCostR = riskFrac ? Number((0.0010 / riskFrac).toFixed(3)) : null;
    const highFriction = spotCostR != null && spotCostR > 0.12;
    const recent20Cl = cl.slice(-20);
    const hhClose20 = Math.max(...recent20Cl), llClose20 = Math.min(...recent20Cl);

    return {
      symbol: symbolKey(), resolution: chart().resolution(), lastClose: roundPrice(last.close), lastBarTime: last.time,
      trendBias: bias,                                   // 收盤 vs EMA50 且 EMA20 vs EMA50（回測中當高時框濾網最有用）
      aboveSma: { sma50: s50 == null ? null : last.close > s50, sma100: s100 == null ? null : last.close > s100, sma200: s200 == null ? null : last.close > s200 },
      momentumPct: { ret20: r(ret(20)), ret60: r(ret(60)) },   // 時間序列動能：20／60 根報酬
      donchian20: c20 && { high: roundPrice(c20.high), low: roundPrice(c20.low), lastBreakout: lastBreakout(20) },
      donchian55: c55 && { high: roundPrice(c55.high), low: roundPrice(c55.low), lastBreakout: lastBreakout(55) },
      friction: {
        riskDistPct: r(riskFrac),                        // 1.5×ATR 初始停損寬度（%）
        spotCostR,                                       // 現貨來回 25bp 吃掉多少 R
        perpCostR,                                       // 永續來回 10bp 吃掉多少 R
        highFriction,                                    // >0.12R 即高摩擦（如 1H），實證扣費後幾乎必虧
        note: highFriction
          ? '高摩擦警示：1.5×ATR 停損過窄，現貨來回成本超過 0.12R，不建議直接開單（改看 4H/1D）'
          : '摩擦可控：停損距離足以吸收交易成本（仍須配合日線方向）',
      },
      session: nySession(last.time),
      execution: atr14 > 0 ? {
        atr14: roundPrice(atr14),
        stop15Atr: { long: roundPrice(last.close - riskDist), short: roundPrice(last.close + riskDist) },
        breakeven1R: { long: roundPrice(last.close + riskDist), short: roundPrice(last.close - riskDist) },
        target3R: { long: roundPrice(last.close + 3 * riskDist), short: roundPrice(last.close - 3 * riskDist) },
        chandelier2Atr: { long: roundPrice(hhClose20 - 2 * atr14), short: roundPrice(llClose20 + 2 * atr14) },
        avoidLimitPullbackOnBreakout: true,              // 實證顯示突破等回踩限價單會錯過大波段、吃滿假突破
        byTimeframe: {                                   // v1.4 型態進出場研究（訓練 ≤2022／驗證 2023–24／保留 2025–26 都較好的做法）
          '1D': '1.5×ATR 停損，+1R 移保本看 3R；或 2×ATR 吊燈移動停損',
          '4H': '結構停損（型態極值外 0.25×ATR）＋ 1:2 停利',
          '1H': '現貨 25bp 成本下所有出場都虧（兩平 ≤ 11bp），只用來細修進場',
          entry: 'W/M 收盤確認突破頸線、次根進場，不等回測；波段多單用突破前高，不買更高低點；斐波那契只當觀察區',
          avoid: '量度目標一次全出、週末低量突破、逆日線方向',
        },
      } : null,
    };
  }

  /** 一次完成：補足歷史 → 支撐壓力＋指標＋SMC＋趨勢狀態（建議分析時都用這個） */
  async function analyze(n = 300, history = 1000) {
    const load = await ensureBars(Math.max(history, n));
    return { info: info(), load, edge: edge(), levels: levels(n), smc: smc(n), studies: studies() };
  }

  window.TVC = { version: '1.4.0', info, bars, ensureBars, analyze, edge, studies, levels, smc, draw, clearAi, listAi, setSymbol, setResolution };
  return { ok: true, version: window.TVC.version, ...info() };
})();
