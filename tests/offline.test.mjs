// Offline test for scripts/tvc.js — no browser, no TradingView account.
//   node tests/offline.test.mjs
// A fake window.TradingViewApi serves fixture bars (Binance BTCUSDT 1D, ETHUSDT 4H, 1500 bars each).
// *.expected.json were produced by the Python backtest implementation (ta-backtest: indicators.zigzag,
// patterns.classic_patterns, signals.smc_structure_events); the JS port must reproduce them exactly.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'scripts', 'tvc.js'), 'utf8');
const fx = (name) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', name), 'utf8'));

let failed = 0, passed = 0;
const ok = (cond, msg, extra) => {
  if (cond) { passed++; return; }
  failed++;
  console.error(`FAIL: ${msg}`, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400));
};

// ── fake TradingView ───────────────────────────────────────────
function mount({ bars, symbol, res, si }) {
  const st = { bars, symbol, res, si, shapes: new Map(), next: 1 };
  const series = {
    bars: () => ({ lastIndex: () => st.bars.length - 1, firstIndex: () => 0, size: () => st.bars.length, valueAt: (i) => st.bars[i] }),
    symbolInfo: () => st.si, endOfData: () => true, requestMoreData: () => {},
  };
  const model = { mainSeries: () => series };
  const add = (kind) => async (pt, o) => { const id = `S${st.next++}`; st.shapes.set(id, { kind, pt, o }); return id; };
  const chart = {
    symbol: () => st.symbol, resolution: () => st.res,
    getVisibleRange: () => ({ from: st.bars[Math.max(0, st.bars.length - 150)][0], to: st.bars[st.bars.length - 1][0] }),
    getAllStudies: () => [], getStudyById: () => null,
    createShape: add('shape'), createMultipointShape: add('multi'),
    getShapeById: () => ({ setProperties() {}, getProperties: () => ({}) }),
    removeEntity: (id) => st.shapes.delete(id),
    setSymbol: (s) => { st.symbol = s; },
  };
  const widget = { model: () => model, setResolution: (r) => { st.res = r; }, getResolution: () => st.res };
  const window = { TradingViewApi: { activeChart: () => chart, _chartWidgetCollection: { activeChartWidget: { _value: widget } } } };
  const ctx = vm.createContext({ window, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, setTimeout, console });
  const ret = vm.runInContext(src, ctx);
  return { TVC: window.TVC, st, ret };
}

const CRYPTO = { type: 'crypto', exchange: 'BINANCE', typespecs: ['crypto'], pricescale: 100, minmov: 1 };

// ── 1. pattern port == Python reference ───────────────────────
for (const name of ['BTCUSDT_1d', 'ETHUSDT_4h']) {
  const bars = fx(`${name}.bars.json`), exp = fx(`${name}.expected.json`);
  const { TVC } = mount({ bars, symbol: `BINANCE:${exp.symbol}`, res: exp.tf === '1d' ? '1D' : '240', si: CRYPTO });
  const bs = bars.map((v) => ({ time: v[0], open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] }));
  const r = TVC.detectPatterns(bs);
  ok(r.zigzag.length === exp.zigzag.length, `${name}: zigzag pivot count`, [r.zigzag.length, exp.zigzag.length]);
  const zzBad = exp.zigzag.findIndex((p, q) => {
    const j = r.zigzag[q];
    return !j || j.i !== p.i || j.kind !== p.kind || j.confirm !== p.confirm || Math.abs(j.price - p.price) > 1e-9 * Math.abs(p.price);
  });
  ok(zzBad === -1, `${name}: zigzag pivots identical`, zzBad === -1 ? undefined : [exp.zigzag[zzBad], r.zigzag[zzBad]]);
  for (const type of ['DoubleTopBottom', 'Triangle']) {
    const js = [...new Set(r.events.filter((e) => e.type === type).map((e) => `${e.k},${e.side}`))].sort();
    const py = exp[type].map(([k, d]) => `${k},${d}`).sort();
    ok(JSON.stringify(js) === JSON.stringify(py), `${name}: ${type} triggers identical (${py.length})`, { js: js.length, py: py.length });
  }
  ok(Math.abs(r.atr14 - exp.atr_last) / exp.atr_last < 1e-3, `${name}: ATR14`, [r.atr14, exp.atr_last]);
  // BOS / CHoCH: last 5 structure breaks equal the Python events
  const pyBreaks = [...exp.BOS.map(([k, d]) => [k, d, 'BOS']), ...exp.CHoCH.map(([k, d]) => [k, d, 'CHoCH'])]
    .sort((x, y) => x[0] - y[0] || y[1] - x[1]).slice(-5)
    .map(([k, d, t]) => `${t}_${d > 0 ? 'BULLISH' : 'BEARISH'}@${bars[k][0]}`);
  const jsBreaks = TVC.smc(bars.length).structureBreaks.map((b) => `${b.kind}@${b.breakTime}`);
  ok(JSON.stringify(jsBreaks) === JSON.stringify(pyBreaks), `${name}: last 5 BOS/CHoCH identical`, { jsBreaks, pyBreaks });

  // ── 2. analyze(): no FVG / order blocks by default, only trend-direction BOS ──
  const a = await TVC.analyze(300, 1000);
  ok(!('smc' in a) && 'structure' in a && 'patterns' in a, `${name}: analyze() keys`, Object.keys(a));
  ok(!JSON.stringify(a).includes('unmitigatedFvgs') && !JSON.stringify(a).includes('orderBlocks'), `${name}: analyze() has no FVG/OB`);
  const s = a.structure;
  const want = s.marketBias === 'bullish' ? 'BOS_BULLISH' : s.marketBias === 'bearish' ? 'BOS_BEARISH' : null;
  ok(s.trendBos.every((b) => b.kind === want), `${name}: structure.trendBos only trend-direction BOS`, s.trendBos);
  const p = a.patterns;
  ok([...p.wm, ...p.triangles].every((x) => x.status === 'pending' || (x.status === 'triggered' && x.trigger.barsAgo <= 60)),
    `${name}: patterns only pending or triggered within 60 bars`);
  const older = TVC.patterns(1500, { maxAgeBars: 1500 });
  ok(older.wm.length >= p.wm.length && older.coverage.maxAgeBars === 1500, `${name}: maxAgeBars option widens the report`);
  for (const w of p.wm) {
    const [p0, p1, p2] = w.points;
    const long = w.side === 'long';
    ok(w.neckline.price === p1.price && (long ? w.structStop < Math.min(p0.price, p2.price) : w.structStop > Math.max(p0.price, p2.price)),
      `${name}: W/M neckline + stop beyond extreme`, w);
    ok(Math.abs(Math.abs(w.target1to2 - w.entryRef) / Math.abs(w.entryRef - w.structStop) - 2) < 0.01, `${name}: W/M 1:2 target`, w);
  }
  const ss = p.structStop;
  ok(ss.long == null || ss.long.stop < p.lastClose || !ss.long.valid, `${name}: long struct stop below price`, ss.long);
  ok(ss.short == null || ss.short.stop > p.lastClose || !ss.short.valid, `${name}: short struct stop above price`, ss.short);
  const ex = a.edge.execution;
  ok(ex && ex.existingTrendTrail2Atr && !('chandelier2Atr' in ex) && ex.structStop, `${name}: execution fields renamed`, Object.keys(ex || {}));
  ok(a.edge.friction.market === 'crypto_spot' && a.edge.friction.costBps === 25, `${name}: crypto spot 25bp`, a.edge.friction);
  if (exp.tf === '1d') ok(a.edge.session === null, `${name}: daily session is null`, a.edge.session);
  else ok(a.edge.session && a.edge.session.basis && a.edge.session.bucket, `${name}: 4H session uses now`, a.edge.session);
}

// ── 3. friction by market ────────────────────────────────────
// Synthetic low-volatility stock: daily range ~0.8% -> 1.5xATR ~1.2% of price.
const stockBars = [];
let px = 500;
for (let i = 0; i < 400; i++) {
  const o = px, c = px * (1 + 0.002 * Math.sin(i / 7));
  const h = Math.max(o, c) * 1.004, l = Math.min(o, c) * 0.996;
  stockBars.push([1600000000 + i * 86400, o, h, l, c, 1e6]);
  px = c;
}
{
  const { TVC } = mount({ bars: stockBars, symbol: 'AMEX:SPY', res: '1D', si: { type: 'fund', exchange: 'AMEX', typespecs: ['etf'] } });
  const f = TVC.edge().friction;
  ok(f.market === 'stock' && f.costBps === 10, 'SPY: stock 10bp', f);
  ok(f.highFriction === false && f.spotCostR === null, 'SPY daily: not high friction (25bp would have flagged it)', f);
  ok(0.0025 / (f.riskDistPct / 100) > 0.12, 'SPY fixture really is the 25bp false-positive case', f);
  const f2 = TVC.edge({ costBps: 25 }).friction;
  ok(f2.highFriction === true && f2.costBps === 25, 'costBps override', f2);
  // stock intraday: session present but crypto volume multipliers are not applied
  const m = mount({ bars: stockBars, symbol: 'AMEX:SPY', res: '60', si: { type: 'fund', exchange: 'AMEX', typespecs: ['etf'] } });
  const sess = m.TVC.edge().session;
  ok(sess && /不適用/.test(sess.volNote), 'SPY 1H: session note says crypto multipliers do not apply', sess);
}
{
  const bars = fx('BTCUSDT_1d.bars.json');
  const perp = mount({ bars, symbol: 'BINANCE:BTCUSDT.P', res: '1D', si: { type: 'swap', exchange: 'BINANCE', typespecs: ['crypto', 'perpetual'] } });
  const f = perp.TVC.edge().friction;
  ok(f.market === 'crypto_perp' && f.costBps === 10, 'BTCUSDT.P: perp 10bp', f);
  const nosi = mount({ bars, symbol: 'BYBIT:ETHUSDT', res: '1D', si: null });
  ok(nosi.TVC.edge().friction.market === 'crypto_spot', 'exchange-name fallback detects crypto', nosi.TVC.edge().friction);
}

// ── 4. unconfirmed trigger on a forming bar ──────────────────
{
  const bars = fx('BTCUSDT_1d.bars.json');
  const { TVC } = mount({ bars, symbol: 'BINANCE:BTCUSDT', res: '1D', si: CRYPTO });
  const exp = fx('BTCUSDT_1d.expected.json');
  // Cut the history right at the last Python double top/bottom trigger, so that bar is the (still forming) last bar.
  const [k, side] = exp.DoubleTopBottom[exp.DoubleTopBottom.length - 1];
  const bs = bars.slice(0, k + 1).map((v) => ({ time: v[0], open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] }));
  const all = TVC.detectPatterns(bs, { forming: true });
  const onLast = all.wm.filter((x) => x.trigger && x.trigger.barsAgo === 0);
  ok(onLast.length >= 1 && onLast.every((x) => (x.side === 'long' ? 1 : -1) === side), 'causal: trigger still found when history ends on it', onLast);
  ok(onLast.every((x) => x.trigger.unconfirmed === true), 'trigger on forming last bar is unconfirmed', onLast);
  const older = [...all.wm, ...all.triangles].filter((x) => x.trigger && x.trigger.barsAgo > 0);
  ok(older.length > 0 && older.every((x) => x.trigger.unconfirmed === false), 'older triggers are confirmed');
  const closed = TVC.detectPatterns(bs, { forming: false }).wm.filter((x) => x.trigger && x.trigger.barsAgo === 0);
  ok(closed.length >= 1 && closed.every((x) => x.trigger.unconfirmed === false), 'closed last bar: trigger confirmed');
}

// ── 5. drawing round trip with the pattern coordinates ───────
{
  const bars = fx('ETHUSDT_4h.bars.json');
  const { TVC, st } = mount({ bars, symbol: 'BINANCE:ETHUSDT', res: '240', si: CRYPTO });
  const p = TVC.patterns(1500);
  const w = p.wm[p.wm.length - 1] || null;
  const items = [];
  if (w) items.push({ kind: 'trend_line', startTime: w.neckline.startTime, startPrice: w.neckline.price, endTime: w.neckline.endTime, endPrice: w.neckline.price });
  const s = p.structStop.long || p.structStop.short;
  items.push({ kind: 'hline', price: s.stop, label: '結構停損' });
  items.push({ kind: 'position', direction: p.structStop.long ? 'long' : 'short', entry: p.lastClose, stop: s.stop, target: s.target1to2 });
  const d = await TVC.draw(items);
  ok(d.errors.length === 0 && d.drawn === items.length, 'draw() with pattern coordinates', d);
  ok(Math.abs(d.created.find((x) => x.kind === 'position').riskReward - 2) < 0.01, 'position box is 1:2', d.created);
  const c = await TVC.clearAi();
  ok(c.remainingTracked === 0 && st.shapes.size === 0, 'clearAi() removes only and all AI shapes', c);
}

// ── 6. triangle fields (v1.6) == Python reference (ta-backtest triangle_study definitions) ──
const near = (x, y, tol) => (x == null && y == null) || (x != null && y != null && Math.abs(x - y) <= tol);
for (const [name, res] of [['BTCUSDT_1d', '1D'], ['ETHUSDT_4h', '240']]) {
  const bars = fx(`${name}.bars.json`), ref = fx(`${name}.triangles.json`);
  const bs = bars.map((v) => ({ time: v[0], open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] }));
  const { TVC } = mount({ bars, symbol: `BINANCE:${name.split('_')[0]}`, res, si: CRYPTO });
  const js = TVC.detectPatterns(bs).triangles;
  ok(js.length === ref.length && js.every((t, q) => t.patternConfirmTime === bars[ref[q].F][0]), `${name}: same triangles as Python (${ref.length})`,
    { js: js.length, py: ref.length });
  const bad = [];
  ref.forEach((p, q) => {
    const t = js[q];
    if (!t) return;
    if ((t.setup === 'waiting') !== p.inside) bad.push(['setup', p.F]);
    if (p.k == null) { if (t.status === 'triggered') bad.push(['status', p.F]); return; }
    if (!t.trigger || t.trigger.time !== bars[p.k][0] || (t.side === 'long' ? 1 : -1) !== p.side) bad.push(['trigger', p.F]);
    if (t.beyondLastSwing !== p.beyond) bad.push(['beyond', p.F]);
    if (!near(t.apexFrac, p.apexFrac, 0.006)) bad.push(['apexFrac', p.F, t.apexFrac, p.apexFrac]);
    if ((t.busted ? t.busted.time : null) !== (p.bustK == null ? null : bars[p.bustK][0])) bad.push(['busted', p.F]);
    if (t.busted && (t.busted.side === t.side || Math.abs(Math.abs(t.busted.target1to2 - t.busted.entryRef) / Math.abs(t.busted.entryRef - t.busted.stop) - 2) > 0.01)) bad.push(['bustedPlan', p.F]);
    const pl = t.plan, R = (leg) => Math.abs(pl.entry - leg.stop);
    for (const leg of [pl.struct, pl.atr15]) {
      if (Math.abs(Math.abs(leg.target3R - pl.entry) - 3 * R(leg)) > 1e-6 * pl.entry + 0.02 || Math.abs(Math.abs(leg.be1R - pl.entry) - R(leg)) > 1e-6 * pl.entry + 0.02) bad.push(['plan', p.F]);
    }
    if (pl.struct.riskAtr < 0.99 || pl.struct.riskAtr > 4.01 || Math.abs(pl.atr15.riskAtr - 1.5) > 0.01) bad.push(['stopAtr', p.F, pl.struct.riskAtr]);
    if ('oco' in t) bad.push(['oco on triggered', p.F]);
  });
  ok(bad.length === 0, `${name}: setup / trigger / beyondLastSwing / apexFrac / busted / plan match Python`, bad.slice(0, 5));
  ok(ref.some((p) => p.inside) && ref.some((p) => !p.inside) && ref.some((p) => p.bustK != null), `${name}: fixture covers both setups and a busted case`);

  // First intrabar touch after confirmation = the OCO fill bar (Python pokeK). Before it: fresh OCO at that bar's
  // line prices; after it (still no close break): no new OCO, ocoTouched names the bar.
  const touchBad = [];
  let touchedCases = 0;
  ref.forEach((p) => {
    if (p.pokeK == null) return;
    const before = TVC.detectPatterns(bs.slice(0, p.pokeK)).triangles.find((t) => t.patternConfirmTime === bars[p.F][0]);
    if (!before || before.status !== 'pending' || !before.oco || before.ocoTouched) { touchBad.push(['before', p.F]); return; }
    const o = before.oco, hit = bars[p.pokeK][2] >= o.buyStop || bars[p.pokeK][3] <= o.sellStop;
    if (o.forBarTime !== bars[p.pokeK][0] || !hit) touchBad.push(['levels', p.F, o.buyStop, o.sellStop]);
    if (p.k != null && p.k === p.pokeK) return;
    touchedCases++;
    const after = TVC.detectPatterns(bs.slice(0, p.pokeK + 1)).triangles.find((t) => t.patternConfirmTime === bars[p.F][0]);
    if (!after || after.status !== 'pending' || 'oco' in after || !after.ocoTouched || after.ocoTouched.time !== bars[p.pokeK][0]) {
      touchBad.push(['after', p.F, after && after.ocoTouched]);
    }
  });
  ok(touchBad.length === 0 && touchedCases > 0, `${name}: OCO until the first touch, then ocoTouched (${touchedCases} touched-before-break cases)`, touchBad.slice(0, 4));

  // Pending triangle: cut history just before a 'waiting' triangle's breakout bar (no earlier touch).
  const p = ref.find((x) => x.inside && x.k != null && x.k >= x.F + 3 && x.pokeK === x.k);
  const cut = bs.slice(0, p.k);
  const pend = TVC.detectPatterns(cut).triangles.find((t) => t.patternConfirmTime === bars[p.F][0]);
  const o = pend && pend.oco;
  ok(pend && pend.status === 'pending' && o, `${name}: pending waiting triangle has OCO levels`, pend);
  if (o) {
    const slope = (o.next[0].buyStop - o.buyStop), slopeL = (o.next[0].sellStop - o.sellStop);
    ok(o.forBarTime === bars[p.k][0] && o.buyStop > o.sellStop, `${name}: OCO is for the next bar, buy above sell`, o);
    ok(Math.abs((o.next[1].buyStop - o.next[0].buyStop) - slope) < 0.02 && Math.abs((o.next[1].sellStop - o.next[0].sellStop) - slopeL) < 0.02,
      `${name}: OCO levels follow the trend lines`, o);
    ok(o.long.entry === o.buyStop && o.short.entry === o.sellStop && o.long.atr15.stop < o.buyStop && o.short.atr15.stop > o.sellStop,
      `${name}: OCO plans start at the order prices`, o);
    const up = p.side > 0;
    ok(up ? bars[p.k][2] >= o.buyStop : bars[p.k][3] <= o.sellStop, `${name}: the breakout bar reaches the OCO price on the break side`);
    const fm = TVC.detectPatterns(bs.slice(0, p.k), { forming: true }).triangles.find((t) => t.patternConfirmTime === bars[p.F][0]);
    ok(fm && fm.oco && fm.oco.forBarTime === bars[p.k - 1][0], `${name}: forming last bar -> OCO is for the current bar`, fm && fm.oco);
  }
  // patterns(): timeframe rules + warnings
  const all = TVC.patterns(1500, { maxAgeBars: 1500 });
  ok(typeof all.triangleRules === 'string' && (res === '1D' ? /oco/.test(all.triangleRules) : /紙上/.test(all.triangleRules)),
    `${name}: triangleRules for the timeframe`, all.triangleRules);
  ok(all.triangles.every((t) => Array.isArray(t.warnings)), `${name}: every triangle has warnings[]`);
  ok(all.triangles.every((t) => (t.beyondLastSwing === false) === t.warnings.some((w) => /斜線/.test(w))), `${name}: line-only warning`);
  ok(all.triangles.every((t) => (res === '240' && t.apexFrac >= 0.9) === t.warnings.some((w) => /頂點 90%/.test(w))), `${name}: 4H apex>=90% warning only on 4H`);
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
