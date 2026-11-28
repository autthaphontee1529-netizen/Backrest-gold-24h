const fs = require('fs');

// ================= CONFIG (BUY ONLY) =================
const SYMBOL = 'PAXGUSDT';
const INTERVAL = '15m';
const YEARS = 3;                 // แบ็กเทสย้อนหลัง 3 ปี
const SPREAD = 0.40;             // ค่า Spread จำลอง ($0.40 = 40 จุด)
const TP_POINTS = 10.00;         // เป้าทำกำไร 1,000 จุด ($10.00) เหนือจุดเข้า BUY
const SL_POINTS = 5.00;          // ตัดขาดทุน 500 จุด ($5.00) ใต้จุดเข้า BUY [ไม่มีกันทุน BE]
const LOT_SIZE = 0.01;           // ออกลอตคงที่ 0.01 ($1.00 ขยับ = $1.00 กำไร/ขาดทุน)
const INITIAL_BALANCE = 1000;    // พอร์ตเริ่มต้น ($)
const SWING_LOOKBACK = 3;        // ระยะหา Swing High / Low
const MAX_SETUP_BARS = 80;       // อายุของ Setup หลังเกิด Bullish BOS (แท่ง M15)

// Day (D1) -> H4 -> H1 Upstream Gate Config (ฝั่ง BUY)
const D1_MIN_BODY_RATIO = 0.80;  // Day จบเขียวเนื้อเต็ม >= 80% ของความยาวแท่ง
const D1_SIGNAL_VALID_HOURS = 48;// อายุสัญญาณ Day จบเขียว 80% (ชั่วโมง)

const H4_MIN_BODY_RATIO = 0.80;  // H4 จบเขียวเนื้อเต็ม >= 80% ของความยาวแท่ง
const H4_SIGNAL_VALID_HOURS = 24;// อายุสัญญาณ H4 จบเขียว 80% (ชั่วโมง)

const H1_MIN_BODY_RATIO = 0.80;  // กรณี H1 เขียวจบเต็มเนื้อ: เนื้อเทียนเขียว >= 80% ของความยาวแท่ง
const H1_SIGNAL_VALID_HOURS = 12;// อายุสัญญาณ H1 หลังครบเงื่อนไข Day + H4 (ชั่วโมง)

// RSI Filter Config (ฝั่ง BUY: โซนล่าง หรือ โซนกลางหักหัวขึ้น)
const RSI_PERIOD = 14;
const RSI_LOWER = 30;            // โซนล่าง (<= 30)
const RSI_MID_MAX = 50;          // ขอบบนโซนกลาง (30 - 50 ต้องหักหัวขึ้น rsi > prevRsi)
// =====================================================

const ENDPOINTS = [
  'https://api.binance.com/api/v3/klines',
  'https://data-api.binance.vision/api/v3/klines',
  'https://api1.binance.com/api/v3/klines',
  'https://api2.binance.com/api/v3/klines'
];

async function fetchKlinesChunk(startTime, endTime) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const base = ENDPOINTS[attempt % ENDPOINTS.length];
    const url = `${base}?symbol=${SYMBOL}&interval=${INTERVAL}&startTime=${startTime}&endTime=${endTime}&limit=1000`;
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'application/json'
        }
      });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} (${base}): ${bodyText.slice(0, 120)}`);
      }
      const data = await res.json();
      if (!Array.isArray(data)) {
        throw new Error(`Invalid JSON from ${base}`);
      }
      return data.map(r => ({
        time: Math.floor(r[0] / 1000),
        open: parseFloat(r[1]),
        high: parseFloat(r[2]),
        low: parseFloat(r[3]),
        close: parseFloat(r[4])
      }));
    } catch (err) {
      lastErr = err;
      await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function fetchHistoricalCandles(years) {
  const nowMs = Date.now();
  const startMs = nowMs - years * 365 * 24 * 60 * 60 * 1000;
  let currentStart = startMs;
  const allCandles = [];
  let reqCount = 0;

  console.log(`กำลังดึงข้อมูล ${SYMBOL} (${INTERVAL}) ย้อนหลัง ${years} ปี...`);
  while (currentStart < nowMs) {
    const chunk = await fetchKlinesChunk(currentStart, nowMs);
    reqCount++;
    if (!chunk.length) break;
    allCandles.push(...chunk);
    const lastTimeMs = chunk[chunk.length - 1].time * 1000;
    if (lastTimeMs <= currentStart) break;
    currentStart = lastTimeMs + 15 * 60 * 1000;
    if (reqCount % 15 === 0) {
      console.log(`ดึงไปแล้ว ${allCandles.length} แท่ง...`);
      await new Promise(r => setTimeout(r, 120));
    }
  }

  const map = new Map();
  for (const c of allCandles) map.set(c.time, c);
  const sorted = Array.from(map.values()).sort((a, b) => a.time - b.time);
  console.log(`ดึงข้อมูลสำเร็จทั้งหมด ${sorted.length} แท่ง`);
  return sorted;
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

// หาเวลาปิดแท่งที่จบเขียวเนื้อเต็ม >= minBodyRatio
function computeBullishBodyCloseTimes(candles, periodSec, minBodyRatio) {
  const times = [];
  for (let i = 0; i < candles.length; i++) {
    const b = candles[i];
    const range = b.high - b.low;
    if (range <= 0) continue;
    const isGreen = b.close > b.open;
    const bodyRatio = (b.close - b.open) / range;
    if (isGreen && bodyRatio >= minBodyRatio) {
      times.push(b.time + periodSec);
    }
  }
  return times;
}

function hasRecentSignal(times, currentTimeSec, validHours) {
  const maxAge = validHours * 3600;
  for (let i = times.length - 1; i >= 0; i--) {
    const t = times[i];
    if (t <= currentTimeSec) {
      return (currentTimeSec - t) <= maxAge;
    }
  }
  return false;
}

// หาเวลาปิดแท่ง H1 ที่: (เขียวกินแดงเต็มเนื้อ) OR (เขียวจบเต็มเนื้อ) หลังมี Day จบเขียว 80% และ H4 จบเขียว 80%
function computeH1TriggerTimes(h1Candles, d1Times, h4Times) {
  const triggers = [];
  for (let i = 1; i < h1Candles.length; i++) {
    const prev = h1Candles[i - 1];
    const curr = h1Candles[i];
    const h1CloseTime = curr.time + 3600;

    const currGreen = curr.close > curr.open;
    if (!currGreen) continue;

    // 1. เขียวกินแดงเต็มเนื้อ (Full Bullish Body Engulfing)
    const prevRed = prev.close < prev.open;
    const fullBullishEngulf = prevRed && (curr.open <= prev.close) && (curr.close >= prev.open);

    // 2. เขียวจบเต็มเนื้อ (Bullish Full Body Candle)
    const range = curr.high - curr.low;
    const bodyRatio = range > 0 ? (curr.close - curr.open) / range : 0;
    const greenFullBody = bodyRatio >= H1_MIN_BODY_RATIO;

    if (
      (fullBullishEngulf || greenFullBody) &&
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

function passRsiBuyCondition(rsiArr, idx) {
  const curr = rsiArr[idx];
  const prev = rsiArr[idx - 1];
  if (curr === null || prev === null) return false;

  const inLowerZone = curr <= RSI_LOWER;
  const inMidTurningUp = (curr > RSI_LOWER && curr <= RSI_MID_MAX && curr > prev);
  return inLowerZone || inMidTurningUp;
}

function isSwingHigh(candles, idx, lb) {
  const h = candles[idx].high;
  for (let i = idx - lb; i <= idx + lb; i++) {
    if (i === idx) continue;
    if (candles[i].high >= h) return false;
  }
  return true;
}

function isSwingLow(candles, idx, lb) {
  const l = candles[idx].low;
  for (let i = idx - lb; i <= idx + lb; i++) {
    if (i === idx) continue;
    if (candles[i].low <= l) return false;
  }
  return true;
}

function isBullishRejectionCandle(c, demandLow) {
  if (c.close <= demandLow) return false;
  const range = c.high - c.low;
  if (range <= 0) return false;
  const bodyBottom = Math.min(c.open, c.close);
  const lowerWick = bodyBottom - c.low;
  const hasLongLowerWick = (lowerWick / range) >= 0.40;
  const isBullishClose = c.close > c.open;
  return hasLongLowerWick || isBullishClose;
}

function runBacktest(candles) {
  const rsiArr = calculateRSIArray(candles, RSI_PERIOD);
  const d1Candles = aggregateCandles(candles, 24 * 3600);
  const h4Candles = aggregateCandles(candles, 4 * 3600);
  const h1Candles = aggregateCandles(candles, 3600);

  const d1Times = computeBullishBodyCloseTimes(d1Candles, 24 * 3600, D1_MIN_BODY_RATIO);
  const h4Times = computeBullishBodyCloseTimes(h4Candles, 4 * 3600, H4_MIN_BODY_RATIO);
  const h1Triggers = computeH1TriggerTimes(h1Candles, d1Times, h4Times);

  console.log(`สัญญาณ Day จบเขียว >=80%: ${d1Times.length} | H4 จบเขียว >=80%: ${h4Times.length} | H1 (เขียวกินแดงเต็มเนื้อ หรือ เขียวจบเต็มเนื้อ): ${h1Triggers.length}`);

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
    if (isSwingHigh(candles, checkIdx, SWING_LOOKBACK)) {
      lastSwingHigh = { idx: checkIdx, price: candles[checkIdx].high, time: candles[checkIdx].time };
    }
    if (isSwingLow(candles, checkIdx, SWING_LOOKBACK)) {
      lastSwingLow = { idx: checkIdx, price: candles[checkIdx].low, time: candles[checkIdx].time };
    }

    if (openTrade) {
      let exitPrice = null;
      let exitReason = null;

      if (c.low <= openTrade.sl) {
        exitPrice = openTrade.sl;
        exitReason = 'SL';
      } else if (c.high >= openTrade.tp) {
        exitPrice = openTrade.tp;
        exitReason = 'TP';
      }

      if (exitReason) {
        const isWin = exitReason === 'TP';
        const priceDiff = exitPrice - openTrade.entry;
        const pnl = priceDiff * (LOT_SIZE * 100);
        balance += pnl;
        if (balance > peakBalance) peakBalance = balance;
        const ddPct = peakBalance > 0 ? ((peakBalance - balance) / peakBalance) * 100 : 0;
        if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

        trades.push({
          ...openTrade,
          exit: exitPrice,
          exitTime: c.time,
          exitReason,
          result: isWin ? 'WIN' : 'LOSS',
          pnl,
          priceDiff,
          balanceAfter: balance
        });
        equityCurve.push({ time: c.time, value: balance });
        openTrade = null;
      }
      continue;
    }

    if (pendingSetup) {
      if (i - pendingSetup.bosIdx > MAX_SETUP_BARS || c.low <= pendingSetup.demandLow) {
        pendingSetup = null;
      } else {
        if (!pendingSetup.sweptLq && c.low < pendingSetup.lqLevel) {
          pendingSetup.sweptLq = true;
        }

        if (pendingSetup.sweptLq && c.low <= pendingSetup.fvgTop) {
          if (isBullishRejectionCandle(c, pendingSetup.demandLow) && passRsiBuyCondition(rsiArr, i)) {
            const entry = c.close + SPREAD;
            const sl = entry - SL_POINTS;
            const tp = entry + TP_POINTS;

            openTrade = {
              side: 'BUY',
              lot: LOT_SIZE,
              entry,
              sl,
              tp,
              rsi: Number(rsiArr[i].toFixed(1)),
              entryTime: c.time,
              lqLevel: pendingSetup.lqLevel,
              fvgTop: pendingSetup.fvgTop,
              demandLow: pendingSetup.demandLow
            };
            pendingSetup = null;
            continue;
          }
        }
      }
    }

    if (!pendingSetup && lastSwingLow && lastSwingHigh && lastSwingLow.idx < i) {
      if (c.close > lastSwingHigh.price && i > lastSwingHigh.idx && hasRecentSignal(h1Triggers, c.time, H1_SIGNAL_VALID_HOURS)) {
        const demandLow = lastSwingLow.price;

        const fvgs = [];
        for (let k = Math.max(lastSwingLow.idx + 2, 2); k <= i; k++) {
          if (candles[k - 2].high < candles[k].low) {
            const fvgBottom = candles[k - 2].high;
            const fvgTop = candles[k].low;
            if (fvgTop > demandLow) {
              fvgs.push({ bottom: fvgBottom, top: fvgTop, idx: k });
            }
          }
        }

        if (fvgs.length > 0) {
          const chosenGap = fvgs[0];

          let lqLevel = null;
          for (let k = chosenGap.idx + 1; k < i; k++) {
            if (candles[k].low > chosenGap.top) {
              if (lqLevel === null || candles[k].low < lqLevel) {
                lqLevel = candles[k].low;
              }
            }
          }

          if (lqLevel !== null && chosenGap.top < lqLevel) {
            pendingSetup = {
              bosIdx: i,
              demandLow,
              fvgBottom: chosenGap.bottom,
              fvgTop: chosenGap.top,
              lqLevel,
              sweptLq: false
            };
          }
        }
        lastSwingHigh = null;
      }
    }
  }

  const wins = trades.filter(t => t.result === 'WIN').length;
  const losses = trades.filter(t => t.result === 'LOSS').length;
  const totalTrades = trades.length;
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const netProfit = balance - INITIAL_BALANCE;
  const grossProfit = trades.filter(t => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter(t => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? 99 : 0);

  const monthlyMap = {};
  for (const t of trades) {
    const dt = new Date((t.exitTime + 7 * 3600) * 1000);
    const key = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
    if (!monthlyMap[key]) monthlyMap[key] = { month: key, trades: 0, wins: 0, losses: 0, pnl: 0 };
    monthlyMap[key].trades++;
    if (t.result === 'WIN') monthlyMap[key].wins++;
    else monthlyMap[key].losses++;
    monthlyMap[key].pnl += t.pnl;
  }
  const monthly = Object.values(monthlyMap).sort((a, b) => b.month.localeCompare(a.month));

  const compactCandles = candles.map(c => [c.time, c.open, c.high, c.low, c.close]);

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    config: {
      symbol: SYMBOL, interval: INTERVAL, years: YEARS, side: 'BUY',
      spread: SPREAD, tpPoints: TP_POINTS, slPoints: SL_POINTS, lot: LOT_SIZE,
      rsiPeriod: RSI_PERIOD, rsiLower: RSI_LOWER, rsiMidMax: RSI_MID_MAX,
      d1MinBodyRatio: D1_MIN_BODY_RATIO, d1ValidHours: D1_SIGNAL_VALID_HOURS,
      h4MinBodyRatio: H4_MIN_BODY_RATIO, h4ValidHours: H4_SIGNAL_VALID_HOURS,
      h1MinBodyRatio: H1_MIN_BODY_RATIO, h1ValidHours: H1_SIGNAL_VALID_HOURS, breakeven: false
    },
    candleCount: candles.length,
    startTime: candles[0].time,
    endTime: candles[candles.length - 1].time,
    balance,
    stats: { totalTrades, wins, losses, winRate, netProfit, profitFactor, maxDrawdownPct },
    monthly,
    equityCurve,
    candles: compactCandles,
    trades: trades.reverse()
  };
}

(async () => {
  try {
    const candles = await fetchHistoricalCandles(YEARS);
    const result = runBacktest(candles);
    fs.writeFileSync('backtest_3y.json', JSON.stringify(result));
    console.log('=== BACKTEST 3 YEARS (BUY ONLY) COMPLETE ===');
    console.log(`Total Trades: ${result.stats.totalTrades} | Win Rate: ${result.stats.winRate.toFixed(1)}% | Net Profit: $${result.stats.netProfit.toFixed(2)}`);
  } catch (err) {
    console.error('Backtest Error:', err);
    process.exit(1);
  }
})();
