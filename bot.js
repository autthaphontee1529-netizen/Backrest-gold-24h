const fs = require('fs');

// ================= CONFIG (LIVE BOT - PURE PRICE ACTION M15 + M5 + M1, BUY ONLY) =================
const SYMBOL = 'PAXGUSDT';
const SPREAD = 0.40;
const SL_BUFFER = 0.20;
const MIN_RISK_POINTS = 0.50;
const MAX_RISK_POINTS = 10.00;
const RR_RATIO = 2.0;
const LOT_SIZE = 0.01;
const INITIAL_BALANCE = 1000;

const DOJI_MAX_BODY_RATIO = 0.30;
const IMPULSE_MIN_BODY_RATIO = 0.70;
const IMPULSE_MIN_RANGE_MULT = 1.4;

const M15_SWING_LB = 3;
const M5_SWING_LB = 2;
const MAX_SETUP_M15_BARS = 80;
const REJ_MIN_LOWER_WICK = 0.35;
// =================================================================================================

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
  if ((c.close - c.open) / range < IMPULSE_MIN_BODY_RATIO) return false;

  let sumRange = 0;
  for (let k = idx - 10; k < idx; k++) sumRange += (candles[k].high - candles[k].low);
  return sumRange > 0 && range >= (sumRange / 10) * IMPULSE_MIN_RANGE_MULT;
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

function buildSlTp(entry, rawSlLevel) {
  let sl = rawSlLevel - SL_BUFFER;
  if (sl >= entry - MIN_RISK_POINTS) sl = entry - MIN_RISK_POINTS;
  if (entry - sl > MAX_RISK_POINTS) sl = entry - MAX_RISK_POINTS;
  const riskPoints = entry - sl;
  const tp = entry + (riskPoints * RR_RATIO);
  return { sl, tp, riskPoints };
}

// เช็ก M1 รีเจคซ้ำๆ ภายในกรอบเวลาของแท่ง M5 ปัจจุบัน (ถ้ามีข้อมูล M1 ครอบคลุม)
function countM1RejectionsInWindow(m1Candles, startTime, endTime, floorPrice) {
  let count = 0;
  for (let i = 0; i < m1Candles.length; i++) {
    const c1 = m1Candles[i];
    if (c1.time < startTime || c1.time > endTime) continue;
    if (c1.low > floorPrice && (hasLowerWickReject(c1) || isDoji(c1))) {
      count++;
    }
  }
  return count;
}

function simulateLive(m15Candles, m5Candles, m1Candles) {
  const m1StartTime = m1Candles.length ? m1Candles[0].time : Infinity;
  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: m15Candles[0].time, value: balance }];
  let lastM15SwingHigh = null;
  let candidateDmz = null;
  let activeSetup = null;
  let openTrade = null;

  for (let i = 15; i < m15Candles.length; i++) {
    const c15 = m15Candles[i];
    const c15End = c15.time + 15 * 60;

    const checkIdx = i - M15_SWING_LB;
    if (isSwingHigh(m15Candles, checkIdx, M15_SWING_LB)) {
      lastM15SwingHigh = { idx: checkIdx, price: m15Candles[checkIdx].high, time: m15Candles[checkIdx].time };
    }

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

    // กรองแท่ง M5 ที่อยู่ในแท่ง M15 นี้
    const m5Slice = [];
    for (let m = 0; m < m5Candles.length; m++) {
      if (m5Candles[m].time >= c15.time && m5Candles[m].time < c15End) {
        m5Slice.push({ idx: m, bar: m5Candles[m] });
      }
    }

    if (openTrade) {
      const checkBars = m5Slice.length ? m5Slice.map(x => x.bar) : [c15];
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

    if (activeSetup) {
      if (i - activeSetup.bosIdx > MAX_SETUP_M15_BARS || c15.close < activeSetup.dmzBottom - SL_BUFFER) {
        activeSetup = null;
      } else {
        if (!activeSetup.touchedDmz && c15.high > activeSetup.peakHigh) {
          activeSetup.peakHigh = c15.high;
          activeSetup.peakIdx = i;
        }

        if (!activeSetup.touchedDmz && c15.low <= activeSetup.dmzTop && c15.low >= activeSetup.dmzBottom - SL_BUFFER) {
          const dropBars = i - activeSetup.peakIdx;
          if (dropBars <= 1 && c15.close >= activeSetup.dmzBottom) {
            const entry = c15.close + SPREAD;
            const { sl, tp, riskPoints } = buildSlTp(entry, activeSetup.dmzBottom);
            openTrade = {
              side: 'BUY', lot: LOT_SIZE, entry, sl, tp,
              riskPoints: Number(riskPoints.toFixed(2)), rr: RR_RATIO,
              entryType: 'FAST_DROP_1BAR', bestZone: 'DMZ (Fast)',
              entryTime: c15.time, dmzTop: activeSetup.dmzTop, dmzBottom: activeSetup.dmzBottom
            };
            activeSetup = null;
            continue;
          } else {
            activeSetup.touchedDmz = true;
            activeSetup.firstTouchLow = c15.low;
            activeSetup.chochConfirmed = false;
            activeSetup.chochLevel = null;
            activeSetup.retestRejCount = 0;
            activeSetup.retestLow = null;
          }
        }

        if (activeSetup && activeSetup.touchedDmz && m5Slice.length) {
          for (const item of m5Slice) {
            const m = item.idx;
            const c5 = item.bar;
            if (c5.close < activeSetup.firstTouchLow - SL_BUFFER) {
              activeSetup = null;
              break;
            }
            if (!activeSetup.chochConfirmed && c5.low < activeSetup.firstTouchLow) {
              activeSetup.firstTouchLow = c5.low;
            }
            const m5Check = m - M5_SWING_LB;
            if (!activeSetup.chochConfirmed && isSwingHigh(m5Candles, m5Check, M5_SWING_LB)) {
              activeSetup.chochLevel = m5Candles[m5Check].high;
            }
            if (!activeSetup.chochConfirmed && activeSetup.chochLevel !== null && c5.close > activeSetup.chochLevel) {
              activeSetup.chochConfirmed = true;
              activeSetup.chochHigh = c5.high;
              continue;
            }
            if (activeSetup.chochConfirmed) {
              if (c5.high > activeSetup.chochHigh) activeSetup.chochHigh = c5.high;
              const retestZoneTop = Math.max(
                activeSetup.dmzTop,
                activeSetup.firstTouchLow + (activeSetup.chochHigh - activeSetup.firstTouchLow) * 0.65
              );

              if (c5.low <= retestZoneTop && c5.low > activeSetup.firstTouchLow) {
                // ถ้าระยะเวลานี้มีแท่ง M1 จริง ให้เช็ก M1 รีเจคซ้ำๆ (>= 2 แท่ง M1) ร่วมกับ M5 ปิดเขียว
                let hasRepeatedReject = false;
                if (c5.time >= m1StartTime) {
                  const m1Rej = countM1RejectionsInWindow(m1Candles, c5.time - 10 * 60, c5.time + 5 * 60, activeSetup.firstTouchLow);
                  if (m1Rej >= 2) hasRepeatedReject = true;
                } else {
                  if (hasLowerWickReject(c5) || isDoji(c5)) activeSetup.retestRejCount += 1;
                  if (activeSetup.retestRejCount >= 1) hasRepeatedReject = true;
                }

                const isHigherLow = c5.low > activeSetup.firstTouchLow &&
                  (activeSetup.retestLow === null || c5.low >= activeSetup.retestLow - 0.15);
                if (activeSetup.retestLow === null || c5.low < activeSetup.retestLow) {
                  activeSetup.retestLow = c5.low;
                }

                if (c5.close > c5.open && isHigherLow && hasRepeatedReject) {
                  const entry = c5.close + SPREAD;
                  const { sl, tp, riskPoints } = buildSlTp(entry, activeSetup.firstTouchLow);
                  openTrade = {
                    side: 'BUY', lot: LOT_SIZE, entry, sl, tp,
                    riskPoints: Number(riskPoints.toFixed(2)), rr: RR_RATIO,
                    entryType: 'TREND_CHOCH_M1REJ_M5GREEN', bestZone: 'DMZ (CHoCH+M1/M5)',
                    entryTime: c5.time, dmzTop: activeSetup.dmzTop, dmzBottom: activeSetup.dmzBottom,
                    firstTouchLow: activeSetup.firstTouchLow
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

  // สถานะปัจจุบันของ EA เพื่อโชว์บนหน้าเว็บ
  let statusText = 'กำลังสแกนหา DMZ แข็งแกร่ง (โดจิ + แท่งเขียวพุ่งเต็มเนื้อ)';
  if (openTrade) {
    statusText = `กำลังถือออเดอร์ BUY @ ${openTrade.entry.toFixed(2)} (SL: ${openTrade.sl.toFixed(2)} | TP: ${openTrade.tp.toFixed(2)})`;
  } else if (activeSetup) {
    if (!activeSetup.touchedDmz) {
      statusText = `เกิด BOS แล้ว! รอกราฟย่อลงมาแตะ DMZ (${activeSetup.dmzBottom.toFixed(2)} - ${activeSetup.dmzTop.toFixed(2)})`;
    } else if (!activeSetup.chochConfirmed) {
      statusText = `แตะ DMZ แล้ว! กำลังเช็ก CHoCH บน M5 (ห้ามหลุด ${activeSetup.firstTouchLow.toFixed(2)})`;
    } else {
      statusText = `เกิด CHoCH แล้ว! รอเทสยกโลว์ + M1 รีเจคซ้ำๆ + M5 ปิดเขียว`;
    }
  } else if (candidateDmz) {
    statusText = `พบ DMZ (${candidateDmz.bottom.toFixed(2)} - ${candidateDmz.top.toFixed(2)}) กำลังรอเกิด BOS`;
  }

  const recentM15 = m15Candles.slice(-180).map(c => [c.time, c.open, c.high, c.low, c.close]);

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    symbol: SYMBOL,
    lastPrice: m15Candles[m15Candles.length - 1].close,
    statusText,
    balance,
    openTrade,
    activeSetup,
    candidateDmz,
    recentCandles: recentM15,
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
  const [m15, m5, m1] = await Promise.all([
    fetchKlines('15m', 600),
    fetchKlines('5m', 1000),
    fetchKlines('1m', 1000)
  ]);
  const data = simulateLive(m15, m5, m1);
  fs.writeFileSync('data.json', JSON.stringify(data, null, 2));
  console.log(`Updated live data.json (Pure Price Action M15+M5+M1) | Price: $${data.lastPrice} | Status: ${data.statusText}`);
})();
