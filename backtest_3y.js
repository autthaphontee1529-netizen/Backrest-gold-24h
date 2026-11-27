const fs = require('fs');

// ==================== CONFIG ====================
const SYMBOL = 'PAXGUSDT';
const INTERVAL = '15m';
const YEARS = 3; // แบ็กเทสต์ย้อนหลัง 3 ปี
const SPREAD = 0.40; // Spread จำลอง (0.40 = 40 จุด; ถ้าไม่อยากแก้ให้เป็น 0)
const INITIAL_BALANCE = 1000; // พอร์ตเริ่มต้น ($)
const RISK_PER_TRADE = 50; // เสี่ยงไม้ละ $50
const RR = 2.0; // Risk:Reward 1:2
const SWING_LOOKBACK = 3; // ระยะหา Swing High / Low
const MAX_SETUP_BARS = 80; // อายุของ Setup หลังเกิด BOS (แท่ง M15)
// ================================================

async function fetchKlinesChunk(startTime, endTime) {
  const url =
    `https://api.binance.com/api/v3/klines?` +
    `symbol=${SYMBOL}&interval=${INTERVAL}&startTime=${startTime}&endTime=${endTime}&limit=1000`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Binance API Error: ${res.status}`);
  const data = await res.json();
  return data.map((r) => ({
    time: Math.floor(r[0] / 1000),
    open: parseFloat(r[1]),
    high: parseFloat(r[2]),
    low: parseFloat(r[3]),
    close: parseFloat(r[4]),
  }));
}

async function fetchHistoricalCandles(years) {
  const nowMs = Date.now();
  const startMs = nowMs - years * 365 * 24 * 60 * 60 * 1000;
  let currentStart = startMs;
  const allCandles = [];
  let reqCount = 0;

  console.log(`กำลังดึงข้อมูล ${SYMBOL} (${INTERVAL} ย้อนหลัง ${years} ปี)...`);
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
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  // ลบแท่งซ้ำและเรียงเวลา
  const map = new Map();
  for (const c of allCandles) {
    map.set(c.time, c);
  }
  const sorted = Array.from(map.values()).sort((a, b) => a.time - b.time);
  console.log(`ดึงข้อมูลสำเร็จทั้งหมด ${sorted.length} แท่ง`);
  return sorted;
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

function isRejectionCandle(c, spzHigh) {
  if (c.close >= spzHigh) return false; // ห้ามปิดทะลุ SL
  const range = c.high - c.low;
  if (range <= 0) return false;
  const bodyTop = Math.max(c.open, c.close);
  const upperWick = c.high - bodyTop;
  const hasLongUpperWick = upperWick / range >= 0.4;
  const isBearishClose = c.close < c.open;
  return hasLongUpperWick || isBearishClose;
}

function runBacktest(candles) {
  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: candles[0].time, value: balance }];
  const monthlyMap = new Map();

  let lastSwingHigh = null;
  let lastSwingLow = null;
  let openTrade = null;
  let pendingSetup = null;

  function recordMonthly(exitTime, pnl) {
    const d = new Date(exitTime * 1000);
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const cur = monthlyMap.get(key) || { month: key, wins: 0, losses: 0, pnl: 0 };
    if (pnl >= 0) cur.wins += 1;
    else cur.losses += 1;
    cur.pnl += pnl;
    monthlyMap.set(key, cur);
  }

  for (let i = SWING_LOOKBACK * 2; i < candles.length; i++) {
    const c = candles[i];

    // อัปเดต Swing High / Low ที่ยืนยันแล้ว (หันหลัง SWING_LOOKBACK แท่ง)
    const checkIdx = i - SWING_LOOKBACK;
    if (isSwingHigh(candles, checkIdx, SWING_LOOKBACK)) {
      lastSwingHigh = { idx: checkIdx, price: candles[checkIdx].high, time: candles[checkIdx].time };
    }
    if (isSwingLow(candles, checkIdx, SWING_LOOKBACK)) {
      lastSwingLow = { idx: checkIdx, price: candles[checkIdx].low, time: candles[checkIdx].time };
    }

    // 1. เช็กออเดอร์ที่เปิดอยู่
    if (openTrade) {
      let exitPrice = null;
      let exitReason = null;

      // สำหรับ SELL: SL อยู่ด้านบน (+SPREAD เพื่อปิดฝั่ง ASK), TP อยู่ด้านล่าง
      if (c.high + SPREAD >= openTrade.sl) {
        exitPrice = openTrade.sl;
        exitReason = 'SL';
      } else if (c.low <= openTrade.tp) {
        exitPrice = openTrade.tp;
        exitReason = 'TP';
      }

      if (exitReason) {
        const isWin = exitReason === 'TP';
        const pnl = isWin ? RISK_PER_TRADE * RR : -RISK_PER_TRADE;
        balance += pnl;
        if (balance > peakBalance) peakBalance = balance;
        const ddPct = peakBalance > 0 ? ((peakBalance - balance) / peakBalance) * 100 : 0;
        if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

        trades.push({
          side: 'SELL',
          entry: openTrade.entry,
          sl: openTrade.sl,
          tp: openTrade.tp,
          entryTime: openTrade.entryTime,
          exitPrice,
          exitTime: c.time,
          exitReason,
          result: isWin ? 'WIN' : 'LOSS',
          pnl,
          balanceAfter: balance,
          lqLevel: openTrade.lqLevel,
          fvgBottom: openTrade.fvgBottom,
          fvgTop: openTrade.fvgTop,
          spzHigh: openTrade.spzHigh,
        });

        recordMonthly(c.time, pnl);
        equityCurve.push({ time: c.time, value: balance });
        openTrade = null;
      }
      continue;
    }

    // 2. เช็ก Pending Setup (BOS -> กวาด LQ -> และ Gap เหนือ LQ -> แท่ง Reject)
    if (pendingSetup) {
      pendingSetup.barsElapsed += 1;
      if (pendingSetup.barsElapsed > MAX_SETUP_BARS) {
        pendingSetup = null;
      } else {
        // ขั้นตอน A: รอราคากวาดสภาพคล่อง LQ ($$)
        if (!pendingSetup.sweptLq && c.high >= pendingSetup.lqLevel) {
          pendingSetup.sweptLq = true;
        }

        // ขั้นตอน B: ทำลาย LQ แล้ว และราคาแตะ Gap (fvgBottom) -> เช็กแท่งเทียน Reject
        if (
          pendingSetup.sweptLq &&
          c.high >= pendingSetup.fvgBottom &&
          isRejectionCandle(c, pendingSetup.spzHigh)
        ) {
          // ขาย SELL ที่ราคาปิดแท่ง Reject (หัก SPREAD)
          const entry = c.close - SPREAD;
          // SL เผื่อ SPREAD เหนือจุดสูงสุดโซน spzHigh
          const sl = pendingSetup.spzHigh + SPREAD;
          const riskDist = sl - entry;

          if (riskDist > 0.5) {
            const tp = entry - riskDist * RR;
            openTrade = {
              side: 'SELL',
              entry,
              sl,
              tp,
              entryTime: c.time,
              lqLevel: pendingSetup.lqLevel,
              fvgBottom: pendingSetup.fvgBottom,
              fvgTop: pendingSetup.fvgTop,
              spzHigh: pendingSetup.spzHigh,
            };
          }
          pendingSetup = null;
          continue;
        }
      }
    }

    // 3. มองหา Bearish BOS ใหม่ (ปิดแท่งต่ำกว่า Swing Low ล่าสุด)
    if (!pendingSetup && lastSwingLow && lastSwingHigh && lastSwingHigh.idx < i) {
      if (c.close < lastSwingLow.price && i > lastSwingLow.idx) {
        const spzHigh = lastSwingHigh.price;
        const fvgs = [];

        // หา Bearish FVG (Gap) ทั้งหมดในขาลงจาก spzHigh -> ปัจจุบัน
        for (let k = Math.max(lastSwingHigh.idx + 2, 2); k <= i; k++) {
          if (candles[k - 2].low > candles[k].high) {
            const fvgBottom = candles[k].high;
            const fvgTop = candles[k - 2].low;
            if (fvgBottom < spzHigh) {
              fvgs.push({ fvgBottom, fvgTop, idx: k });
            }
          }
        }

        if (fvgs.length > 0) {
          const chosenGap = fvgs[0];
          let lqLevel = null;

          // หา LQ ($$) ที่อยู่เหนือ Gap (Gap > LQ)
          for (let j = chosenGap.idx + 1; j < i; j++) {
            if (candles[j].high < chosenGap.fvgBottom && (lqLevel === null || candles[j].high > lqLevel)) {
              lqLevel = candles[j].high;
            }
          }

          if (lqLevel !== null && chosenGap.fvgBottom > lqLevel) {
            pendingSetup = {
              bosIdx: i,
              spzHigh,
              fvgBottom: chosenGap.fvgBottom,
              fvgTop: chosenGap.fvgTop,
              lqLevel,
              sweptLq: false,
              barsElapsed: 0,
            };
            // รีเซ็ต Swing Low เพื่อไม่ให้เกิด BOS ซ้ำที่เดิม
            lastSwingLow = null;
          }
        }
      }
    }
  }

  // สรุปสถิติ
  const wins = trades.filter((t) => t.result === 'WIN').length;
  const losses = trades.filter((t) => t.result === 'LOSS').length;
  const totalTrades = trades.length;
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const netProfit = balance - INITIAL_BALANCE;
  const grossProfit = trades.filter((t) => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99 : 0;
  const monthly = Array.from(monthlyMap.values()).sort((a, b) => a.month.localeCompare(b.month));

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    config: {
      symbol: SYMBOL,
      interval: INTERVAL,
      years: YEARS,
      spread: SPREAD,
      rr: RR,
      riskPerTrade: RISK_PER_TRADE,
    },
    candleCount: candles.length,
    startTime: candles[0].time,
    endTime: candles[candles.length - 1].time,
    balance,
    stats: {
      totalTrades,
      wins,
      losses,
      winRate,
      netProfit,
      profitFactor,
      maxDrawdownPct,
    },
    monthly,
    equityCurve,
    trades: trades.reverse(), // ใหม่สุดขึ้นก่อน
  };
}

(async () => {
  try {
    const candles = await fetchHistoricalCandles(YEARS);
    const result = runBacktest(candles);
    fs.writeFileSync('backtest_3y.json', JSON.stringify(result, null, 2));
    console.log('=== BACKTEST 3 YEARS COMPLETE ===');
    console.log(
      `Total Trades: ${result.stats.totalTrades} | Win Rate: ${result.stats.winRate.toFixed(1)}% | Net Profit: $${result.stats.netProfit.toFixed(2)}`
    );
  } catch (err) {
    console.error('Backtest Error:', err);
    process.exit(1);
  }
})();
