const fs = require('fs');

const SYMBOL = 'PAXGUSDT';
const INTERVAL = '15m';
const LIMIT = 1000;
const SPREAD = 0.40;
const SL_SWING_BUFFER = 0.20;    // เผื่อระยะใต้สวิงล่าสุด ($0.20 = 20 จุด)
const MIN_RISK_POINTS = 0.50;    // ระยะความเสี่ยงขั้นต่ำ ($0.50 = 50 จุด)
const MAX_RISK_POINTS = 10.00;   // ลิมิต SL สูงสุดไม่เกิน $10.00 (1,000 จุด ที่ Lot 0.01 = ขาดทุนไม่เกิน $10.00/ไม้)
const RR_RATIO = 2.0;            // TP อัตราส่วน Risk:Reward 1 : 2
const LOT_SIZE = 0.01;           // ออกลอตคงที่ 0.01
const INITIAL_BALANCE = 1000;
const SWING_LOOKBACK = 3;
const MAX_SETUP_BARS = 80;

// ต้นทาง D1 -> H4 -> H1 (ฝั่ง BUY)
const D1_MIN_BODY_RATIO = 0.80;
const D1_SIGNAL_VALID_HOURS = 48;
const H4_MIN_BODY_RATIO = 0.80;
const H4_SIGNAL_VALID_HOURS = 24;
const H1_MIN_BODY_RATIO = 0.80;
const H1_SIGNAL_VALID_HOURS = 12;

// ข้อ 1 & ข้อ 2: โซน LQ / FVG / DMZ + โดจิซ้ำๆ และแรงซื้อ
const DOJI_MAX_BODY_RATIO = 0.25;
const MIN_DOJI_REPEATS = 2;
const MIN_ZONE_SCORE = 55;

// ข้อ 3: RSI(14) หักหัวขึ้นเฉียง ~45 องศา หรือ เกิด W แบบเฉียง (หรือโซนล่าง <= 30)
const RSI_PERIOD = 14;
const RSI_LOWER = 30;

// ข้อ 4: Volume Profile
const VP_LOOKBACK_BARS = 240;
const VP_BINS = 40;
const VP_MIN_STRENGTH = 0.45;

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
    if (t <= currentTimeSec) return (currentTimeSec - t) <= maxAge;
  }
  return false;
}

function computeH1TriggerTimes(h1Candles, d1Times, h4Times) {
  const triggers = [];
  for (let i = 1; i < h1Candles.length; i++) {
    const prev = h1Candles[i - 1];
    const curr = h1Candles[i];
    const h1CloseTime = curr.time + 3600;

    const currGreen = curr.close > curr.open;
    if (!currGreen) continue;

    const prevRed = prev.close < prev.open;
    const fullBullishEngulf = prevRed && (curr.open <= prev.close) && (curr.close >= prev.open);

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

function passRsiBuyPattern(rsiArr, idx) {
  if (idx < 5) return false;
  const r0 = rsiArr[idx];
  const r1 = rsiArr[idx - 1];
  const r2 = rsiArr[idx - 2];
  const r3 = rsiArr[idx - 3];
  const r4 = rsiArr[idx - 4];
  const r5 = rsiArr[idx - 5];
  if ([r0, r1, r2, r3, r4, r5].some(v => v === null)) return false;

  if (r0 <= RSI_LOWER) return true;

  const delta1 = r0 - r1;
  const delta2 = r1 - r2;
  const angled45TurnUp = (delta1 >= 1.5 && delta1 <= 14.0) && (delta2 <= 1.0);
  if (angled45TurnUp && r0 <= 60) return true;

  const troughLeft = Math.min(r5, r4);
  const peakMid = Math.max(r3, r2);
  const troughRight = Math.min(r2, r1);
  return (troughRight > troughLeft) && (peakMid > troughLeft) && (r0 > troughRight) && (r0 <= 65);
}

function getVolumeProfileStrength(candles, endIdx, targetPrice) {
  const startIdx = Math.max(0, endIdx - VP_LOOKBACK_BARS);
  let minP = Infinity;
  let maxP = -Infinity;
  for (let i = startIdx; i <= endIdx; i++) {
    if (candles[i].low < minP) minP = candles[i].low;
    if (candles[i].high > maxP) maxP = candles[i].high;
  }
  const span = maxP - minP;
  if (span <= 0) return 0.5;

  const bins = new Array(VP_BINS).fill(0);
  const binSize = span / VP_BINS;

  for (let i = startIdx; i <= endIdx; i++) {
    const c = candles[i];
    const barRange = Math.max(c.high - c.low, 0.01);
    const bStart = Math.max(0, Math.min(VP_BINS - 1, Math.floor((c.low - minP) / binSize)));
    const bEnd = Math.max(0, Math.min(VP_BINS - 1, Math.floor((c.high - minP) / binSize)));
    const count = Math.max(1, bEnd - bStart + 1);
    for (let b = bStart; b <= bEnd; b++) bins[b] += barRange / count;
  }

  let maxBin = 0;
  for (const v of bins) if (v > maxBin) maxBin = v;
  if (maxBin <= 0) return 0.5;

  const targetBin = Math.max(0, Math.min(VP_BINS - 1, Math.floor((targetPrice - minP) / binSize)));
  return bins[targetBin] / maxBin;
}

function isDojiCandle(c) {
  const range = c.high - c.low;
  if (range <= 0) return false;
  return (Math.abs(c.close - c.open) / range) <= DOJI_MAX_BODY_RATIO;
}

function hasBuyerAbsorption(c, demandLow) {
  if (c.close <= demandLow) return false;
  const range = c.high - c.low;
  if (range <= 0) return false;
  const lowerWick = Math.min(c.open, c.close) - c.low;
  return (lowerWick / range) >= 0.35 || c.close > c.open;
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

function scoreCandidateZones(candles, idx, setup) {
  const candidates = [
    { name: 'LQ', price: setup.lqLevel, swept: setup.sweptLq, baseScore: 30 },
    { name: 'FVG', price: setup.fvgTop, swept: setup.sweptLq, baseScore: 35 },
    { name: 'DMZ', price: setup.demandLow, swept: setup.sweptLq, baseScore: 35 }
  ];

  return candidates.map(z => {
    const vpStrength = getVolumeProfileStrength(candles, idx, z.price);
    const vpScore = Math.round(vpStrength * 40);
    const dojiScore = Math.min(35, setup.dojiRepeats * 15);
    const sweepBonus = z.swept ? 15 : 0;
    const totalScore = Math.min(100, z.baseScore + vpScore + dojiScore + sweepBonus);
    return { ...z, vpStrength, totalScore };
  }).sort((a, b) => b.totalScore - a.totalScore);
}

function simulate(candles) {
  const rsiArr = calculateRSIArray(candles, RSI_PERIOD);
  const d1Candles = aggregateCandles(candles, 24 * 3600);
  const h4Candles = aggregateCandles(candles, 4 * 3600);
  const h1Candles = aggregateCandles(candles, 3600);

  const d1Times = computeBullishBodyCloseTimes(d1Candles, 24 * 3600, D1_MIN_BODY_RATIO);
  const h4Times = computeBullishBodyCloseTimes(h4Candles, 4 * 3600, H4_MIN_BODY_RATIO);
  const h1Triggers = computeH1TriggerTimes(h1Candles, d1Times, h4Times);

  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: candles[0].time, value: balance }];
  let lastSwingHigh = null;
  let lastSwingLow = null;
  let latestSwingLowPrice = null;
  let openTrade = null;
  let pendingSetup = null;

  for (let i = Math.max(SWING_LOOKBACK * 2, RSI_PERIOD + 6, VP_LOOKBACK_BARS); i < candles.length; i++) {
    const c = candles[i];
    const checkIdx = i - SWING_LOOKBACK;
    if (isSwingHigh(candles, checkIdx, SWING_LOOKBACK)) lastSwingHigh = { idx: checkIdx, price: candles[checkIdx].high };
    if (isSwingLow(candles, checkIdx, SWING_LOOKBACK)) {
      lastSwingLow = { idx: checkIdx, price: candles[checkIdx].low };
      latestSwingLowPrice = candles[checkIdx].low;
    }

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

    if (pendingSetup) {
      const swingRef = latestSwingLowPrice !== null ? latestSwingLowPrice : pendingSetup.demandLow;
      if (i - pendingSetup.bosIdx > MAX_SETUP_BARS || c.low < (swingRef - MAX_RISK_POINTS)) {
        pendingSetup = null;
      } else {
        if (c.low < pendingSetup.lqLevel) pendingSetup.sweptLq = true;
        const touchedZone = (c.low <= pendingSetup.lqLevel) || (c.low <= pendingSetup.fvgTop) || (c.low <= pendingSetup.demandLow + 1.0);

        if (touchedZone) {
          pendingSetup.reachedZones = true;
          if (isDojiCandle(c)) {
            pendingSetup.dojiRepeats += 1;
            pendingSetup.consecutiveDoji += 1;
          } else {
            pendingSetup.consecutiveDoji = 0;
          }

          const rankedZones = scoreCandidateZones(candles, i, pendingSetup);
          const bestZone = rankedZones[0];
          const buyerReady = hasBuyerAbsorption(c, pendingSetup.demandLow) || pendingSetup.consecutiveDoji >= MIN_DOJI_REPEATS;

          if (
            pendingSetup.reachedZones &&
            pendingSetup.dojiRepeats >= MIN_DOJI_REPEATS &&
            buyerReady &&
            bestZone.vpStrength >= VP_MIN_STRENGTH &&
            bestZone.totalScore >= MIN_ZONE_SCORE &&
            passRsiBuyPattern(rsiArr, i)
          ) {
            const entry = c.close + SPREAD;
            const rawSwingLow = latestSwingLowPrice !== null ? latestSwingLowPrice : pendingSetup.demandLow;
            let sl = rawSwingLow - SL_SWING_BUFFER;

            if (sl >= entry - MIN_RISK_POINTS) {
              sl = entry - MIN_RISK_POINTS;
            } else if (entry - sl > MAX_RISK_POINTS) {
              sl = entry - MAX_RISK_POINTS;
            }

            const riskPoints = entry - sl;
            const tp = entry + (riskPoints * RR_RATIO);

            openTrade = {
              side: 'BUY', lot: LOT_SIZE, entry, sl, tp,
              swingLowRef: rawSwingLow, riskPoints: Number(riskPoints.toFixed(2)), rr: RR_RATIO,
              bestZone: bestZone.name, zoneScore: bestZone.totalScore,
              vpStrength: Number(bestZone.vpStrength.toFixed(2)),
              dojiRepeats: pendingSetup.dojiRepeats,
              rsi: Number(rsiArr[i].toFixed(1)), entryTime: c.time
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
          if (candles[k - 2].high < candles[k].low && candles[k].low > demandLow) {
            fvgs.push({ bottom: candles[k - 2].high, top: candles[k].low, idx: k });
          }
        }
        if (fvgs.length > 0) {
          const chosenGap = fvgs[0];
          let lqLevel = null;
          for (let k = chosenGap.idx + 1; k < i; k++) {
            if (candles[k].low > chosenGap.top && (lqLevel === null || candles[k].low < lqLevel)) {
              lqLevel = candles[k].low;
            }
          }
          if (lqLevel !== null && chosenGap.top < lqLevel) {
            pendingSetup = {
              bosIdx: i, demandLow, fvgTop: chosenGap.top, lqLevel,
              sweptLq: false, reachedZones: false, dojiRepeats: 0, consecutiveDoji: 0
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

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    lastPrice: candles[candles.length - 1].close,
    balance,
    openTrade,
    pendingSetup,
    stats: {
      totalTrades, wins, losses,
      winRate,
      netProfit,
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
  console.log(`Updated data.json (BUY ONLY - SL BELOW SWING LOW <= $10, TP RR 1:2) | Trades: ${data.stats.totalTrades} | Balance: $${data.balance}`);
})();
