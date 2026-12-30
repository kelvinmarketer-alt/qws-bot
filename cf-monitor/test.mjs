// Kiểm tra logic Worker bằng dữ liệu giả, không gọi mạng: node cf-monitor/test.mjs
import assert from "node:assert/strict";
import { lineValueAt, tradingSec, fmtPrice, signed, viFixed, normSymbol, toMs, decideOffline, pendingAlerts, decidePriceAlerts, inDailyWindow, decideDaily, applyPatch, mt5Prices, run } from "./worker.js";

const MIN = 60000, now = Date.UTC(2026, 9, 20, 3, 0); // 10:00 giờ VN 20/10
assert.equal(fmtPrice(85000), "85.000"); assert.equal(fmtPrice(85000.5), "85.000,5"); assert.equal(fmtPrice(0.00001234), "0,00001234"); assert.equal(fmtPrice(1.5), "1,5");
assert.equal(signed(24.5, 2), "+24,50"); assert.equal(signed(-3.1, 2), "-3,10"); assert.equal(signed(0, 2), "0,00"); assert.equal(signed(-0.001, 2), "0,00"); assert.equal(viFixed(1234.5, 2), "1.234,50");
assert.equal(normSymbol("btc"), "BTCUSDT"); assert.equal(normSymbol("eth/usdt"), "ETHUSDT"); assert.equal(normSymbol("ETHBTC"), "ETHBTC");
assert.equal(toMs("2026-10-20T03:00:00Z"), now); assert.equal(toMs(now / 1000), now); assert.equal(toMs(null), null);

// 1) mất liên lạc
const d = decideOffline({ at: now - 9 * MIN }, {}, now);
assert.equal(d.kind, "offline"); assert.deepEqual(d.set, { offlineAlertAt: now, offlineSince: now - 9 * MIN }); assert.ok(d.body.includes("từ 09:51 (giờ VN)"), d.body);
assert.equal(decideOffline({ at: now - 9 * MIN }, { offlineAlertAt: now - MIN }, now), null);
assert.equal(decideOffline({ at: now - 7 * MIN }, {}, now), null);
const back = decideOffline({ at: now - 30000 }, { offlineAlertAt: now - 20 * MIN, offlineSince: now - 30 * MIN }, now);
assert.equal(back.kind, "online"); assert.ok(back.body.includes("từ 09:30"));
assert.equal(decideOffline({ at: now - 30000 }, { offlineAlertAt: now - 20 * MIN, onlineAlertAt: now - 10 * MIN }, now), null);
assert.ok(decideOffline({ at: now - 20 * 60 * MIN }, {}, now).body.includes("14:00 19/10"));

// 2) cảnh báo giá
const alerts = [
  { id: "a1", symbol: "BTCUSDT", market: "futures", op: ">=", price: 85000, note: "chốt lời" },
  { id: "a2", symbol: "ETHUSDT", market: "spot", op: "<=", price: 3000 },
  { id: "a3", symbol: "SOLUSDT", op: "<=", price: 100, firedAt: 1 }, { id: "a4", symbol: "XRP", op: "!=", price: 1 },
];
const pend = pendingAlerts(alerts); assert.deepEqual(pend.map((p) => p.key), ["a1", "a2"]);
const hits = decidePriceAlerts(pend, { "futures|BTCUSDT": [85123.4, false], "spot|ETHUSDT": [2999.5, false] }, now);
assert.equal(hits[0].title, "🔔 BTCUSDT ≥ 85.000"); assert.equal(hits[0].body, "chốt lời · Giá Futures hiện 85.123,4"); assert.equal(hits[1].url, "/coin?tab=market");

// 2b) cảnh báo theo đường vẽ (cùng số liệu với tests/lineAlerts.test.js bên app)
{
  const s = now / 1000, H = 3600;
  const line = { t1: s - 5 * H, p1: 100, t2: s + 5 * H, p2: 110 };
  assert.equal(lineValueAt(line, s), 105);
  assert.ok(Math.abs(lineValueAt({ ...line, p2: 200, log: true }, s) - Math.sqrt(100 * 200)) < 1e-9);
  assert.equal(tradingSec(Date.UTC(2026, 11, 13, 23) / 1000) - tradingSec(Date.UTC(2026, 11, 11, 21) / 1000), 2 * H);
  const mk = (extra) => ({ id: "l1", symbol: "BTCUSDT", market: "futures", op: ">=", price: 101, kind: "trend", edge: "", line, createdAt: now - 20 * MIN, ...extra });
  const hit = (a, got) => decidePriceAlerts(pendingAlerts([a]), { "futures|BTCUSDT": got }, now);
  assert.equal(hit(mk(), [104, false]).length, 0, "giá 104 chưa chạm đường đang ở 105 (dù đã vượt giá lúc đặt 101)");
  const h = hit(mk(), [105.5, false]);
  assert.equal(h[0].title, "🔔 BTCUSDT chạm đường xu hướng"); assert.equal(h[0].body, "Giá Futures hiện 105,5 · đường đang ở 105");
  assert.equal(hit(mk(), [104, false, [{ barAt: now - 5 * MIN, hi: 106, lo: 103 }]]).length, 1, "râu nến chạm rồi quay đầu vẫn báo");
  assert.equal(hit(mk({ createdAt: now - MIN }), [104, false, [{ barAt: now - 5 * MIN, hi: 106, lo: 103 }]]).length, 0, "nến mở trước khi đặt thì không tính");
  assert.equal(hit(mk({ line: { ...line, from: s + H } }), [200, false]).length, 0, "đường vẽ ở tương lai chưa canh");
  assert.equal(hit(mk({ line: { t1: "x" } }), [200, false]).length, 0, "đường hỏng không báo bừa");
  const [m2, n2] = applyPatch({ lineAlerts: [mk()], priceAlerts: [] }, {}, { l1: h[0].set });
  assert.equal(n2, 1); assert.equal(m2.lineAlerts[0].firedAt, now);
}

// 3) tổng kết ngày (22:05 VN)
const t22 = Date.UTC(2026, 9, 20, 15, 5);
assert.ok(inDailyWindow(t22)); assert.ok(!inDailyWindow(Date.UTC(2026, 9, 20, 17, 0))); assert.ok(!inDailyWindow(Date.UTC(2026, 9, 20, 14, 59)));
const vn = (h, m, day = 20) => Date.UTC(2026, 9, day, h, m) - 7 * 3600000;
const hist = { trades: [
  { coin: "BTCUSDT", pnl: 20, R: 1, exitAt: vn(0, 30), mode: "testnet" }, { coin: "ETH", pnl: -5.5, R: -0.5, exitAt: vn(9, 0), mode: "testnet" },
  { coin: "SOL", pnl: 10, R: 0.9, exitAt: vn(21, 0), mode: "testnet" }, { coin: "XRP", pnl: 99, R: 3, exitAt: vn(23, 30, 19), mode: "testnet" },
  { coin: "ADA", pnl: 50, R: 2, exitAt: vn(10, 0), mode: "live" }, { coin: "BTC", pnl: 1, R: 1, exitAt: vn(11, 0), mode: "testnet", setup: "TEST" },
] };
const dd = decideDaily(hist, { mode: "testnet", lastScan: { eq: 1234.5 } }, {}, t22);
assert.equal(dd.title, "📊 Bot hôm nay: 3 lệnh · 2 thắng · +24,50$ (+1,4R)"); assert.equal(dd.body, "Testnet · BTC +20,00$ · ETH -5,50$ · SOL +10,00$ · Vốn 1.234,50$");
assert.equal(decideDaily(hist, {}, { dailySummaryDate: "2026-10-20" }, t22), null);

// 4) gộp vào bản mới nhất
const latest = { config: { mode: "live" }, keys: { live: { key: "enc" } }, priceAlerts: [{ ...alerts[0] }, { id: "new", symbol: "SOL", op: ">=", price: 1 }] };
const [m, n] = applyPatch(latest, { offlineAlertAt: now }, { a1: hits[0].set });
assert.equal(n, 1); assert.deepEqual(m.keys, latest.keys); assert.equal(m.priceAlerts[0].firedAt, now); assert.equal(latest.priceAlerts[0].firedAt, undefined);

// 5) run() trọn vòng với API giả: báo mất liên lạc + cảnh báo giá, đọc lại trước khi ghi, nhịp tim
const db = { status: { at: now - 9 * MIN }, history: { trades: [] }, command: { config: { mode: "testnet" }, priceAlerts: [{ id: "a1", symbol: "BTCUSDT", op: ">=", price: 85000 }] } };
const pushed = [], writes = [];
const api = {
  readRows: async () => structuredClone(db),
  readCommand: async () => { db.command.priceAlerts.push({ id: "b2", symbol: "ETH", op: "<=", price: 1 }); return structuredClone(db.command); },
  writeCommand: async (_t, data) => { writes.push(data); db.command = data; },
  push: async (_t, _u, msg) => { pushed.push(msg.title); return true; },
};
const deps = { fetchPrices: async () => ({ "futures|BTCUSDT": [90000, false] }) };
await run(api, "tok", "uid", now, deps);
assert.deepEqual(pushed, ["⚠️ Bot giao dịch mất liên lạc", "🔔 BTCUSDT ≥ 85.000"]);
assert.equal(writes.length, 1); assert.equal(db.command.cfMonitorAt, now); assert.deepEqual(db.command.priceAlerts.map((a) => [a.id, a.firedAt ?? null]), [["a1", now], ["b2", null]]);
pushed.length = 0; writes.length = 0;
await run(api, "tok", "uid", now + 5 * MIN, deps); // không báo lặp, nhịp tim còn mới → không ghi
assert.deepEqual(pushed, []); assert.equal(writes.length, 0);
await run(api, "tok", "uid", now + 31 * MIN, deps); // quá 30 phút → ghi nhịp tim
assert.equal(writes.length, 1); assert.equal(db.command.cfMonitorAt, now + 31 * MIN);
// 6) cảnh báo Forex (MT5): mã giữ nguyên, giá từ mkq, nến M5 bắt cú chạm, không báo khi giá cũ / chợ đóng / alert tạo sau nến
{
  const T = 1_800_000_000_000, bar = T - 2 * MIN;
  const al = [
    { id: "f1", symbol: "xauusd", market: "mt5", op: ">=", price: 4125, createdAt: bar - 1000 },   // nến M5 chạm 4126 sau khi tạo → báo dù giá hiện 4122
    { id: "f2", symbol: "EURUSD", market: "mt5", op: "<=", price: 1.0800, createdAt: bar + 1000 }, // tạo SAU khi nến mở → chỉ xét giá hiện tại (1.0850) → chưa báo
    { id: "f3", symbol: "BTCUSD", market: "mt5", op: ">=", price: 1, createdAt: bar },            // mã không có trong mkq → bỏ qua
    { id: "c1", symbol: "BTC", market: "futures", op: ">=", price: 1 },
  ];
  const pf = pendingAlerts(al); assert.deepEqual(pf.map((p) => [p.symbol, p.market]), [["XAUUSD", "mt5"], ["EURUSD", "mt5"], ["BTCUSD", "mt5"], ["BTCUSDT", "futures"]]);
  const mk = { ts: T - 30000, live: true, q: { XAUUSD: { bid: 4122, f: { "5m": [bar / 1000, 4120, 4126, 4119, 4122, 10] } }, EURUSD: { bid: 1.085, f: { "5m": [bar / 1000, 1.0855, 1.0860, 1.0845, 1.085, 10] } } } };
  const pr = mt5Prices(pf, mk, T); assert.deepEqual(Object.keys(pr).sort(), ["mt5|EURUSD", "mt5|XAUUSD"]);
  const h = decidePriceAlerts(pf, pr, T); assert.deepEqual(h.map((x) => x.key), ["f1"]);
  assert.match(h[0].title, /XAUUSD ≥ 4\.125/); assert.equal(h[0].url, "/coin?tab=fxmarket"); assert.match(h[0].body, /Giá MT5 hiện 4\.122.*đã chạm 4\.126/); assert.equal(h[0].set.firedPrice, 4126);
  assert.deepEqual(mt5Prices(pf, { ...mk, ts: T - 11 * MIN }, T), {}, "cầu nối ngừng gửi → không có giá");
  assert.deepEqual(mt5Prices(pf, { ...mk, live: false }, T), {}, "chợ đóng cửa → không báo bằng giá cũ");
  assert.deepEqual(mt5Prices(pf, null, T), {});
}
console.log("test OK");

// 13/11: nhắc việc trước giờ (giờ VN) khi app tắt
{
  const { decideTaskReminders, taskStartMs, remindKey } = await import("./worker.js");
  const n0 = Date.UTC(2026, 10, 13, 1, 52); // 08:52 giờ VN 13/11
  assert.equal(taskStartMs({ date: "2026-11-13", time: "09:00" }), Date.UTC(2026, 10, 13, 2, 0));
  const tasks = [
    { id: "t1", title: "Họp giao ban", date: "2026-11-13", time: "09:00", remind: 10 },
    { id: "t2", title: "Xong rồi", date: "2026-11-13", time: "09:00", remind: 10, status: "done" },
    { id: "t3", title: "Chưa tới", date: "2026-11-13", time: "10:00", remind: 30 },
    { id: "t4", title: "Không nhắc", date: "2026-11-13", time: "09:00" },
    { id: "t5", title: "Quá giờ", date: "2026-11-13", time: "08:50", remind: 60 },
  ];
  const h = decideTaskReminders(tasks, n0, []);
  assert.deepEqual(h.map((x) => x.tag), ["task-t1"]);
  assert.equal(h[0].title, "⏰ 09:00 · Họp giao ban"); assert.equal(h[0].body, "Còn 8 phút nữa");
  assert.equal(decideTaskReminders(tasks, n0, [remindKey(tasks[0])]).length, 0);
  assert.equal(decideTaskReminders(null, n0, null).length, 0);
  console.log("nhắc việc OK");
}

// 22/11: canh EA MT5 (qws_mt5_bot.status)
{
  const { decideMt5, mt5Problem, fxClosed } = await import("./worker.js");
  const T = Date.UTC(2026, 10, 24, 3, 0); // 10:00 giờ VN thứ Ba 24/11
  const ok = { ts: T - 20000, online: true, connected: true, algo: true, eaTrade: true, eaAgeS: 8, ea: { ea: "Victor V5" } };
  assert.equal(mt5Problem(ok, T), null); assert.equal(decideMt5(ok, {}, T), null); assert.equal(decideMt5(null, {}, T), null);
  // cầu nối im 12 phút → báo ngay, 1 lần
  const s1 = decideMt5({ ...ok, ts: T - 12 * MIN }, {}, T);
  assert.equal(s1.title, "⚠️ Victor V5 MT5 mất liên lạc"); assert.match(s1.body, /từ 09:48 \(giờ VN\)/); assert.equal(s1.url, "/coin?tab=forex");
  assert.deepEqual(s1.set.mt5Bad, { code: "silent", at: T - 12 * MIN, alerted: T });
  assert.equal(decideMt5({ ...ok, ts: T - 17 * MIN }, { mt5Bad: s1.set.mt5Bad }, T + 5 * MIN), null, "không báo lặp");
  // hồi lại → báo hoạt động lại + xoá trạng thái
  const r1 = decideMt5({ ...ok, ts: T + 9 * MIN }, { mt5Bad: s1.set.mt5Bad }, T + 10 * MIN);
  assert.equal(r1.title, "✅ Victor V5 MT5 hoạt động lại"); assert.deepEqual(r1.set, { mt5Bad: null }); assert.match(r1.body, /sau sự cố từ 09:48/);
  // Algo tắt: lần đầu chỉ ghi nhận, ≥ 10 phút mới báo
  const a1 = decideMt5({ ...ok, algo: false }, {}, T);
  assert.equal(a1.kind, "pending"); assert.equal(a1.title, undefined); assert.deepEqual(a1.set.mt5Bad, { code: "algo", at: T, alerted: null });
  assert.equal(decideMt5({ ...ok, algo: false }, { mt5Bad: a1.set.mt5Bad }, T + 5 * MIN), null);
  const a2 = decideMt5({ ...ok, ts: T + 10 * MIN - 20000, algo: false }, { mt5Bad: a1.set.mt5Bad }, T + 10 * MIN);
  assert.equal(a2.title, "⚠️ Victor V5 MT5 có vấn đề"); assert.match(a2.body, /Algo Trading/);
  // lỗi thoáng qua (chưa báo) hết → xoá im lặng, không gửi thông báo
  const c1 = decideMt5(ok, { mt5Bad: a1.set.mt5Bad }, T + 5 * MIN); assert.equal(c1.kind, "clear"); assert.equal(c1.title, undefined);
  // các lỗi khác
  assert.equal(mt5Problem({ ...ok, online: false, reason: "MT5 không chạy trên máy bàn" }, T).code, "mt5off");
  assert.equal(mt5Problem({ ...ok, eaAgeS: 900 }, T).code, "ea"); assert.equal(mt5Problem({ ...ok, eaAgeS: null }, T).code, "ea");
  assert.equal(mt5Problem({ ...ok, eaTrade: false }, T).code, "eatrade");
  assert.equal(mt5Problem({ ...ok, connected: false }, T).code, "conn");
  // cuối tuần chợ đóng: mất kết nối sàn không báo, nhưng cầu nối im vẫn báo
  const sun = Date.UTC(2026, 10, 22, 3, 0); assert.ok(fxClosed(sun)); assert.ok(!fxClosed(T)); assert.ok(fxClosed(Date.UTC(2026, 10, 21, 0, 0))); assert.ok(!fxClosed(Date.UTC(2026, 10, 23, 0, 0)));
  assert.equal(mt5Problem({ ...ok, ts: sun - 20000, connected: false }, sun), null);
  assert.equal(mt5Problem({ ...ok, ts: sun - 20 * MIN }, sun).code, "silent");
  // run(): đọc status MT5, gửi thông báo, ghi mt5Bad vào command
  const db2 = { status: { at: T - 30000 }, history: { trades: [] }, command: { cfMonitorAt: T - MIN } };
  const pushed2 = [], writes2 = [];
  let mst = { ...ok, ts: T - 15 * MIN };
  const api2 = {
    readRows: async () => structuredClone(db2), readCommand: async () => structuredClone(db2.command),
    writeCommand: async (_t, data) => { writes2.push(data); db2.command = data; },
    push: async (_t, _u, msg) => { pushed2.push(msg.title); return true; }, readMt5Status: async () => mst,
  };
  await run(api2, "tok", "uid", T, { fetchPrices: async () => ({}) });
  assert.deepEqual(pushed2, ["⚠️ Victor V5 MT5 mất liên lạc"]); assert.equal(db2.command.mt5Bad.code, "silent");
  await run(api2, "tok", "uid", T + 5 * MIN, { fetchPrices: async () => ({}) });
  assert.equal(pushed2.length, 1, "không báo lặp");
  mst = { ...ok, ts: T + 10 * MIN - 5000 };
  await run(api2, "tok", "uid", T + 10 * MIN, { fetchPrices: async () => ({}) });
  assert.deepEqual(pushed2.filter((t) => t.includes("MT5")), ["⚠️ Victor V5 MT5 mất liên lạc", "✅ Victor V5 MT5 hoạt động lại"]); assert.equal(db2.command.mt5Bad, null);
  console.log("canh MT5 OK");
}
