const fs = require('fs');

// ==================== CONFIG ====================
const SYMBOL = 'PAXGUSDT';
const INTERVAL = '15m';
const LIMIT = 500;
const SPREAD = 0.40; // Spread จำลอง (0.40 = 40 จุด)
const INITIAL_BALANCE = 1000;
const RISK_PER_TRADE = 50;
const RR = 2.0;
const SWING_LOOKBACK = 3;
const MAX_SETUP_BARS = 80;
// ================================================

async function fetchCandles() {
  const url = `https://api.binance.com/api/v3/klines?symbol=${SYMBOL}&interval=${INTERVAL}&limit=${LIMIT}`;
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
  if (c.close >= spzHigh) return false;
  const range = c.high - c.low;
  if (range <= 0) return false;
  const bodyTop = Math.max(c.open, c.close);
  const upperWick = c.high - bodyTop;
  const hasLongUpperWick = upperWick / range >= 0.4;
  const isBearishClose = c.close < c.open;
  return hasLongUpperWick || isBearishClose;
}

function simulate(candles) {
  let balance = INITIAL_BALANCE;
  let peakBalance = INITIAL_BALANCE;
  let maxDrawdownPct = 0;

  const trades = [];
  const equityCurve = [{ time: candles[0].time, value: balance }];

  let lastSwingHigh = null;
  let lastSwingLow = null;
  let openTrade = null;
  let pendingSetup = null;

  for (let i = SWING_LOOKBACK * 2; i < candles.length; i++) {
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
        });

        equityCurve.push({ time: c.time, value: balance });
        openTrade = null;
      }
      continue;
    }

    if (pendingSetup) {
      pendingSetup.barsElapsed += 1;
      if (pendingSetup.barsElapsed > MAX_SETUP_BARS) {
        pendingSetup = null;
      } else {
        if (!pendingSetup.sweptLq && c.high >= pendingSetup.lqLevel) {
          pendingSetup.sweptLq = true;
        }
        if (
          pendingSetup.sweptLq &&
          c.high >= pendingSetup.fvgBottom &&
          isRejectionCandle(c, pendingSetup.spzHigh)
        ) {
          const entry = c.close - SPREAD;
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

    if (!pendingSetup && lastSwingLow && lastSwingHigh && lastSwingHigh.idx < i) {
      if (c.close < lastSwingLow.price && i > lastSwingLow.idx) {
        const spzHigh = lastSwingHigh.price;
        const fvgs = [];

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
            lastSwingLow = null;
          }
        }
      }
    }
  }

  const wins = trades.filter((t) => t.result === 'WIN').length;
  const losses = trades.filter((t) => t.result === 'LOSS').length;
  const totalTrades = trades.length;
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const netProfit = balance - INITIAL_BALANCE;
  const grossProfit = trades.filter((t) => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99 : 0;

  return {
    updatedAt: Math.floor(Date.now() / 1000),
    config: {
      symbol: SYMBOL,
      interval: INTERVAL,
      spread: SPREAD,
      rr: RR,
      riskPerTrade: RISK_PER_TRADE,
    },
    lastPrice: candles[candles.length - 1].close,
    balance,
    openTrade,
    pendingSetup,
    stats: {
      totalTrades,
      wins,
      losses,
      winRate,
      netProfit,
      profitFactor,
      maxDrawdownPct,
    },
    equityCurve,
    trades: trades.reverse(),
  };
}

(async () => {
  try {
    const candles = await fetchCandles();
    const data = simulate(candles);
    fs.writeFileSync('data.json', JSON.stringify(data, null, 2));
    console.log(`Updated data.json | Trades: ${data.stats.totalTrades} | Balance: $${data.balance.toFixed(2)}`);
  } catch (err) {
    console.error('Bot Error:', err);
    process.exit(1);
  }
})();
