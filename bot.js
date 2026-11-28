const fs = require('fs');

const SYMBOL = 'PAXGUSDT';
const INTERVAL = '15m';
const LIMIT = 1000;
const SPREAD = 0.40;
const TP_POINTS = 10.00;         // เป้าทำกำไร 1,000 จุด ($10.00)
const SL_POINTS = 5.00;          // ตัดขาดทุน 500 จุด ($5.00) [ไม่มีกันทุน BE]
const LOT_SIZE = 0.01;           // ออกลอตคงที่ 0.01
const INITIAL_BALANCE = 1000;
const SWING_LOOKBACK = 3;
const MAX_SETUP_BARS = 80;

// Day (D1) -> H4 -> H1 Upstream Gate Config
const D1_MIN_BODY_RATIO = 0.80;  // Day จบแดงเนื้อเต็ม >= 80% ของความยาวแท่ง
const D1_SIGNAL_VALID_HOURS = 48;// อายุสัญญาณ Day จบแดง 80% (ชั่วโมง)

const H4_MIN_BODY_RATIO = 0.80;  // H4 จบแดงเนื้อเต็ม >= 80% ของความยาวแท่ง
const H4_SIGNAL_VALID_HOURS = 24;// อายุสัญญาณ H4 จบแดง 80% (ชั่วโมง)

const H1_SIGNAL_VALID_HOURS = 12;// อายุสัญญาณ H1 จบแดงกินเขียว หลังครบเงื่อนไข Day + H4 (ชั่วโมง)

// RSI Filter Config
const RSI_PERIOD = 14;
const RSI_UPPER = 70;            // โซนบน (>= 70)
const RSI_MID_MIN = 50;          // ขอบล่างโซนกลาง (50 - 70 ต้องหักหัวลง rsi < prevRsi)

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

function aggregateCandles(m15Candles, periodSec) {
  const map = new Map();
  for (const c of m15Candles) {
    const bucketTime = Math.floor(c.time / periodSec) * periodSec;
    if (!map.has(bucketTime)) {
      map.set(bucketTime, { time: bucketTime, open: c.open, high: c.high, low: c.low, close: c.close });
    } else {
      const bar = map.get(bucketTime);
      if (c.high > bar.high) bar.high = c.high;
      if (c.low < bar.low) bar.low = c.low;
      bar.close = c.close;
    }
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

function computeBearishBodyCloseTimes(candles, periodSec, minBodyRatio) {
  const times = [];
  for (let i = 0; i < candles.length; i++) {
    const b = candles[i];
    const range = b.high - b.low;
    if (range <= 0) continue;
    const isRed = b.close < b.open;
    const bodyRatio = (b.open - b.close) / range;
    if (isRed && bodyRatio >= minBodyRatio) {
      times.push(b.time + periodSec);
    }
  }
  return times;
}

function hasRecentSignal(times, currentTimeSec, validHours) {
  const maxAge = validHours * 3600;
  for (let i = times.length - 1; i >= 0; i--) {
    const t = times[i];
    if (t <= currentTimeSec) return (currentTimeSec - t) <= maxAge;
  }
  return false;
}

function computeH1EngulfTriggerTimes(h1Candles, d1Times, h4Times) {
  const triggers = [];
  for (let i = 1; i < h1Candles.length; i++) {
    const prev = h1Candles[i - 1];
    const curr = h1Candles[i];
    const h1CloseTime = curr.time + 3600;

    const prevGreen = prev.close > prev.open;
    const currRed = curr.close < curr.open;
    const engulfBody = (curr.open >= prev.close) && (curr.close <= prev.open);

    if (
      prevGreen &&
      currRed &&
      engulfBody &&
      hasRecentSignal(d1Times, h1CloseTime, D1_SIGNAL_VALID_HOURS) &&
      hasRecentSignal(h4Times, h1CloseTime, H4_SIGNAL_VALID_HOURS)
    ) {
      triggers.push(h1CloseTime);
    }
  }
  return triggers;
}

function calculateRSIArray(candles, period = 14) {
  const rsi = new Array(candles.length).fill(null);
  if (candles.length <= period) return rsi;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  rsi[period] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));

  for (let i = period + 1; i < candles.length; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = ((avgGain * (period - 1)) + gain) / period;
    avgLoss = ((avgLoss * (period - 1)) + loss) / period;
    rsi[i] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
  }
  return rsi;
}

function passRsiCondition(rsiArr, idx) {
  const curr = rsiArr[idx];
  const prev = rsiArr[idx - 1];
  if (curr === null || prev === null) return false;

  const inUpperZone = curr >= RSI_UPPER;
  const inMidTurningDown = (curr >= RSI_MID_MIN && curr < RSI_UPPER && curr < prev);
  return inUpperZone || inMidTurningDown;
}

function isSwingHigh(candles, idx, lb) {
  const h = candles[idx].high;
  for (let i = idx - lb; i <= idx + lb; i++) {
    if (i !== idx && candles[i].high >= h) return false;
  }
  return true;
}

function isSwingLow(candles, idx, lb) {
  const l = candles[idx].low;
  for (let i = idx - lb; i <= idx + lb; i++) {
    if (i !== idx && candles[i].low <= l) return false;
  }
  return true;
}

function isRejectionCandle(c, spzHigh) {
  if (c.close >= spzHigh) return false;
  const range = c.high - c.low;
  if (range <= 0) return false;
  const bodyTop = Math.max(c.open, c.close);
  const upperWick = c.high - bodyTop;
  return (upperWick / range) >= 0.40 || c.close < c.open;
}

function simulate(candles) {
  const rsiArr = calculateRSIArray(candles, RSI_PERIOD);
  const d1Candles = aggregateCandles(candles, 24 * 3600);
  const h4Candles = aggregateCandles(candles, 4 * 3600);
  const h1Candles = aggregateCandles(candles, 3600);

  const d1Times = computeBearishBodyCloseTimes(d1Candles, 24 * 3600, D1_MIN_BODY_RATIO);
  const h4Times = computeBearishBodyCloseTimes(h4Candles, 4 * 3600, H4_MIN_BODY_RATIO);
  const h1Triggers = computeH1EngulfTriggerTimes(h1Candles, d1Times, h4Times);

  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: candles[0].time, value: balance }];
  let lastSwingHigh = null;
  let lastSwingLow = null;
  let openTrade = null;
  let pendingSetup = null;

  for (let i = Math.max(SWING_LOOKBACK * 2, RSI_PERIOD + 1); i < candles.length; i++) {
    const c = candles[i];
    const checkIdx = i - SWING_LOOKBACK;
    if (isSwingHigh(candles, checkIdx, SWING_LOOKBACK)) lastSwingHigh = { idx: checkIdx, price: candles[checkIdx].high };
    if (isSwingLow(candles, checkIdx, SWING_LOOKBACK)) lastSwingLow = { idx: checkIdx, price: candles[checkIdx].low };

    if (openTrade) {
      let exitPrice = null, exitReason = null;
      if (c.high >= openTrade.sl) { exitPrice = openTrade.sl; exitReason = 'SL'; }
      else if (c.low <= openTrade.tp) { exitPrice = openTrade.tp; exitReason = 'TP'; }

      if (exitReason) {
        const isWin = exitReason === 'TP';
        const priceDiff = openTrade.entry - exitPrice;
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

    if (pendingSetup) {
      if (i - pendingSetup.bosIdx > MAX_SETUP_BARS || c.high >= pendingSetup.spzHigh) {
        pendingSetup = null;
      } else {
        if (!pendingSetup.sweptIdm && c.high > pendingSetup.lqLevel) pendingSetup.sweptIdm = true;
        if (pendingSetup.sweptIdm && c.high >= pendingSetup.fvgBottom && isRejectionCandle(c, pendingSetup.spzHigh) && passRsiCondition(rsiArr, i)) {
          const entry = c.close - SPREAD;
          const sl = entry + SL_POINTS;
          const tp = entry - TP_POINTS;
          openTrade = { side: 'SELL', lot: LOT_SIZE, entry, sl, tp, rsi: Number(rsiArr[i].toFixed(1)), entryTime: c.time };
          pendingSetup = null;
          continue;
        }
      }
    }

    if (!pendingSetup && lastSwingLow && lastSwingHigh && lastSwingHigh.idx < i) {
      if (c.close < lastSwingLow.price && i > lastSwingLow.idx && hasRecentSignal(h1Triggers, c.time, H1_SIGNAL_VALID_HOURS)) {
        const spzHigh = lastSwingHigh.price;
        const fvgs = [];
        for (let k = Math.max(lastSwingHigh.idx + 2, 2); k <= i; k++) {
          if (candles[k - 2].low > candles[k].high && candles[k].high < spzHigh) {
            fvgs.push({ bottom: candles[k].high, top: candles[k - 2].low, idx: k });
          }
        }
        if (fvgs.length > 0) {
          const chosenGap = fvgs[0];
          let lqLevel = null;
          for (let k = chosenGap.idx + 1; k < i; k++) {
            if (candles[k].high < chosenGap.bottom && (lqLevel === null || candles[k].high > lqLevel)) {
              lqLevel = candles[k].high;
            }
          }
          if (lqLevel !== null && chosenGap.bottom > lqLevel) {
            pendingSetup = { bosIdx: i, spzHigh, fvgBottom: chosenGap.bottom, lqLevel, sweptIdm: false };
          }
        }
        lastSwingLow = null;
      }
    }
  }

  const wins = trades.filter(t => t.result === 'WIN').length;
  const losses = trades.filter(t => t.result === 'LOSS').length;
  const totalTrades = trades.length;
  const grossProfit = trades.filter(t => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter(t => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    lastPrice: candles[candles.length - 1].close,
    balance,
    openTrade,
    pendingSetup,
    stats: {
      totalTrades, wins, losses,
      winRate: totalTrades > 0 ? (wins / totalTrades) * 100 : 0,
      netProfit: balance - INITIAL_BALANCE,
      profitFactor: grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? 99 : 0),
      maxDrawdownPct
    },
    equityCurve,
    trades: trades.reverse()
  };
}

(async () => {
  const candles = await fetchCandles();
  const data = simulate(candles);
  fs.writeFileSync('data.json', JSON.stringify(data, null, 2));
  console.log(`Updated data.json | Trades: ${data.stats.totalTrades} | Balance: $${data.balance}`);
})();
