const fs = require('fs');

// ================= CONFIG (BUY ONLY - TRAINED V1: DEEP FIB 0.786 + HL + GREEN CONFIRM + RSI SLOPE UP) =================
const SYMBOL = 'PAXGUSDT';
const INTERVAL = '15m';
const YEARS = 3;                 // แบ็กเทสย้อนหลัง 3 ปี
const SPREAD = 0.40;             // ค่า Spread จำลอง ($0.40 = 40 จุด)
const SL_SWING_BUFFER = 0.20;    // เผื่อระยะใต้สวิงล่าสุด ($0.20 = 20 จุด)
const MIN_RISK_POINTS = 0.50;    // ระยะความเสี่ยงขั้นต่ำ ($0.50 = 50 จุด)
const MAX_RISK_POINTS = 10.00;   // ลิมิต SL สูงสุดไม่เกิน $10.00 (1,000 จุด ที่ Lot 0.01 = ขาดทุนไม่เกิน $10.00/ไม้)
const RR_RATIO = 2.0;            // TP อัตราส่วน Risk:Reward 1 : 2
const LOT_SIZE = 0.01;           // ออกลอตคงที่ 0.01 ($1.00 ขยับ = $1.00 กำไร/ขาดทุน)
const INITIAL_BALANCE = 1000;    // พอร์ตเริ่มต้น ($)
const SWING_LOOKBACK = 3;        // ระยะหา Swing High / Low
const MAX_SETUP_BARS = 80;       // อายุของ Setup หลังเกิด Bullish BOS (แท่ง M15)

// ต้นทาง D1 -> H4 -> H1 (ฝั่ง BUY)
const D1_MIN_BODY_RATIO = 0.80;  // Day จบเขียวเนื้อเต็ม >= 80%
const D1_SIGNAL_VALID_HOURS = 48;
const H4_MIN_BODY_RATIO = 0.80;  // H4 จบเขียวเนื้อเต็ม >= 80%
const H4_SIGNAL_VALID_HOURS = 24;
const H1_MIN_BODY_RATIO = 0.80;  // H1 เขียวจบเต็มเนื้อ >= 80% หรือ เขียวกินแดงเต็มเนื้อ
const H1_SIGNAL_VALID_HOURS = 12;

// โซนเข้าลึก Deep Discount (Fib 0.786 - 1.0) + โดจิซ้ำ + ยกโลว์ + แท่งเขียวคอนเฟิร์ม
const FIB_DEEP_LEVEL = 0.786;    // ต้องย่อลึกเกิน Fib 0.786 ลงมาหาฐาน DMZ
const DOJI_MAX_BODY_RATIO = 0.25;// โดจิ: เนื้อเทียน <= 25% ของความยาวแท่ง
const MIN_DOJI_REPEATS = 2;      // ต้องเกิดโดจิซ้ำอย่างต่ำ 2 แท่งในโซน
const MIN_ZONE_SCORE = 55;       // คะแนนขั้นต่ำของจุด (LQ / FVG / DMZ)

// RSI(14): เอาเฉพาะเส้นเฉียงขึ้นเท่านั้น (ตัดทรง W ออกทั้งหมด)
const RSI_PERIOD = 14;
const RSI_MAX_ENTRY = 55;        // ไม่เข้าตอน RSI สูงเกินไป
const RSI_MIN_SLOPE = 1.2;       // ต้องหักหัวเฉียงขึ้นชัดเจน (r0 - r1 >= 1.2)

// Volume Profile
const VP_LOOKBACK_BARS = 240;    // หน้าต่างแท่ง M15 (~2.5 วัน)
const VP_BINS = 40;
const VP_MIN_STRENGTH = 0.45;    // ความหนาแน่นวอลุ่มขั้นต่ำ (เทียบ POC = 1.0)
// ======================================================================================================================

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
      if (!Array.isArray(data)) throw new Error(`Invalid JSON from ${base}`);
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

// RSI เฉียงขึ้นเท่านั้น (ตัดทรง W ออกทั้งหมด)
function passRsiSlopeUpOnly(rsiArr, idx) {
  if (idx < 2) return false;
  const r0 = rsiArr[idx];
  const r1 = rsiArr[idx - 1];
  if (r0 === null || r1 === null) return false;

  const slope = r0 - r1;
  // ต้องเฉียงขึ้นชัดเจน (ห้ามเฉียงลงหรือแบนราบ) และไม่สูงเกินเพดาน
  return slope >= RSI_MIN_SLOPE && r0 <= RSI_MAX_ENTRY;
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

// แท่งเขียวคอนเฟิร์มแรงซื้อ (ไม่ใช่โดจิ และปิดเขียวชัดเจนเหนือฐาน)
function isGreenConfirmCandle(c, demandLow) {
  if (c.close <= demandLow) return false;
  if (c.close <= c.open) return false;
  const range = c.high - c.low;
  if (range <= 0) return false;
  const bodyRatio = (c.close - c.open) / range;
  return bodyRatio >= 0.35;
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

function runBacktest(candles) {
  const rsiArr = calculateRSIArray(candles, RSI_PERIOD);
  const d1Candles = aggregateCandles(candles, 24 * 3600);
  const h4Candles = aggregateCandles(candles, 4 * 3600);
  const h1Candles = aggregateCandles(candles, 3600);

  const d1Times = computeBullishBodyCloseTimes(d1Candles, 24 * 3600, D1_MIN_BODY_RATIO);
  const h4Times = computeBullishBodyCloseTimes(h4Candles, 4 * 3600, H4_MIN_BODY_RATIO);
  const h1Triggers = computeH1TriggerTimes(h1Candles, d1Times, h4Times);

  console.log(`สัญญาณ Day จบเขียว >=80%: ${d1Times.length} | H4 จบเขียว >=80%: ${h4Times.length} | H1 ผ่านเงื่อนไข: ${h1Triggers.length}`);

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
    if (isSwingHigh(candles, checkIdx, SWING_LOOKBACK)) {
      lastSwingHigh = { idx: checkIdx, price: candles[checkIdx].high, time: candles[checkIdx].time };
    }
    if (isSwingLow(candles, checkIdx, SWING_LOOKBACK)) {
      lastSwingLow = { idx: checkIdx, price: candles[checkIdx].low, time: candles[checkIdx].time };
      latestSwingLowPrice = candles[checkIdx].low;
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
      // อัปเดตยอดสูงสุดของรอบขาขึ้นถ้ายังไม่ย่อลงมาลึก (เพื่อให้ระดับ Fib 0.786 แม่นตามยอดจริง)
      if (!pendingSetup.reachedDeepDiscount && c.high > pendingSetup.legHigh) {
        pendingSetup.legHigh = c.high;
        pendingSetup.fib786 = pendingSetup.legHigh - FIB_DEEP_LEVEL * (pendingSetup.legHigh - pendingSetup.demandLow);
      }

      const swingRef = latestSwingLowPrice !== null ? latestSwingLowPrice : pendingSetup.demandLow;
      if (i - pendingSetup.bosIdx > MAX_SETUP_BARS || c.low < (swingRef - MAX_RISK_POINTS)) {
        pendingSetup = null;
      } else {
        if (c.low < pendingSetup.lqLevel) pendingSetup.sweptLq = true;

        // 1. ต้องย่อลึกเกิน Fib 0.786 ลงมาหาโซน DMZ / FVG / LQ
        if (c.low <= pendingSetup.fib786) {
          pendingSetup.reachedDeepDiscount = true;
        }

        if (pendingSetup.reachedDeepDiscount) {
          // เก็บจุดต่ำสุดของการย่อในโซน เพื่อเช็กการ "ยกโลว์" (Higher Low)
          if (pendingSetup.pullbackLow === null || c.low < pendingSetup.pullbackLow) {
            pendingSetup.pullbackLow = c.low;
            pendingSetup.pullbackLowIdx = i;
          }

          // นับโดจิซ้ำๆ ในโซน
          if (isDojiCandle(c)) {
            pendingSetup.dojiRepeats += 1;
          }

          // 2. เช็กโครงสร้าง "ยกโลว์" (แท่งปัจจุบันทำ Low สูงกว่าจุดต่ำสุดก่อนหน้าในโซนอย่างน้อย 1 แท่งถัดมา)
          const hasHigherLow = (pendingSetup.pullbackLow !== null) && (i > pendingSetup.pullbackLowIdx) && (c.low > pendingSetup.pullbackLow);

          // 3. แท่งที่เข้าต้องเป็น "แท่งเขียวคอนเฟิร์มแรงซื้อ"
          const greenConfirm = isGreenConfirmCandle(c, pendingSetup.demandLow);

          // 4. ประเมินโซนที่ดีที่สุด (LQ / FVG / DMZ) + Volume Profile
          const rankedZones = scoreCandidateZones(candles, i, pendingSetup);
          const bestZone = rankedZones[0];
          const strongVp = bestZone.vpStrength >= VP_MIN_STRENGTH;
          const goodScore = bestZone.totalScore >= MIN_ZONE_SCORE;

          // 5. RSI เฉียงขึ้นเท่านั้น
          const rsiOk = passRsiSlopeUpOnly(rsiArr, i);

          if (
            pendingSetup.dojiRepeats >= MIN_DOJI_REPEATS &&
            hasHigherLow &&
            greenConfirm &&
            strongVp &&
            goodScore &&
            rsiOk
          ) {
            const entry = c.close + SPREAD;
            const rawSwingLow = Math.min(
              pendingSetup.pullbackLow,
              latestSwingLowPrice !== null ? latestSwingLowPrice : pendingSetup.demandLow
            );
            let sl = rawSwingLow - SL_SWING_BUFFER;

            if (sl >= entry - MIN_RISK_POINTS) {
              sl = entry - MIN_RISK_POINTS;
            } else if (entry - sl > MAX_RISK_POINTS) {
              sl = entry - MAX_RISK_POINTS;
            }

            const riskPoints = entry - sl;
            const tp = entry + (riskPoints * RR_RATIO);

            openTrade = {
              side: 'BUY',
              lot: LOT_SIZE,
              entry,
              sl,
              tp,
              swingLowRef: rawSwingLow,
              riskPoints: Number(riskPoints.toFixed(2)),
              rr: RR_RATIO,
              bestZone: bestZone.name,
              zoneScore: bestZone.totalScore,
              vpStrength: Number(bestZone.vpStrength.toFixed(2)),
              dojiRepeats: pendingSetup.dojiRepeats,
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
        const legHigh = c.high;
        const fib786 = legHigh - FIB_DEEP_LEVEL * (legHigh - demandLow);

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
              legHigh,
              fib786,
              fvgBottom: chosenGap.bottom,
              fvgTop: chosenGap.top,
              lqLevel,
              sweptLq: false,
              reachedDeepDiscount: false,
              pullbackLow: null,
              pullbackLowIdx: -1,
              dojiRepeats: 0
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
      spread: SPREAD, slPlacement: 'BELOW_LATEST_SWING_LOW',
      slSwingBuffer: SL_SWING_BUFFER, maxRiskPoints: MAX_RISK_POINTS,
      rrRatio: RR_RATIO, lot: LOT_SIZE,
      fibDeepLevel: FIB_DEEP_LEVEL, requireHigherLow: true, requireGreenConfirm: true,
      rsiPeriod: RSI_PERIOD, rsiSlopeUpOnly: true, rsiMinSlope: RSI_MIN_SLOPE, rsiMaxEntry: RSI_MAX_ENTRY,
      d1MinBodyRatio: D1_MIN_BODY_RATIO, d1ValidHours: D1_SIGNAL_VALID_HOURS,
      h4MinBodyRatio: H4_MIN_BODY_RATIO, h4ValidHours: H4_SIGNAL_VALID_HOURS,
      h1MinBodyRatio: H1_MIN_BODY_RATIO, h1ValidHours: H1_SIGNAL_VALID_HOURS,
      minDojiRepeats: MIN_DOJI_REPEATS, minZoneScore: MIN_ZONE_SCORE,
      vpMinStrength: VP_MIN_STRENGTH, breakeven: false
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
    console.log('=== BACKTEST 3 YEARS (TRAINED V1: FIB 0.786 + HL + GREEN CONFIRM + RSI SLOPE UP) COMPLETE ===');
    console.log(`Total Trades: ${result.stats.totalTrades} | Win Rate: ${result.stats.winRate.toFixed(1)}% | Net Profit: $${result.stats.netProfit.toFixed(2)}`);
  } catch (err) {
    console.error('Backtest Error:', err);
    process.exit(1);
  }
})();
