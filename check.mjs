// Offline protocol regression: node check.mjs. No dependencies or market-performance claims.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const symbols = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const capital = '10000000000';
const hello = {
  type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '35136015',
  symbols: symbols.map(symbol => ({ symbol, mint: symbol, price_scale: 6, qty_scale: 6 })),
  capital: { quote: 'USDC', quote_scale: 6, quote_units: capital }, bar_interval: '1h',
  first_close_ms: 1793235600000, latency_bars: 1, warmup_bars: 30,
  caps: { max_open_positions: 2, max_orders_per_bar: 2, max_weight_bps: 4000, shorts: false, leverage: false },
  fees: { fee_bps: 25, slippage_bps: 10, min_notional_quote_units: '1000000' },
};
const empty = { cash_quote_units: capital, positions: [], equity_quote_units: capital };
function run(rotation = false) {
  const messages = [hello];
  for (let seq = 0; seq < 42; seq++) {
    const bars = symbols.map((symbol, i) => {
      const rate = rotation ? 0.004 + i * 0.0005 : symbol === 'SOL' ? 0.008 : -0.002;
      const price = String(Math.round((100 + i) * Math.exp(rate * seq) * 1e6));
      return { symbol, t: hello.first_close_ms + seq * 3600000, o: price, h: price, l: price,
        c: price, v: null, o_depth: ['1000000000000000'], c_depth: ['1000000000000000'] };
    });
    // Prescribed account snapshots isolate settlement from broker modelling.
    let account = empty;
    if (rotation && seq === 32) {
      const qty = 9000000000n * 1000000n / BigInt(bars[4].c);
      account = { cash_quote_units: '1000000000', equity_quote_units: capital,
        positions: [{ symbol: 'SOL', qty: String(qty), cost_quote_units: '9000000000' }] };
    }
    messages.push({ type: 'batch', seq, t: bars[0].t, bars, fills: [], account });
  }
  messages.push({ type: 'done', seq: 42, reason: 'end_of_data', account: empty });
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./main.ts', import.meta.url))],
    { input: messages.map(m => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 42);
  for (const [seq, reply] of replies.entries()) {
    assert.equal(reply.type, 'reply');
    assert.equal(reply.seq, seq);
    assert(reply.orders.length <= 2);
    assert.equal(new Set(reply.orders.map(o => o.symbol)).size, reply.orders.length);
    if (seq < 30) assert.deepEqual(reply.orders, []);
    for (const order of reply.orders) {
      assert(symbols.includes(order.symbol));
      assert(BigInt(order.side === 'buy' ? order.notional_quote_units : order.qty) > 0n);
    }
  }
  return { stdout: result.stdout, replies };
}
const a = run(), b = run();
assert.equal(a.stdout, b.stdout);
assert(a.replies.some(r => r.orders.some(o => o.side === 'buy' && o.symbol === 'SOL')));
const rotation = run(true).replies;
assert(rotation[32].orders.length > 0);
assert(rotation[32].orders.every(o => o.side === 'sell'));
assert(rotation[33].orders.some(o => o.side === 'buy'));
console.log('PASS warmup silence; deterministic twice; trending SOL buy; order caps; sell-first settlement');
