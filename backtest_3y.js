const fs = require('fs');

// ================= CONFIG (STRICT DMZ #1,#2,#3 | BELOW LQ | REACTION ENTRY | M5 HL SL | BUY ONLY | RR 1:2) =================
const SYMBOL = 'PAXGUSDT';
const LTF_INTERVAL = '5m';       // ดึงแท่ง M5 ย้อนหลัง 3 ปี แล้วรวมเป็น M15 เป๊ะๆ
const YEARS = 3;                 // แบ็กเทสย้อนหลัง 3 ปี
const SPREAD = 0.40;             // ค่า Spread จำลอง ($0.40 = 40 จุด)
const SL_BUFFER = 0.20;          // เผื่อระยะใต้สวิง / ใต้ DMZ ($0.20 = 20 จุด)
const MIN_RISK_POINTS = 0.50;    // ระยะ SL ขั้นต่ำกันหารศูนย์ (ไม่จำกัดเพดาน $10)
const RR_RATIO = 2.0;            // เป้าทำกำไร RR 1 : 2
const LOT_SIZE = 0.01;           // ออกลอตคงที่ 0.01
const INITIAL_BALANCE = 1000;    // พอร์ตเริ่มต้น ($)

// กฎคัดกรอง DMZ อย่างเคร่งครัด (ไม่จำเป็นต้องเป็นไซด์เวย์ทุกครั้ง แต่แท่งฐานต้องตรงรูป #1, #2, #3 เท่านั้น | ตัด #4, #5)
const BASE_MAX_RANGE_MULT = 0.90;    // แท่งฐาน (โดจิ/แดงเล็ก) ต้องขนาดกระชับ <= 0.90 เท่าของค่าเฉลี่ย 20 แท่ง
const BASE_MAX_WICK_MULT = 0.45;     // ไส้บน-ไส้ล่างของแท่งฐานต้องสั้น (ตัด #4 พินบาร์ไส้ยาว และ #5 โดจิไส้ยาว)
const BASE_PINBAR_WICK_RATIO = 0.55; // ห้ามมีไส้ฝั่งใดฝั่งหนึ่งยาวเกิน 55% ของแท่งฐาน
const GREEN_MIN_BODY_RATIO = 0.65;   // แท่งเขียวพุ่ง (#1,#2,#3) ต้องเนื้อเต็ม >= 65%
const GREEN_MAX_UPPER_WICK = 0.25;   // แท่งเขียวพุ่งห้ามมีไส้บนยาว (<= 25% ตัด #5)
const GREEN_MIN_RANGE_MULT = 1.20;   // แท่งเขียวพุ่งต้องยาวแรงกว่าค่าเฉลี่ย >= 1.20 เท่า

// กฎ LQ & ปฏิกิริยาหลังราคามาถึง DMZ
const MAX_ZONE_AGE_BARS = 140;       // อายุของโซน DMZ (แท่ง M15)
const REJ_MIN_LOWER_WICK = 0.30;     // ไส้ล่างรีเจค >= 30% ตอนแตะโซน
// ===========================================================================================================================

const ENDPOINTS = [
  'https://api.binance.com/api/v3/klines',
  'https://data-api.binance.vision/api/v3/klines',
  'https://api1.binance.com/api/v3/klines',
  'https://api2.binance.com/api/v3/klines'
];

async function fetchKlinesChunk(interval, startTime, endTime) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const base = ENDPOINTS[attempt % ENDPOINTS.length];
    const url = `${base}?symbol=${SYMBOL}&interval=${interval}&startTime=${startTime}&endTime=${endTime}&limit=1000`;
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

async function fetchHistoricalM5(years) {
  const nowMs = Date.now();
  const startMs = nowMs - years * 365 * 24 * 60 * 60 * 1000;
  let currentStart = startMs;
  const allCandles = [];
  let reqCount = 0;

  console.log(`กำลังดึงข้อมูล ${SYMBOL} (${LTF_INTERVAL}) ย้อนหลัง ${years} ปี...`);
  while (currentStart < nowMs) {
    const chunk = await fetchKlinesChunk(LTF_INTERVAL, currentStart, nowMs);
    reqCount++;
    if (!chunk.length) break;
    allCandles.push(...chunk);
    const lastTimeMs = chunk[chunk.length - 1].time * 1000;
    if (lastTimeMs <= currentStart) break;
    currentStart = lastTimeMs + 5 * 60 * 1000;
    if (reqCount % 20 === 0) {
      console.log(`ดึงไปแล้ว ${allCandles.length} แท่ง M5 (${reqCount} รอบ)...`);
      await new Promise(r => setTimeout(r, 120));
    }
  }

  const map = new Map();
  for (const c of allCandles) map.set(c.time, c);
  const sorted = Array.from(map.values()).sort((a, b) => a.time - b.time);
  console.log(`ดึงข้อมูล M5 สำเร็จทั้งหมด ${sorted.length} แท่ง`);
  return sorted;
}

function aggregateM15FromM5(m5Candles) {
  const map = new Map();
  const periodSec = 15 * 60;
  for (let idx = 0; idx < m5Candles.length; idx++) {
    const c = m5Candles[idx];
    const bucket = Math.floor(c.time / periodSec) * periodSec;
    if (!map.has(bucket)) {
      map.set(bucket, {
        time: bucket, open: c.open, high: c.high, low: c.low, close: c.close,
        m5StartIdx: idx, m5EndIdx: idx
      });
    } else {
      const bar = map.get(bucket);
      if (c.high > bar.high) bar.high = c.high;
      if (c.low < bar.low) bar.low = c.low;
      bar.close = c.close;
      bar.m5EndIdx = idx;
    }
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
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

// ตรวจแท่งฐานว่า "ไส้สั้นกระชับ" ตัด #4 (พินบาร์ไส้ยาว) และ #5 (โดจิไส้ยาว)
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

// ตรวจจับ DMZ ที่ตรงตามรูป #1, #2, #3 เท่านั้น (ไม่บังคับไซด์เวย์ทุกครั้ง)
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

  // รูปแบบ #2: โดจิไส้สั้นเรียงกัน 2-3 แท่ง + แท่งเขียวพุ่งแรง
  if (isTightDoji(p1, avgRange) && isTightDoji(p2, avgRange)) {
    const baseBars = isTightDoji(p3, avgRange) ? [p3, p2, p1] : [p2, p1];
    const dmzTop = Math.max(...baseBars.map(b => b.high));
    const dmzBottom = Math.min(...baseBars.map(b => b.low));
    if (c.close > dmzTop) {
      return { idx, time: p1.time, pattern: 'DMZ #2', dmzTop, dmzBottom, peakHigh: c.high, lqLevel: null, sweptLq: false };
    }
  }

  // รูปแบบ #1: โดจิไส้สั้น 1 แท่ง + แท่งเขียวพุ่งเต็มเนื้อยาวแรงๆ
  if (isTightDoji(p1, avgRange) && range >= avgRange * 1.30 && bodyRatio >= 0.70) {
    const dmzTop = p1.high;
    const dmzBottom = Math.min(p1.low, c.low);
    if (c.close > dmzTop) {
      return { idx, time: p1.time, pattern: 'DMZ #1', dmzTop, dmzBottom, peakHigh: c.high, lqLevel: null, sweptLq: false };
    }
  }

  // รูปแบบ #3: แท่งแดงตัวเล็กไส้สั้น + แท่งเขียวพุ่งกลืนกินเต็มเนื้อ
  if (isSmallCompactRed(p1, avgRange) && c.close > p1.open && c.open <= p1.close + avgRange * 0.15) {
    const dmzTop = p1.high;
    const dmzBottom = Math.min(p1.low, c.low);
    return { idx, time: p1.time, pattern: 'DMZ #3', dmzTop, dmzBottom, peakHigh: c.high, lqLevel: null, sweptLq: false };
  }

  return null;
}

// เช็ก M5 ภายในแท่ง M15 ว่าเกิดการ "ยกโลว์ (Higher Low)" หลังแตะ DMZ หรือไม่
function checkM5HigherLowInTouch(m5Candles, m5StartIdx, m5EndIdx) {
  let firstLow = Infinity;
  let firstLowIdx = -1;
  for (let m = m5StartIdx; m <= m5EndIdx; m++) {
    if (m5Candles[m].low < firstLow) {
      firstLow = m5Candles[m].low;
      firstLowIdx = m;
    }
  }
  let hasHigherLow = false;
  for (let m = firstLowIdx + 1; m <= m5EndIdx; m++) {
    if (m5Candles[m].low > firstLow && m5Candles[m].close > m5Candles[m].open) {
      hasHigherLow = true;
      break;
    }
  }
  return { hasHigherLow, touchSwingLow: firstLow };
}

function hasBullishReaction(c, dmzBottom, m5HasHigherLow) {
  if (c.close < dmzBottom) return false; // ห้ามปิดหลุดใต้กรอบ DMZ
  const range = c.high - c.low;
  if (range <= 0) return false;
  const lowerWick = Math.min(c.open, c.close) - c.low;
  const rejectWick = (lowerWick / range) >= REJ_MIN_LOWER_WICK;
  const closeGreen = c.close > c.open;
  return rejectWick || closeGreen || m5HasHigherLow;
}

function runBacktest(m5Candles, m15Candles) {
  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: m15Candles[0].time, value: balance }];

  let activeDmz = null;
  let openTrade = null;

  for (let i = 25; i < m15Candles.length; i++) {
    const c15 = m15Candles[i];
    const avgRange = getAvgRange(m15Candles, i - 1, 20);

    // 1. ตรวจปิดออเดอร์ด้วย M5
    if (openTrade) {
      let closed = false;
      for (let m = c15.m5StartIdx; m <= c15.m5EndIdx; m++) {
        const c5 = m5Candles[m];
        if (c5.time <= openTrade.entryTime) continue;

        let exitPrice = null, exitReason = null;
        if (c5.low <= openTrade.sl) { exitPrice = openTrade.sl; exitReason = 'SL'; }
        else if (c5.high >= openTrade.tp) { exitPrice = openTrade.tp; exitReason = 'TP'; }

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
            exitTime: c5.time,
            exitReason,
            result: isWin ? 'WIN' : 'LOSS',
            pnl,
            priceDiff,
            balanceAfter: balance
          });
          equityCurve.push({ time: c5.time, value: balance });
          openTrade = null;
          closed = true;
          break;
        }
      }
      if (closed || openTrade) continue;
    }

    // 2. จัดการ DMZ ปัจจุบัน: หา LQ เหนือ DMZ -> รอกวาด LQ ลงมาแตะ DMZ -> ดูปฏิกิริยาเข้า BUY
    if (activeDmz) {
      if ((i - activeDmz.idx) > MAX_ZONE_AGE_BARS || c15.close < activeDmz.dmzBottom - SL_BUFFER) {
        activeDmz = null;
      } else {
        if (c15.high > activeDmz.peakHigh) activeDmz.peakHigh = c15.high;

        // หาจุด LQ (Swing Low ย่อย) ที่ก่อตัวอยู่ "เหนือ" กรอบ DMZ (เพื่อให้ DMZ อยู่ต่ำกว่า LQ)
        if (i >= activeDmz.idx + 3) {
          const prev = m15Candles[i - 1];
          const prev2 = m15Candles[i - 2];
          if (prev.low > activeDmz.dmzTop + avgRange * 0.25 && prev.low <= prev2.low && prev.low <= c15.low) {
            if (activeDmz.lqLevel === null || prev.low < activeDmz.lqLevel) {
              activeDmz.lqLevel = prev.low;
            }
          }
        }

        // เช็กว่าราคากวาด LQ ลงมาแล้วหรือยัง
        if (activeDmz.lqLevel !== null && c15.low < activeDmz.lqLevel) {
          activeDmz.sweptLq = true;
        }

        // เมื่อ DMZ อยู่ต่ำกว่า LQ และราคากวาด LQ ลงมาแตะกรอบ DMZ -> ดูปฏิกิริยาก่อนเข้า
        if (activeDmz.sweptLq && c15.low <= activeDmz.dmzTop && c15.low >= activeDmz.dmzBottom - SL_BUFFER) {
          const m5Info = checkM5HigherLowInTouch(m5Candles, c15.m5StartIdx, c15.m5EndIdx);
          if (hasBullishReaction(c15, activeDmz.dmzBottom, m5Info.hasHigherLow)) {
            const entry = c15.close + SPREAD;
            const rawSlLevel = m5Info.hasHigherLow ? m5Info.touchSwingLow : activeDmz.dmzBottom;
            let sl = rawSlLevel - SL_BUFFER;
            if (entry - sl < MIN_RISK_POINTS) sl = entry - MIN_RISK_POINTS;

            const riskPoints = entry - sl;
            const tp = entry + (riskPoints * RR_RATIO); // RR 1:2

            openTrade = {
              side: 'BUY',
              lot: LOT_SIZE,
              entry,
              sl,
              tp,
              riskPoints: Number(riskPoints.toFixed(2)),
              rr: RR_RATIO,
              entryType: 'DMZ_BELOW_LQ',
              bestZone: `${activeDmz.pattern} < LQ ${m5Info.hasHigherLow ? '(SL ใต้สวิง M5)' : '(SL ใต้ DMZ)'}`,
              entryTime: c15.time,
              dmzTop: activeDmz.dmzTop,
              dmzBottom: activeDmz.dmzBottom,
              lqLevel: activeDmz.lqLevel,
              demandLow: activeDmz.dmzBottom
            };
            activeDmz = null;
            continue;
          }
        }
      }
    }

    // 3. สแกนหา DMZ ใหม่ตามรูป #1, #2, #3 เท่านั้น
    if (!openTrade) {
      const newDmz = detectStrictDmz123(m15Candles, i);
      if (newDmz) {
        activeDmz = newDmz;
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
  const compactCandles = m15Candles.map(c => [c.time, c.open, c.high, c.low, c.close]);

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    config: {
      symbol: SYMBOL, interval: '15m (+M5 SL)', years: YEARS, side: 'BUY',
      strategy: 'STRICT_DMZ_1_2_3_BELOW_LQ_REACTION',
      spread: SPREAD, rrRatio: RR_RATIO, lot: LOT_SIZE, indicators: 'NONE'
    },
    candleCount: m15Candles.length,
    startTime: m15Candles[0].time,
    endTime: m15Candles[m15Candles.length - 1].time,
    balance,
    openTrade,
    activeSetup: activeDmz,
    stats: { totalTrades, wins, losses, winRate, netProfit, profitFactor, maxDrawdownPct },
    monthly,
    equityCurve,
    candles: compactCandles,
    trades: trades.reverse()
  };
}

(async () => {
  try {
    const m5Candles = await fetchHistoricalM5(YEARS);
    const m15Candles = aggregateM15FromM5(m5Candles);
    console.log(`รวมแท่ง M15 ได้ทั้งหมด ${m15Candles.length} แท่ง`);
    const result = runBacktest(m5Candles, m15Candles);
    fs.writeFileSync('backtest_3y.json', JSON.stringify(result));
    console.log('=== BACKTEST 3 YEARS (STRICT DMZ #1,#2,#3 BELOW LQ + REACTION) COMPLETE ===');
    console.log(`Total Trades: ${result.stats.totalTrades} | Win Rate: ${result.stats.winRate.toFixed(1)}% | Net Profit: $${result.stats.netProfit.toFixed(2)}`);
  } catch (err) {
    console.error('Backtest Error:', err);
    process.exit(1);
  }
})();
