const fs = require('fs');

// ================= CONFIG (LIVE BOT - SINGLE SETUP: STRONG DMZ + SIDEWAYS SPZ | BUY ONLY | SL BELOW SWING | RR 1:2) =================
const SYMBOL = 'PAXGUSDT';
const INTERVAL = '15m';
const LIMIT = 1000;
const SPREAD = 0.40;
const SL_BUFFER = 0.20;
const MIN_RISK_POINTS = 0.50;
const RR_RATIO = 2.0;
const LOT_SIZE = 0.01;
const INITIAL_BALANCE = 1000;

const SPZ_MIN_BARS = 6;
const SPZ_MAX_BARS = 20;
const SPZ_MAX_HEIGHT_MULT = 4.5;
const BREAKOUT_BODY_RATIO = 0.60;
const BREAKOUT_RANGE_MULT = 1.35;
const MIN_RALLY_MULT = 1.5;
const MAX_ZONE_AGE_BARS = 140;
const REJ_MIN_LOWER_WICK = 0.35;
// ====================================================================================================================================

const ENDPOINTS = [
  'https://api.binance.com/api/v3/klines',
  'https://data-api.binance.vision/api/v3/klines',
  'https://api1.binance.com/api/v3/klines',
  'https://api2.binance.com/api/v3/klines'
];

async function fetchCandles() {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const base = ENDPOINTS[attempt % ENDPOINTS.length];
    const url = `${base}?symbol=${SYMBOL}&interval=${INTERVAL}&limit=${LIMIT}`;
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'application/json'
        }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} (${base})`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('Invalid JSON');
      return data.map(r => ({
        time: Math.floor(r[0] / 1000),
        open: parseFloat(r[1]),
        high: parseFloat(r[2]),
        low: parseFloat(r[3]),
        close: parseFloat(r[4])
      }));
    } catch (err) {
      lastErr = err;
      await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function getAvgRange(candles, endIdx, lookback = 20) {
  const start = Math.max(0, endIdx - lookback);
  let sum = 0, count = 0;
  for (let i = start; i < endIdx; i++) {
    sum += (candles[i].high - candles[i].low);
    count++;
  }
  return count > 0 ? sum / count : 1;
}

function detectSidewaysDmzBreakout(candles, idx) {
  if (idx < SPZ_MAX_BARS + 5) return null;
  const c = candles[idx];
  const range = c.high - c.low;
  if (range <= 0 || c.close <= c.open) return null;

  const bodyRatio = (c.close - c.open) / range;
  const avgRange = getAvgRange(candles, idx - 1, 20);
  if (bodyRatio < BREAKOUT_BODY_RATIO || range < avgRange * BREAKOUT_RANGE_MULT) return null;

  for (let len = SPZ_MIN_BARS; len <= SPZ_MAX_BARS; len++) {
    const start = idx - len;
    let boxHigh = -Infinity, boxLow = Infinity;
    for (let k = start; k < idx; k++) {
      if (candles[k].high > boxHigh) boxHigh = candles[k].high;
      if (candles[k].low < boxLow) boxLow = candles[k].low;
    }

    const boxHeight = boxHigh - boxLow;
    if (boxHeight <= 0 || boxHeight > avgRange * SPZ_MAX_HEIGHT_MULT) continue;

    const mid = (boxHigh + boxLow) / 2;
    let upperTouches = 0, lowerTouches = 0, greens = 0, reds = 0;
    for (let k = start; k < idx; k++) {
      if (candles[k].high >= mid + boxHeight * 0.20) upperTouches++;
      if (candles[k].low <= mid - boxHeight * 0.20) lowerTouches++;
      if (candles[k].close > candles[k].open) greens++;
      else if (candles[k].close < candles[k].open) reds++;
    }

    const isRealSideways = upperTouches >= 2 && lowerTouches >= 2 && greens >= 2 && reds >= 2;
    const brokeOutCleanly = c.close > boxHigh && c.open <= boxHigh + avgRange * 0.3;

    if (isRealSideways && brokeOutCleanly) {
      return {
        breakoutIdx: idx,
        startTime: candles[start].time,
        dmzTop: boxHigh,
        dmzBottom: boxLow,
        boxHeight,
        rallyConfirmed: (c.high - boxHigh) >= (boxHeight * MIN_RALLY_MULT),
        peakHigh: c.high
      };
    }
  }
  return null;
}

function isZoneEntryCandle(c, dmzBottom) {
  if (c.close <= dmzBottom) return false;
  const range = c.high - c.low;
  if (range <= 0) return false;
  const lowerWick = Math.min(c.open, c.close) - c.low;
  return (lowerWick / range) >= REJ_MIN_LOWER_WICK || c.close > c.open;
}

function simulateLive(candles) {
  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: candles[0].time, value: balance }];
  let activeZone = null;
  let openTrade = null;

  for (let i = SPZ_MAX_BARS + 5; i < candles.length; i++) {
    const c = candles[i];

    if (openTrade) {
      let exitPrice = null, exitReason = null;
      if (c.low <= openTrade.sl) { exitPrice = openTrade.sl; exitReason = 'SL'; }
      else if (c.high >= openTrade.tp) { exitPrice = openTrade.tp; exitReason = 'TP'; }

      if (exitReason) {
        const isWin = exitReason === 'TP';
        const priceDiff = exitPrice - openTrade.entry;
        const pnl = priceDiff * (LOT_SIZE * 100);
        balance += pnl;
        if (balance > peakBalance) peakBalance = balance;
        const dd = peakBalance > 0 ? ((peakBalance - balance) / peakBalance) * 100 : 0;
        if (dd > maxDrawdownPct) maxDrawdownPct = dd;

        trades.push({ ...openTrade, exit: exitPrice, exitTime: c.time, exitReason, result: isWin ? 'WIN' : 'LOSS', pnl, priceDiff });
        equityCurve.push({ time: c.time, value: balance });
        openTrade = null;
      }
      continue;
    }

    if (activeZone) {
      if (c.high > activeZone.peakHigh) {
        activeZone.peakHigh = c.high;
        if ((activeZone.peakHigh - activeZone.dmzTop) >= (activeZone.boxHeight * MIN_RALLY_MULT)) {
          activeZone.rallyConfirmed = true;
        }
      }

      if ((i - activeZone.breakoutIdx) > MAX_ZONE_AGE_BARS || c.close < activeZone.dmzBottom) {
        activeZone = null;
      } else if (activeZone.rallyConfirmed && i > activeZone.breakoutIdx + 2) {
        if (c.low <= activeZone.dmzTop && c.low >= activeZone.dmzBottom - SL_BUFFER) {
          if (isZoneEntryCandle(c, activeZone.dmzBottom)) {
            const entry = c.close + SPREAD;
            const rawSwingLow = Math.min(activeZone.dmzBottom, c.low);
            let sl = rawSwingLow - SL_BUFFER;
            if (entry - sl < MIN_RISK_POINTS) sl = entry - MIN_RISK_POINTS;

            const riskPoints = entry - sl;
            const tp = entry + (riskPoints * RR_RATIO);

            openTrade = {
              side: 'BUY', lot: LOT_SIZE, entry, sl, tp,
              riskPoints: Number(riskPoints.toFixed(2)), rr: RR_RATIO,
              entryType: 'DMZ_SPZ_SIDEWAYS', bestZone: 'DMZ + SPZ',
              entryTime: c.time, dmzTop: activeZone.dmzTop, dmzBottom: activeZone.dmzBottom
            };
            activeZone = null;
            continue;
          }
        }
      }
    }

    if (!openTrade) {
      const newZone = detectSidewaysDmzBreakout(candles, i);
      if (newZone) activeZone = newZone;
    }
  }

  const wins = trades.filter(t => t.result === 'WIN').length;
  const losses = trades.filter(t => t.result === 'LOSS').length;
  const totalTrades = trades.length;
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const netProfit = balance - INITIAL_BALANCE;
  const grossProfit = trades.filter(t => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter(t => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));

  let statusText = 'กำลังสแกนหากรอบไซด์เวย์ SPZ + DMZ ที่เบรกพุ่งขึ้นแรงๆ (ท่าเดียว)';
  if (openTrade) {
    statusText = `กำลังถือ BUY (DMZ+SPZ) @ ${openTrade.entry.toFixed(2)} | SL: ${openTrade.sl.toFixed(2)} | TP: ${openTrade.tp.toFixed(2)}`;
  } else if (activeZone) {
    statusText = activeZone.rallyConfirmed
      ? `พบ DMZ+SPZ แข็งแกร่ง (${activeZone.dmzBottom.toFixed(2)} - ${activeZone.dmzTop.toFixed(2)}) รอกราฟย่อลงมาแตะโซนเพื่อเข้า BUY`
      : `เบรกกรอบ SPZ แล้ว (${activeZone.dmzBottom.toFixed(2)} - ${activeZone.dmzTop.toFixed(2)}) รอราคาพุ่งยืนยันระยะ`;
  }

  const recentCandles = candles.slice(-180).map(c => [c.time, c.open, c.high, c.low, c.close]);

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    symbol: SYMBOL,
    lastPrice: candles[candles.length - 1].close,
    statusText,
    balance,
    openTrade,
    activeSetup: activeZone,
    candidateDmz: activeZone ? { top: activeZone.dmzTop, bottom: activeZone.dmzBottom } : null,
    recentCandles,
    stats: {
      totalTrades, wins, losses, winRate, netProfit,
      profitFactor: grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? 99 : 0),
      maxDrawdownPct
    },
    equityCurve,
    trades: trades.reverse()
  };
}

(async () => {
  const candles = await fetchCandles();
  const data = simulateLive(candles);
  fs.writeFileSync('data.json', JSON.stringify(data, null, 2));
  console.log(`Updated live data.json (DMZ+SPZ Single Setup) | Price: $${data.lastPrice} | Status: ${data.statusText}`);
})();
