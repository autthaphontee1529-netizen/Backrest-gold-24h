const fs = require('fs');

// ================= CONFIG (SINGLE SETUP: STRONG DMZ + SIDEWAYS SPZ | BUY ONLY | SL BELOW SWING | RR 1:2) =================
const SYMBOL = 'PAXGUSDT';
const INTERVAL = '15m';
const YEARS = 3;                 // แบ็กเทสย้อนหลัง 3 ปี
const SPREAD = 0.40;             // ค่า Spread จำลอง ($0.40 = 40 จุด)
const SL_BUFFER = 0.20;          // เผื่อระยะใต้สวิง/ใต้กรอบ DMZ+SPZ ($0.20 = 20 จุด)
const MIN_RISK_POINTS = 0.50;    // ระยะ SL ขั้นต่ำกันหารศูนย์ ($0.50 = 50 จุด) [ไม่จำกัดเพดาน $10 -> วางใต้สวิงจริงเท่านั้น]
const RR_RATIO = 2.0;            // เป้าทำกำไร RR 1 : 2
const LOT_SIZE = 0.01;           // ออกลอตคงที่ 0.01
const INITIAL_BALANCE = 1000;    // พอร์ตเริ่มต้น ($)

// กฎหา DMZ + กรอบไซด์เวย์ (SPZ) ที่แข็งแกร่งบน M15
const SPZ_MIN_BARS = 6;          // กรอบไซด์เวย์ต้องสะสมอย่างน้อย 6 แท่ง M15 (1.5 ชม.)
const SPZ_MAX_BARS = 20;         // เช็กกรอบไซด์เวย์ย้อนหลังสูงสุด 20 แท่ง M15 (5 ชม.)
const SPZ_MAX_HEIGHT_MULT = 4.5; // ความสูงกรอบไซด์เวย์ต้องกระชับ (<= 4.5 เท่าของค่าเฉลี่ยแท่ง M15)
const BREAKOUT_BODY_RATIO = 0.60;// แท่งเบรกเอาท์ออกจากกรอบต้องเป็นแท่งเขียวเนื้อเต็ม >= 60%
const BREAKOUT_RANGE_MULT = 1.35;// แท่งเบรกเอาท์ต้องยาวกว่าค่าเฉลี่ย >= 1.35 เท่า
const MIN_RALLY_MULT = 1.5;      // หลังเบรกกรอบ ราคาต้องพุ่งขึ้นไปอย่างน้อย 1.5 เท่าของความสูงกรอบ SPZ เพื่อยืนยันว่า DMZ+SPZ แข็งจริง
const MAX_ZONE_AGE_BARS = 140;   // อายุของโซน DMZ+SPZ หลังเบรก (แท่ง M15 ~35 ชม.)
const REJ_MIN_LOWER_WICK = 0.35; // ไส้ล่างรีเจค >= 35% ตอนย่อแตะโซน
// =========================================================================================================================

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

function getAvgRange(candles, endIdx, lookback = 20) {
  const start = Math.max(0, endIdx - lookback);
  let sum = 0;
  let count = 0;
  for (let i = start; i < endIdx; i++) {
    sum += (candles[i].high - candles[i].low);
    count++;
  }
  return count > 0 ? sum / count : 1;
}

// ตรวจจับแท่งเบรกเอาท์แรงๆ ออกจากกรอบไซด์เวย์ (SPZ + DMZ)
function detectSidewaysDmzBreakout(candles, idx) {
  if (idx < SPZ_MAX_BARS + 5) return null;
  const c = candles[idx];
  const range = c.high - c.low;
  if (range <= 0 || c.close <= c.open) return null;

  const bodyRatio = (c.close - c.open) / range;
  const avgRange = getAvgRange(candles, idx - 1, 20);
  if (bodyRatio < BREAKOUT_BODY_RATIO || range < avgRange * BREAKOUT_RANGE_MULT) return null;

  // ลองหาขนาดกรอบไซด์เวย์ที่เหมาะสมก่อนแท่งเบรกเอาท์ (จาก 6 ถึง 20 แท่ง)
  for (let len = SPZ_MIN_BARS; len <= SPZ_MAX_BARS; len++) {
    const start = idx - len;
    let boxHigh = -Infinity;
    let boxLow = Infinity;
    let sumBarRange = 0;

    for (let k = start; k < idx; k++) {
      if (candles[k].high > boxHigh) boxHigh = candles[k].high;
      if (candles[k].low < boxLow) boxLow = candles[k].low;
      sumBarRange += (candles[k].high - candles[k].low);
    }

    const boxHeight = boxHigh - boxLow;
    if (boxHeight <= 0) continue;

    // เช็กว่ากรอบไซด์เวย์กระชับ ไม่ใช่เทรนด์ยาว
    if (boxHeight > avgRange * SPZ_MAX_HEIGHT_MULT) continue;

    // เช็กการแกว่งตัวสลับในกรอบ (มีทั้งแท่งเขียวและแดง และมีการแตะทั้งโซนบนและโซนล่างของกรอบ)
    const mid = (boxHigh + boxLow) / 2;
    let upperTouches = 0;
    let lowerTouches = 0;
    let greens = 0;
    let reds = 0;
    for (let k = start; k < idx; k++) {
      if (candles[k].high >= mid + boxHeight * 0.20) upperTouches++;
      if (candles[k].low <= mid - boxHeight * 0.20) lowerTouches++;
      if (candles[k].close > candles[k].open) greens++;
      else if (candles[k].close < candles[k].open) reds++;
    }

    const isRealSideways = upperTouches >= 2 && lowerTouches >= 2 && greens >= 2 && reds >= 2;
    // แท่งเบรกเอาท์ต้องปิดทะลุขอบบนกรอบ SPZ ชัดเจน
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
  if (c.close <= dmzBottom) return false; // ห้ามปิดหลุดใต้กรอบ DMZ+SPZ
  const range = c.high - c.low;
  if (range <= 0) return false;
  const lowerWick = Math.min(c.open, c.close) - c.low;
  const hasRejectWick = (lowerWick / range) >= REJ_MIN_LOWER_WICK;
  const isGreen = c.close > c.open;
  return hasRejectWick || isGreen;
}

function runBacktest(candles) {
  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: candles[0].time, value: balance }];

  let activeZone = null; // เก็บกรอบ DMZ + SPZ ล่าสุดที่เบรกพุ่งขึ้นไปแล้ว
  let openTrade = null;

  for (let i = SPZ_MAX_BARS + 5; i < candles.length; i++) {
    const c = candles[i];

    // 1. เช็กปิดออเดอร์ TP / SL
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

    // 2. ถ้ามีโซน DMZ+SPZ รออยู่ -> ตรวจจังหวะพุ่งยืนยัน และจังหวะย่อกลับมาแตะโซน
    if (activeZone) {
      // อัปเดตยอดสูงสุดหลังเบรก เพื่อเช็กว่าพุ่งออกจากกรอบแรงพอหรือยัง
      if (c.high > activeZone.peakHigh) {
        activeZone.peakHigh = c.high;
        if ((activeZone.peakHigh - activeZone.dmzTop) >= (activeZone.boxHeight * MIN_RALLY_MULT)) {
          activeZone.rallyConfirmed = true;
        }
      }

      // ถ้าหมดอายุ หรือราคาปิดหลุดใต้กรอบ DMZ+SPZ -> ล้างโซน
      if ((i - activeZone.breakoutIdx) > MAX_ZONE_AGE_BARS || c.close < activeZone.dmzBottom) {
        activeZone = null;
      } else if (activeZone.rallyConfirmed && i > activeZone.breakoutIdx + 2) {
        // ราคาย่อกลับมาแตะขอบบนหรือมุดเข้ากรอบ DMZ+SPZ
        if (c.low <= activeZone.dmzTop && c.low >= activeZone.dmzBottom - SL_BUFFER) {
          if (isZoneEntryCandle(c, activeZone.dmzBottom)) {
            const entry = c.close + SPREAD;
            // SL ตั้งใต้สวิง/ใต้กรอบ DMZ+SPZ เท่านั้น (ไม่หั่น $10)
            const rawSwingLow = Math.min(activeZone.dmzBottom, c.low);
            let sl = rawSwingLow - SL_BUFFER;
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
              entryType: 'DMZ_SPZ_SIDEWAYS',
              bestZone: 'DMZ + SPZ',
              entryTime: c.time,
              dmzTop: activeZone.dmzTop,
              dmzBottom: activeZone.dmzBottom,
              demandLow: activeZone.dmzBottom
            };
            activeZone = null; // ใช้โซนนี้เข้าแล้ว 1 ครั้ง
            continue;
          }
        }
      }
    }

    // 3. สแกนหากรอบ DMZ + SPZ ใหม่ (ถ้ายังไม่มีออเดอร์เปิด)
    if (!openTrade) {
      const newZone = detectSidewaysDmzBreakout(candles, i);
      if (newZone) {
        activeZone = newZone;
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
      symbol: SYMBOL,
      interval: INTERVAL,
      years: YEARS,
      side: 'BUY',
      strategy: 'SINGLE_SETUP_DMZ_SPZ_SIDEWAYS',
      spread: SPREAD,
      slPlacement: 'BELOW_SWING_ONLY_NO_CAP',
      rrRatio: RR_RATIO,
      lot: LOT_SIZE,
      indicators: 'NONE'
    },
    candleCount: candles.length,
    startTime: candles[0].time,
    endTime: candles[candles.length - 1].time,
    balance,
    openTrade,
    activeSetup: activeZone,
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
    console.log('=== BACKTEST 3 YEARS (SINGLE SETUP: DMZ + SPZ SIDEWAYS | SL BELOW SWING | RR 1:2) COMPLETE ===');
    console.log(`Total Trades: ${result.stats.totalTrades} | Win Rate: ${result.stats.winRate.toFixed(1)}% | Net Profit: $${result.stats.netProfit.toFixed(2)}`);
  } catch (err) {
    console.error('Backtest Error:', err);
    process.exit(1);
  }
})();
