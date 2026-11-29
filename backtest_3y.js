const fs = require('fs');

// ================= CONFIG (PURE PRICE ACTION - BUY ONLY, NO INDICATORS) =================
const SYMBOL = 'PAXGUSDT';
const LTF_INTERVAL = '5m';       // ดึงแท่ง M5 ย้อนหลัง 3 ปี แล้วรวมเป็น M15 เป๊ะๆ
const YEARS = 3;                 // แบ็กเทสย้อนหลัง 3 ปี
const SPREAD = 0.40;             // ค่า Spread จำลอง ($0.40 = 40 จุด)
const SL_BUFFER = 0.20;          // เผื่อระยะใต้ DMZ / ใต้สวิง ($0.20 = 20 จุด)
const MIN_RISK_POINTS = 0.50;    // ระยะ SL ขั้นต่ำ ($0.50 = 50 จุด)
const MAX_RISK_POINTS = 10.00;   // เพดาน SL สูงสุดไม่เกิน $10.00 ที่ Lot 0.01
const RR_RATIO = 2.0;            // เป้าทำกำไร RR 1 : 2
const LOT_SIZE = 0.01;           // ออกลอตคงที่ 0.01
const INITIAL_BALANCE = 1000;    // พอร์ตเริ่มต้น ($)

// กฎหา DMZ ที่แข็งแกร่ง (M15): โดจิ + แท่งเขียวพุ่งเต็มเนื้อแรงๆ
const DOJI_MAX_BODY_RATIO = 0.30;      // โดจิ: เนื้อเทียน <= 30% ของทั้งแท่ง
const IMPULSE_MIN_BODY_RATIO = 0.70;   // แท่งพุ่งเต็มเนื้อ: เนื้อเขียว >= 70% ของทั้งแท่ง
const IMPULSE_MIN_RANGE_MULT = 1.4;    // ความยาวแท่งพุ่ง >= 1.4 เท่าของค่าเฉลี่ย 10 แท่งก่อนหน้า

// กฎโครงสร้าง BOS / CHoCH
const M15_SWING_LB = 3;          // ระยะหา Swing High/Low บน M15
const M5_SWING_LB = 2;           // ระยะหา Swing High/Low บน M5 (เช็ก CHoCH)
const MAX_SETUP_M15_BARS = 80;   // อายุของ Setup หลังเกิด BOS (แท่ง M15)
const REJ_MIN_LOWER_WICK = 0.35; // ไส้ล่างรีเจค >= 35% ของความยาวแท่ง
// ========================================================================================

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
        time: bucket,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        m5StartIdx: idx,
        m5EndIdx: idx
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

function isDoji(c) {
  const range = c.high - c.low;
  if (range <= 0) return false;
  return (Math.abs(c.close - c.open) / range) <= DOJI_MAX_BODY_RATIO;
}

function isStrongGreenImpulse(candles, idx) {
  if (idx < 10) return false;
  const c = candles[idx];
  const range = c.high - c.low;
  if (range <= 0 || c.close <= c.open) return false;
  const bodyRatio = (c.close - c.open) / range;
  if (bodyRatio < IMPULSE_MIN_BODY_RATIO) return false;

  let sumRange = 0;
  for (let k = idx - 10; k < idx; k++) {
    sumRange += (candles[k].high - candles[k].low);
  }
  const avgRange = sumRange / 10;
  return avgRange > 0 && range >= avgRange * IMPULSE_MIN_RANGE_MULT;
}

function hasLowerWickReject(c) {
  const range = c.high - c.low;
  if (range <= 0) return false;
  const lowerWick = Math.min(c.open, c.close) - c.low;
  return (lowerWick / range) >= REJ_MIN_LOWER_WICK;
}

function isSwingHigh(candles, idx, lb) {
  if (idx < lb || idx + lb >= candles.length) return false;
  const h = candles[idx].high;
  for (let i = idx - lb; i <= idx + lb; i++) {
    if (i !== idx && candles[i].high >= h) return false;
  }
  return true;
}

function isSwingLow(candles, idx, lb) {
  if (idx < lb || idx + lb >= candles.length) return false;
  const l = candles[idx].low;
  for (let i = idx - lb; i <= idx + lb; i++) {
    if (i !== idx && candles[i].low <= l) return false;
  }
  return true;
}

function buildSlTp(entry, rawSlLevel) {
  let sl = rawSlLevel - SL_BUFFER;
  if (sl >= entry - MIN_RISK_POINTS) sl = entry - MIN_RISK_POINTS;
  if (entry - sl > MAX_RISK_POINTS) sl = entry - MAX_RISK_POINTS;
  const riskPoints = entry - sl;
  const tp = entry + (riskPoints * RR_RATIO);
  return { sl, tp, riskPoints };
}

function runBacktest(m5Candles, m15Candles) {
  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: m15Candles[0].time, value: balance }];

  let lastM15SwingHigh = null;
  let candidateDmz = null;   // โซน DMZ แข็งแกร่งล่าสุด (โดจิ + แท่งพุ่งเต็มเนื้อ)
  let activeSetup = null;    // Setup ที่ผ่าน BOS แล้ว รอราคากลับลงมาหา DMZ
  let openTrade = null;

  for (let i = 15; i < m15Candles.length; i++) {
    const c15 = m15Candles[i];

    // อัปเดต Swing High บน M15
    const checkIdx = i - M15_SWING_LB;
    if (isSwingHigh(m15Candles, checkIdx, M15_SWING_LB)) {
      lastM15SwingHigh = { idx: checkIdx, price: m15Candles[checkIdx].high, time: m15Candles[checkIdx].time };
    }

    // 1. ตรวจจับ DMZ ที่แข็งแกร่งบน M15: แท่งก่อนหน้าเป็นโดจิ (1-2 แท่ง) + แท่งปัจจุบันเป็นแท่งเขียวพุ่งเต็มเนื้อแรงๆ
    if (isStrongGreenImpulse(m15Candles, i)) {
      const prev1 = m15Candles[i - 1];
      const prev2 = m15Candles[i - 2];
      if (isDoji(prev1) || isDoji(prev2)) {
        const dojiBar = isDoji(prev1) ? prev1 : prev2;
        candidateDmz = {
          idx: i,
          time: dojiBar.time,
          top: Math.max(dojiBar.high, c15.open),
          bottom: Math.min(dojiBar.low, c15.low)
        };
      }
    }

    // 2. ถ้ามีออเดอร์เปิดอยู่ ตรวจ TP / SL ด้วยแท่ง M5 ภายในแท่ง M15 นี้เพื่อความแม่นยำ
    if (openTrade) {
      let closed = false;
      for (let m = c15.m5StartIdx; m <= c15.m5EndIdx; m++) {
        const c5 = m5Candles[m];
        if (c5.time <= openTrade.entryTime) continue;

        let exitPrice = null;
        let exitReason = null;
        if (c5.low <= openTrade.sl) {
          exitPrice = openTrade.sl;
          exitReason = 'SL';
        } else if (c5.high >= openTrade.tp) {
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

    // 3. ถ้ามี Setup ที่เกิด BOS แล้ว รอราคากลับลงมาหา DMZ
    if (activeSetup) {
      // หมดอายุหรือราคาปิดหลุดใต้ DMZ ทะลุโครงสร้าง
      if (i - activeSetup.bosIdx > MAX_SETUP_M15_BARS || c15.close < activeSetup.dmzBottom - SL_BUFFER) {
        activeSetup = null;
      } else {
        // อัปเดตยอดสูงสุดก่อนย่อ เพื่อนับจำนวนแท่งตอนย่อลงมา (เร็วแท่งเดียว vs เทรนด์เรื่อยๆ)
        if (!activeSetup.touchedDmz && c15.high > activeSetup.peakHigh) {
          activeSetup.peakHigh = c15.high;
          activeSetup.peakIdx = i;
        }

        // เช็กว่าราคาลงมาแตะ DMZ แล้วหรือยัง
        if (!activeSetup.touchedDmz && c15.low <= activeSetup.dmzTop && c15.low >= activeSetup.dmzBottom - SL_BUFFER) {
          const dropBars = i - activeSetup.peakIdx;

          // ข้อ 3: ลงมาเร็วในแท่งเดียว M15 -> เข้า BUY ได้เลย, SL ตั้งใต้ DMZ
          if (dropBars <= 1 && c15.close >= activeSetup.dmzBottom) {
            const entry = c15.close + SPREAD;
            const { sl, tp, riskPoints } = buildSlTp(entry, activeSetup.dmzBottom);
            openTrade = {
              side: 'BUY',
              lot: LOT_SIZE,
              entry,
              sl,
              tp,
              riskPoints: Number(riskPoints.toFixed(2)),
              rr: RR_RATIO,
              entryType: 'FAST_DROP_1BAR',
              bestZone: 'DMZ (Fast)',
              entryTime: c15.time,
              dmzTop: activeSetup.dmzTop,
              dmzBottom: activeSetup.dmzBottom,
              demandLow: activeSetup.dmzBottom
            };
            activeSetup = null;
            continue;
          } else {
            // ข้อ 4: ลงมาเป็นเทรนด์เรื่อยๆ -> บันทึกสวิงที่แตะ DMZ รอบแรก แล้วเข้าโหมดสแกน LTF (M5 CHoCH -> Retest -> HL + Reject + M5 Green)
            activeSetup.touchedDmz = true;
            activeSetup.firstTouchLow = c15.low;
            activeSetup.touchM5Idx = c15.m5StartIdx;
            activeSetup.chochConfirmed = false;
            activeSetup.chochLevel = null;
            activeSetup.retestRejCount = 0;
            activeSetup.retestLow = null;
          }
        }

        // ข้อ 4 (ต่อ): เมื่อลงมาเป็นเทรนด์และแตะ DMZ แล้ว -> สแกนแท่ง M5 ภายในแท่ง M15 ปัจจุบัน
        if (activeSetup && activeSetup.touchedDmz) {
          for (let m = c15.m5StartIdx; m <= c15.m5EndIdx; m++) {
            const c5 = m5Candles[m];
            // ถ้าหลุดสวิงที่แตะ DMZ รอบแรก -> ยกเลิก Setup
            if (c5.close < activeSetup.firstTouchLow - SL_BUFFER) {
              activeSetup = null;
              break;
            }
            // อัปเดตสวิงต่ำสุดตอนแตะ DMZ รอบแรกก่อนเกิด CHoCH
            if (!activeSetup.chochConfirmed && c5.low < activeSetup.firstTouchLow) {
              activeSetup.firstTouchLow = c5.low;
            }

            // หา Swing High ย่อยบน M5 เพื่อเช็ก CHoCH
            const m5Check = m - M5_SWING_LB;
            if (!activeSetup.chochConfirmed && m5Check >= activeSetup.touchM5Idx - 6 && isSwingHigh(m5Candles, m5Check, M5_SWING_LB)) {
              activeSetup.chochLevel = m5Candles[m5Check].high;
            }

            // ตรวจว่าส่ง CHoCH ขาขึ้นบน M5 ได้แล้วหรือยัง
            if (!activeSetup.chochConfirmed && activeSetup.chochLevel !== null && c5.close > activeSetup.chochLevel) {
              activeSetup.chochConfirmed = true;
              activeSetup.chochHigh = c5.high;
              continue;
            }

            // หลังส่ง CHoCH ได้แล้ว -> รอราคาลงมาเทสใกล้ๆ สวิงที่แตะ DMZ รอบแรก
            if (activeSetup.chochConfirmed) {
              if (c5.high > activeSetup.chochHigh) activeSetup.chochHigh = c5.high;

              // โซนเทสใกล้ๆ สวิงรอบแรก (ไม่หลุด firstTouchLow และย่อลงมาในระยะ 60% ของคลื่น CHoCH หรือเข้าใกล้ DMZ)
              const retestZoneTop = Math.max(
                activeSetup.dmzTop,
                activeSetup.firstTouchLow + (activeSetup.chochHigh - activeSetup.firstTouchLow) * 0.65
              );

              if (c5.low <= retestZoneTop && c5.low > activeSetup.firstTouchLow) {
                // เช็กการรีเจคซ้ำๆ (แทนพฤติกรรม M1 รีเจคซ้ำๆ + ยกโลว์เฉียงขึ้น)
                if (hasLowerWickReject(c5) || isDoji(c5)) {
                  activeSetup.retestRejCount += 1;
                }
                const isHigherLow = c5.low > activeSetup.firstTouchLow &&
                  (activeSetup.retestLow === null || c5.low >= activeSetup.retestLow - 0.15);
                if (activeSetup.retestLow === null || c5.low < activeSetup.retestLow) {
                  activeSetup.retestLow = c5.low;
                }

                // M5 ปิดเขียว + ยกโลว์ + เกิดรีเจค -> เข้า BUY ได้เลย, SL ใต้สวิงที่แตะ DMZ รอบแรก
                const m5CloseGreen = c5.close > c5.open;
                if (m5CloseGreen && isHigherLow && activeSetup.retestRejCount >= 1) {
                  const entry = c5.close + SPREAD;
                  const { sl, tp, riskPoints } = buildSlTp(entry, activeSetup.firstTouchLow);
                  openTrade = {
                    side: 'BUY',
                    lot: LOT_SIZE,
                    entry,
                    sl,
                    tp,
                    riskPoints: Number(riskPoints.toFixed(2)),
                    rr: RR_RATIO,
                    entryType: 'TREND_CHOCH_RETEST',
                    bestZone: 'DMZ (CHoCH+HL)',
                    entryTime: c5.time,
                    dmzTop: activeSetup.dmzTop,
                    dmzBottom: activeSetup.dmzBottom,
                    firstTouchLow: activeSetup.firstTouchLow,
                    demandLow: activeSetup.firstTouchLow
                  };
                  activeSetup = null;
                  break;
                }
              }
            }
          }
        }
      }
    }

    // 4. รอเกิด Bullish BOS บน M15 (ปิดทะลุ Swing High ล่าสุด) โดยต้องมี DMZ แข็งแกร่งรองรับอยู่ด้านล่าง
    if (!activeSetup && !openTrade && candidateDmz && lastM15SwingHigh && i > lastM15SwingHigh.idx) {
      if (c15.close > lastM15SwingHigh.price && candidateDmz.idx <= i && (i - candidateDmz.idx) <= 25) {
        activeSetup = {
          bosIdx: i,
          bosTime: c15.time,
          bosLevel: lastM15SwingHigh.price,
          dmzTop: candidateDmz.top,
          dmzBottom: candidateDmz.bottom,
          peakHigh: c15.high,
          peakIdx: i,
          touchedDmz: false,
          firstTouchLow: null,
          chochConfirmed: false,
          chochLevel: null,
          retestRejCount: 0,
          retestLow: null
        };
        lastM15SwingHigh = null;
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
      symbol: SYMBOL,
      interval: '15m (+M5/M1 LTF)',
      years: YEARS,
      side: 'BUY',
      strategy: 'PURE_PRICE_ACTION_DMZ_BOS_CHOCH',
      spread: SPREAD,
      rrRatio: RR_RATIO,
      lot: LOT_SIZE,
      maxRiskPoints: MAX_RISK_POINTS,
      indicators: 'NONE'
    },
    candleCount: m15Candles.length,
    startTime: m15Candles[0].time,
    endTime: m15Candles[m15Candles.length - 1].time,
    balance,
    openTrade,
    activeSetup,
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
    console.log('=== BACKTEST 3 YEARS (PURE PRICE ACTION: DMZ + BOS + FAST/CHOCH) COMPLETE ===');
    console.log(`Total Trades: ${result.stats.totalTrades} | Win Rate: ${result.stats.winRate.toFixed(1)}% | Net Profit: $${result.stats.netProfit.toFixed(2)}`);
  } catch (err) {
    console.error('Backtest Error:', err);
    process.exit(1);
  }
})();
