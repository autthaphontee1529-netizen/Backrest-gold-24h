const fs = require('fs');

// ================= CONFIG (LIVE BOT - STRICT DMZ #1,#2,#3 | BELOW LQ | REACTION ENTRY | M5 HL SL | BUY ONLY | RR 1:2) =================
const SYMBOL = 'PAXGUSDT';
const SPREAD = 0.40;
const SL_BUFFER = 0.20;
const MIN_RISK_POINTS = 0.50;
const RR_RATIO = 2.0;
const LOT_SIZE = 0.01;
const INITIAL_BALANCE = 1000;

const BASE_MAX_RANGE_MULT = 0.90;
const BASE_MAX_WICK_MULT = 0.45;
const BASE_PINBAR_WICK_RATIO = 0.55;
const GREEN_MIN_BODY_RATIO = 0.65;
const GREEN_MAX_UPPER_WICK = 0.25;
const GREEN_MIN_RANGE_MULT = 1.20;

const MAX_ZONE_AGE_BARS = 140;
const REJ_MIN_LOWER_WICK = 0.30;
// =====================================================================================================================================

const ENDPOINTS = [
  'https://api.binance.com/api/v3/klines',
  'https://data-api.binance.vision/api/v3/klines',
  'https://api1.binance.com/api/v3/klines',
  'https://api2.binance.com/api/v3/klines'
];

async function fetchKlines(interval, limit = 1000) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const base = ENDPOINTS[attempt % ENDPOINTS.length];
    const url = `${base}?symbol=${SYMBOL}&interval=${interval}&limit=${limit}`;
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

function isCleanTightBase(c, avgRange) {
  const range = c.high - c.low;
  if (range <= 0) return false;
  const upperWick = c.high - Math.max(c.open, c.close);
  const lowerWick = Math.min(c.open, c.close) - c.low;
  if (range > avgRange * BASE_MAX_RANGE_MULT) return false;
  if (upperWick > avgRange * BASE_MAX_WICK_MULT) return false;
  if (lowerWick > avgRange * BASE_MAX_WICK_MULT) return false;
  if ((lowerWick / range) > BASE_PINBAR_WICK_RATIO) return false;
  if ((upperWick / range) > BASE_PINBAR_WICK_RATIO) return false;
  return true;
}

function isTightDoji(c, avgRange) {
  if (!isCleanTightBase(c, avgRange)) return false;
  return (Math.abs(c.close - c.open) / (c.high - c.low)) <= 0.35;
}

function isSmallCompactRed(c, avgRange) {
  return isCleanTightBase(c, avgRange) && c.close < c.open;
}

function detectStrictDmz123(candles, idx) {
  if (idx < 25) return null;
  const c = candles[idx];
  const range = c.high - c.low;
  if (range <= 0 || c.close <= c.open) return null;

  const avgRange = getAvgRange(candles, idx - 1, 20);
  const bodyRatio = (c.close - c.open) / range;
  const upperWickRatio = (c.high - c.close) / range;

  if (bodyRatio < GREEN_MIN_BODY_RATIO) return null;
  if (upperWickRatio > GREEN_MAX_UPPER_WICK) return null;
  if (range < avgRange * GREEN_MIN_RANGE_MULT) return null;

  const p1 = candles[idx - 1];
  const p2 = candles[idx - 2];
  const p3 = candles[idx - 3];

  if (isTightDoji(p1, avgRange) && isTightDoji(p2, avgRange)) {
    const baseBars = isTightDoji(p3, avgRange) ? [p3, p2, p1] : [p2, p1];
    const dmzTop = Math.max(...baseBars.map(b => b.high));
    const dmzBottom = Math.min(...baseBars.map(b => b.low));
    if (c.close > dmzTop) return { idx, time: p1.time, pattern: 'DMZ #2', dmzTop, dmzBottom, peakHigh: c.high, lqLevel: null, sweptLq: false };
  }
  if (isTightDoji(p1, avgRange) && range >= avgRange * 1.30 && bodyRatio >= 0.70) {
    const dmzTop = p1.high;
    const dmzBottom = Math.min(p1.low, c.low);
    if (c.close > dmzTop) return { idx, time: p1.time, pattern: 'DMZ #1', dmzTop, dmzBottom, peakHigh: c.high, lqLevel: null, sweptLq: false };
  }
  if (isSmallCompactRed(p1, avgRange) && c.close > p1.open && c.open <= p1.close + avgRange * 0.15) {
    const dmzTop = p1.high;
    const dmzBottom = Math.min(p1.low, c.low);
    return { idx, time: p1.time, pattern: 'DMZ #3', dmzTop, dmzBottom, peakHigh: c.high, lqLevel: null, sweptLq: false };
  }
  return null;
}

function checkM5HigherLow(m5Slice) {
  if (!m5Slice.length) return { hasHigherLow: false, touchSwingLow: null };
  let firstLow = Infinity, firstIdx = 0;
  for (let i = 0; i < m5Slice.length; i++) {
    if (m5Slice[i].low < firstLow) { firstLow = m5Slice[i].low; firstIdx = i; }
  }
  let hasHigherLow = false;
  for (let i = firstIdx + 1; i < m5Slice.length; i++) {
    if (m5Slice[i].low > firstLow && m5Slice[i].close > m5Slice[i].open) { hasHigherLow = true; break; }
  }
  return { hasHigherLow, touchSwingLow: firstLow };
}

function hasBullishReaction(c, dmzBottom, m5HasHigherLow) {
  if (c.close < dmzBottom) return false;
  const range = c.high - c.low;
  if (range <= 0) return false;
  const lowerWick = Math.min(c.open, c.close) - c.low;
  return (lowerWick / range) >= REJ_MIN_LOWER_WICK || c.close > c.open || m5HasHigherLow;
}

function simulateLive(m15Candles, m5Candles) {
  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: m15Candles[0].time, value: balance }];
  let activeDmz = null;
  let openTrade = null;

  for (let i = 25; i < m15Candles.length; i++) {
    const c15 = m15Candles[i];
    const c15End = c15.time + 15 * 60;
    const avgRange = getAvgRange(m15Candles, i - 1, 20);
    const m5Slice = m5Candles.filter(b => b.time >= c15.time && b.time < c15End);

    if (openTrade) {
      const checkBars = m5Slice.length ? m5Slice : [c15];
      for (const bar of checkBars) {
        if (bar.time <= openTrade.entryTime) continue;
        let exitPrice = null, exitReason = null;
        if (bar.low <= openTrade.sl) { exitPrice = openTrade.sl; exitReason = 'SL'; }
        else if (bar.high >= openTrade.tp) { exitPrice = openTrade.tp; exitReason = 'TP'; }
        if (exitReason) {
          const isWin = exitReason === 'TP';
          const priceDiff = exitPrice - openTrade.entry;
          const pnl = priceDiff * (LOT_SIZE * 100);
          balance += pnl;
          if (balance > peakBalance) peakBalance = balance;
          const dd = peakBalance > 0 ? ((peakBalance - balance) / peakBalance) * 100 : 0;
          if (dd > maxDrawdownPct) maxDrawdownPct = dd;
          trades.push({ ...openTrade, exit: exitPrice, exitTime: bar.time, exitReason, result: isWin ? 'WIN' : 'LOSS', pnl, priceDiff });
          equityCurve.push({ time: bar.time, value: balance });
          openTrade = null;
          break;
        }
      }
      if (openTrade) continue;
    }

    if (activeDmz) {
      if ((i - activeDmz.idx) > MAX_ZONE_AGE_BARS || c15.close < activeDmz.dmzBottom - SL_BUFFER) {
        activeDmz = null;
      } else {
        if (c15.high > activeDmz.peakHigh) activeDmz.peakHigh = c15.high;
        if (i >= activeDmz.idx + 3) {
          const prev = m15Candles[i - 1];
          const prev2 = m15Candles[i - 2];
          if (prev.low > activeDmz.dmzTop + avgRange * 0.25 && prev.low <= prev2.low && prev.low <= c15.low) {
            if (activeDmz.lqLevel === null || prev.low < activeDmz.lqLevel) activeDmz.lqLevel = prev.low;
          }
        }
        if (activeDmz.lqLevel !== null && c15.low < activeDmz.lqLevel) activeDmz.sweptLq = true;

        if (activeDmz.sweptLq && c15.low <= activeDmz.dmzTop && c15.low >= activeDmz.dmzBottom - SL_BUFFER) {
          const m5Info = checkM5HigherLow(m5Slice);
          if (hasBullishReaction(c15, activeDmz.dmzBottom, m5Info.hasHigherLow)) {
            const entry = c15.close + SPREAD;
            const rawSlLevel = (m5Info.hasHigherLow && m5Info.touchSwingLow !== null) ? m5Info.touchSwingLow : activeDmz.dmzBottom;
            let sl = rawSlLevel - SL_BUFFER;
            if (entry - sl < MIN_RISK_POINTS) sl = entry - MIN_RISK_POINTS;
            const riskPoints = entry - sl;
            const tp = entry + (riskPoints * RR_RATIO);

            openTrade = {
              side: 'BUY', lot: LOT_SIZE, entry, sl, tp,
              riskPoints: Number(riskPoints.toFixed(2)), rr: RR_RATIO,
              entryType: 'DMZ_BELOW_LQ',
              bestZone: `${activeDmz.pattern} < LQ ${m5Info.hasHigherLow ? '(SL ใต้สวิง M5)' : '(SL ใต้ DMZ)'}`,
              entryTime: c15.time, dmzTop: activeDmz.dmzTop, dmzBottom: activeDmz.dmzBottom, lqLevel: activeDmz.lqLevel
            };
            activeDmz = null;
            continue;
          }
        }
      }
    }

    if (!openTrade) {
      const newDmz = detectStrictDmz123(m15Candles, i);
      if (newDmz) activeDmz = newDmz;
    }
  }

  const wins = trades.filter(t => t.result === 'WIN').length;
  const losses = trades.filter(t => t.result === 'LOSS').length;
  const totalTrades = trades.length;
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const netProfit = balance - INITIAL_BALANCE;
  const grossProfit = trades.filter(t => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter(t => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));

  let statusText = 'กำลังสแกนหา DMZ ตามรูป #1-#3 (ไม่บังคับไซด์เวย์ | ตัดไส้ยาว #4,#5)';
  if (openTrade) {
    statusText = `กำลังถือ BUY (${openTrade.bestZone}) @ ${openTrade.entry.toFixed(2)} | SL: ${openTrade.sl.toFixed(2)} | TP: ${openTrade.tp.toFixed(2)}`;
  } else if (activeDmz) {
    if (activeDmz.lqLevel === null) {
      statusText = `พบ ${activeDmz.pattern} (${activeDmz.dmzBottom.toFixed(2)}-${activeDmz.dmzTop.toFixed(2)}) กำลังรอสร้าง LQ เหนือโซน`;
    } else if (!activeDmz.sweptLq) {
      statusText = `พบ ${activeDmz.pattern} ต่ำกว่า LQ (${activeDmz.lqLevel.toFixed(2)}) รอกราฟกวาด LQ ลงมาแตะโซน`;
    } else {
      statusText = `กวาด LQ แล้ว! รอปฏิกิริยาแรงซื้อที่ ${activeDmz.pattern} (${activeDmz.dmzBottom.toFixed(2)}-${activeDmz.dmzTop.toFixed(2)})`;
    }
  }

  const recentCandles = m15Candles.slice(-180).map(c => [c.time, c.open, c.high, c.low, c.close]);

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    symbol: SYMBOL,
    lastPrice: m15Candles[m15Candles.length - 1].close,
    statusText,
    balance,
    openTrade,
    activeSetup: activeDmz,
    candidateDmz: activeDmz ? { top: activeDmz.dmzTop, bottom: activeDmz.dmzBottom } : null,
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
  const [m15, m5] = await Promise.all([
    fetchKlines('15m', 600),
    fetchKlines('5m', 1000)
  ]);
  const data = simulateLive(m15, m5);
  fs.writeFileSync('data.json', JSON.stringify(data, null, 2));
  console.log(`Updated live data.json (Strict DMZ #1-#3 < LQ) | Price: $${data.lastPrice} | Status: ${data.statusText}`);
})();
