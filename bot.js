// FreeView 24/7 Gold Backtest Bot — Strategy: BOS + Liquidity ($$) + Gap (FVG) + Spz
// Timeframe: M15 | Mode: SELL ONLY | RR: 1:2 | Runtime: Node.js 20+ (Zero Dependencies)

const fs = require('fs');
const path = require('path');

const CONFIG = {
  symbolLabel: 'XAUUSD',
  binanceSymbol: 'PAXGUSDT', // 24/7 Gold Spot proxy
  timeframe: '15m',
  side: 'SELL_ONLY',
  rr: 2.0,                   // Risk : Reward = 1 : 2
  startingBalance: 1000,     // พอร์ตจำลองเริ่มต้น ($)
  riskPerTrade: 50,          // ความเสี่ยงต่อไม้ ($) -> แพ้ -50 / ชนะ +100
  slBuffer: 1.5,             // เผื่อระยะเหนือโซน Spz ($)
  minSlDist: 3.0,            // ระยะ SL ขั้นต่ำ ($)
  maxSlDist: 40.0,           // ระยะ SL สูงสุด ($)
  pivotLen: 2,               // ความไวในการหาจุด Swing High/Low
  setupExpireBars: 40,       // อายุของ Setup (40 แท่ง M15 = 10 ชม.)
  dataFile: path.join(__dirname, 'data.json')
};

async function fetchCandles(limit = 500) {
  const q = `symbol=${CONFIG.binanceSymbol}&interval=${CONFIG.timeframe}&limit=${limit}`;
  const urls = [
    `https://data-api.binance.vision/api/v3/klines?${q}`,
    `https://api.binance.com/api/v3/klines?${q}`
  ];
  let lastErr;
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = await res.json();
      return raw.map(k => ({
        time: Math.floor(k[0] / 1000),
        open: parseFloat(k[1]),
        high: parseFloat(k[2]),
        low: parseFloat(k[3]),
        close: parseFloat(k[4]),
        volume: parseFloat(k[5])
      }));
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to fetch Binance klines');
}

function loadState() {
  if (fs.existsSync(CONFIG.dataFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG.dataFile, 'utf8'));
      if (parsed && typeof parsed.balance === 'number' && Array.isArray(parsed.trades)) {
        return parsed;
      }
    } catch (_) {}
  }
  return {
    meta: {
      symbol: CONFIG.symbolLabel,
      timeframe: 'M15',
      strategy: 'BOS-LQ-GAP (SELL ONLY)',
      rr: CONFIG.rr,
      riskPerTrade: CONFIG.riskPerTrade,
      startingBalance: CONFIG.startingBalance
    },
    balance: CONFIG.startingBalance,
    peakBalance: CONFIG.startingBalance,
    maxDrawdownPct: 0,
    lastProcessedTime: 0,
    lastPrice: 0,
    updatedAt: 0,
    openTrade: null,
    pendingSetup: null,
    trades: [],
    equityCurve: []
  };
}

function isSwingLow(candles, idx, len) {
  if (idx < len || idx + len >= candles.length) return false;
  const low = candles[idx].low;
  for (let i = idx - len; i <= idx + len; i++) {
    if (i !== idx && candles[i].low <= low) return false;
  }
  return true;
}

function isSwingHigh(candles, idx, len) {
  if (idx < len || idx + len >= candles.length) return false;
  const high = candles[idx].high;
  for (let i = idx - len; i <= idx + len; i++) {
    if (i !== idx && candles[i].high >= high) return false;
  }
  return true;
}

function findBearishSetup(candles, bosIdx, swingLowIdx) {
  // 1. หาจุดสูงสุดของโซน Supply (Spz) ระหว่างสวิงโลว์ก่อนหน้าถึงแท่งที่เกิด BOS
  const scanStart = Math.max(2, swingLowIdx - 12);
  let spzIdx = scanStart;
  let spzHigh = -Infinity;
  for (let i = scanStart; i < bosIdx; i++) {
    if (candles[i].high > spzHigh) {
      spzHigh = candles[i].high;
      spzIdx = i;
    }
  }
  if (!Number.isFinite(spzHigh)) return null;

  // 2. หา Bearish FVG (Gap): candle[k-2].low > candle[k].high ในช่วงขาลงจาก Spz -> BOS
  let bestFvg = null;
  for (let k = bosIdx; k >= Math.max(2, spzIdx + 1); k--) {
    const gapTop = candles[k - 2].low;
    const gapBottom = candles[k].high;
    if (gapTop > gapBottom) {
      const gapSize = gapTop - gapBottom;
      if (gapSize >= 0.3) { // กรอง Gap ที่เล็กเกินไป
        bestFvg = { top: gapTop, bottom: gapBottom, time: candles[k].time };
        break; // เอา Gap ที่ใกล้จุด BOS ที่สุด
      }
    }
  }
  if (!bestFvg) return null;

  // ตรวจสอบระยะ SL (เหนือ Spz + buffer)
  const entryRef = bestFvg.bottom;
  const slPrice = spzHigh + CONFIG.slBuffer;
  const slDist = slPrice - entryRef;
  if (slDist < CONFIG.minSlDist || slDist > CONFIG.maxSlDist) return null;

  return {
    bosTime: candles[bosIdx].time,
    bosLevel: candles[swingLowIdx].low,
    spzHigh: Number(spzHigh.toFixed(2)),
    fvgTop: Number(bestFvg.top.toFixed(2)),
    fvgBottom: Number(bestFvg.bottom.toFixed(2)),
    idmHigh: null,
    sweptIdm: false,
    barsSinceBos: 0,
    expiresAt: candles[bosIdx].time + CONFIG.setupExpireBars * 900
  };
}

function runEngine(state, candles) {
  // ใช้เฉพาะแท่งที่ปิดแล้ว (ตัดแท่งสุดท้ายที่กำลังวิ่งอยู่)
  const closedCount = candles.length - 1;
  if (closedCount < 20) return state;

  const lastCandle = candles[candles.length - 1];
  state.lastPrice = lastCandle.close;

  // หาจุดเริ่มต้นในการประมวลผล (ถ้าเพิ่งรันครั้งแรก จะแบคเทสย้อนหลัง 500 แท่งอัตโนมัติ)
  let startIdx = 15;
  if (state.lastProcessedTime > 0) {
    const foundIdx = candles.findIndex(c => c.time > state.lastProcessedTime);
    if (foundIdx === -1 || foundIdx >= closedCount) {
      // ยังไม่มีแท่งใหม่ปิด แต่เช็กแท่งปัจจุบันเผื่อชน TP/SL แล้ว
      checkLiveOpenTrade(state, lastCandle);
      return state;
    }
    startIdx = Math.max(15, foundIdx);
  } else {
    state.equityCurve = [{ time: candles[startIdx].time, value: state.balance }];
  }

  // เก็บสวิงโลว์ล่าสุดที่ยืนยันแล้ว
  let lastSwingLow = null;
  for (let i = CONFIG.pivotLen; i < startIdx - CONFIG.pivotLen; i++) {
    if (isSwingLow(candles, i, CONFIG.pivotLen)) {
      lastSwingLow = { idx: i, price: candles[i].low, time: candles[i].time, broken: false };
    }
  }

  for (let i = startIdx; i < closedCount; i++) {
    const c = candles[i];

    // อัปเดตสวิงโลว์ที่เพิ่งยืนยัน (ย้อนหลัง pivotLen แท่ง)
    const checkSwingIdx = i - CONFIG.pivotLen;
    if (isSwingLow(candles, checkSwingIdx, CONFIG.pivotLen)) {
      lastSwingLow = {
        idx: checkSwingIdx,
        price: candles[checkSwingIdx].low,
        time: candles[checkSwingIdx].time,
        broken: false
      };
    }

    // 1) ถ้ามีไม้ SELL เปิดอยู่ -> เช็กชน SL หรือ TP
    if (state.openTrade) {
      const tr = state.openTrade;
      let exitPrice = null;
      let exitReason = null;

      // เช็ก SL ก่อนเพื่อความรัดกุม (Conservative)
      if (c.high >= tr.sl) {
        exitPrice = tr.sl;
        exitReason = 'SL';
      } else if (c.low <= tr.tp) {
        exitPrice = tr.tp;
        exitReason = 'TP';
      }

      if (exitReason) {
        closeTrade(state, exitPrice, exitReason, c.time);
      }
      state.lastProcessedTime = c.time;
      continue;
    }

    // 2) ถ้ามี Pending Setup (รอราคากวาด $$ แล้วแตะ Gap)
    if (state.pendingSetup) {
      const s = state.pendingSetup;
      s.barsSinceBos += 1;

      // หมดอายุ หรือ ราคาพุ่งทะลุ Spz ไปแล้ว -> ยกเลิก Setup
      if (c.time > s.expiresAt || c.high > s.spzHigh + CONFIG.slBuffer) {
        state.pendingSetup = null;
      } else {
        // หาจุด Liquidity ($$ / Inducement) ระหว่างทางใต้กล่อง Gap
        const prevIdx = i - 1;
        if (
          prevIdx >= 2 &&
          candles[prevIdx].high < s.fvgBottom &&
          candles[prevIdx].high >= candles[prevIdx - 1].high &&
          candles[prevIdx].high >= c.high
        ) {
          if (s.idmHigh === null || candles[prevIdx].high < s.idmHigh) {
            s.idmHigh = Number(candles[prevIdx].high.toFixed(2));
          }
        }

        // เช็กว่าแท่งนี้กวาด Liquidity ($$) หรือยัง
        if (s.idmHigh !== null && c.high > s.idmHigh) {
          s.sweptIdm = true;
        }

        // เข้าไม้ SELL เมื่อราคากวาด $$ แล้วพุ่งมาแตะกล่อง Gap (FVG)
        if (s.sweptIdm && c.high >= s.fvgBottom && s.barsSinceBos >= 2) {
          const entry = Number(s.fvgBottom.toFixed(2));
          const sl = Number((s.spzHigh + CONFIG.slBuffer).toFixed(2));
          const slDist = sl - entry;
          const tp = Number((entry - slDist * CONFIG.rr).toFixed(2));

          state.openTrade = {
            id: `T_${c.time}`,
            side: 'SELL',
            entry,
            sl,
            tp,
            slPoints: Math.round(slDist * 100),
            tpPoints: Math.round(slDist * CONFIG.rr * 100),
            entryTime: c.time,
            bosLevel: s.bosLevel,
            idmHigh: s.idmHigh,
            fvgZone: `${s.fvgBottom} - ${s.fvgTop}`
          };
          state.pendingSetup = null;
          state.lastProcessedTime = c.time;
          continue;
        }
      }
    }

    // 3) ตรวจจับ Bearish BOS ใหม่ (แท่งเทียนปิดต่ำกว่า Swing Low ล่าสุด)
    if (!state.openTrade && lastSwingLow && !lastSwingLow.broken && c.close < lastSwingLow.price) {
      lastSwingLow.broken = true;
      const newSetup = findBearishSetup(candles, i, lastSwingLow.idx);
      if (newSetup) {
        state.pendingSetup = newSetup;
      }
    }

    state.lastProcessedTime = c.time;
  }

  // เช็กแท่งปัจจุบันที่ยังไม่ปิด เผื่อแตะ TP/SL ไปแล้ว
  checkLiveOpenTrade(state, lastCandle);
  return state;
}

function checkLiveOpenTrade(state, liveCandle) {
  if (!state.openTrade || !liveCandle) return;
  const tr = state.openTrade;
  if (liveCandle.high >= tr.sl) {
    closeTrade(state, tr.sl, 'SL', liveCandle.time);
  } else if (liveCandle.low <= tr.tp) {
    closeTrade(state, tr.tp, 'TP', liveCandle.time);
  }
}

function closeTrade(state, exitPrice, exitReason, exitTime) {
  const tr = state.openTrade;
  const isWin = exitReason === 'TP';
  const pnl = isWin ? Number((CONFIG.riskPerTrade * CONFIG.rr).toFixed(2)) : -CONFIG.riskPerTrade;
  const priceDiff = Number((tr.entry - exitPrice).toFixed(2));

  state.balance = Number((state.balance + pnl).toFixed(2));
  if (state.balance > state.peakBalance) state.peakBalance = state.balance;
  const ddPct = state.peakBalance > 0
    ? Number((((state.peakBalance - state.balance) / state.peakBalance) * 100).toFixed(2))
    : 0;
  if (ddPct > state.maxDrawdownPct) state.maxDrawdownPct = ddPct;

  state.trades.unshift({
    id: tr.id,
    side: tr.side,
    entry: tr.entry,
    exit: Number(exitPrice.toFixed(2)),
    sl: tr.sl,
    tp: tr.tp,
    result: isWin ? 'WIN' : 'LOSS',
    exitReason,
    pnl,
    priceDiff,
    entryTime: tr.entryTime,
    exitTime,
    fvgZone: tr.fvgZone
  });

  // เก็บประวัติสูงสุด 200 ไม้ล่าสุด
  if (state.trades.length > 200) state.trades = state.trades.slice(0, 200);

  state.equityCurve.push({ time: exitTime, value: state.balance });
  if (state.equityCurve.length > 300) state.equityCurve = state.equityCurve.slice(-300);

  state.openTrade = null;
}

function computeSummary(state) {
  const total = state.trades.length;
  const wins = state.trades.filter(t => t.result === 'WIN').length;
  const losses = total - wins;
  const winRate = total > 0 ? Number(((wins / total) * 100).toFixed(1)) : 0;
  const netProfit = Number((state.balance - state.meta.startingBalance).toFixed(2));
  const grossProfit = state.trades.filter(t => t.pnl > 0).reduce((a, b) => a + b.pnl, 0);
  const grossLoss = Math.abs(state.trades.filter(t => t.pnl < 0).reduce((a, b) => a + b.pnl, 0));
  const profitFactor = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : (grossProfit > 0 ? 99 : 0);

  state.stats = {
    totalTrades: total,
    wins,
    losses,
    winRate,
    netProfit,
    profitFactor,
    maxDrawdownPct: state.maxDrawdownPct
  };
  state.updatedAt = Math.floor(Date.now() / 1000);
  return state;
}

async function main() {
  console.log(`[BOT] Starting ${CONFIG.symbolLabel} (${CONFIG.timeframe} | ${CONFIG.side})...`);
  const state = loadState();
  const candles = await fetchCandles(500);
  runEngine(state, candles);
  computeSummary(state);

  fs.writeFileSync(CONFIG.dataFile, JSON.stringify(state, null, 2), 'utf8');
  console.log(`[BOT] Done! Balance: $${state.balance} | Trades: ${state.stats.totalTrades} | WinRate: ${state.stats.winRate}%`);
}

main().catch(err => {
  console.error('[BOT ERROR]', err);
  process.exit(1);
});
