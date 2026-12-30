// QWS monitor trên Cloudflare Worker (cron 5 phút/lần, chạy đúng giờ — GitHub Actions hay trễ hàng giờ).
// Cùng logic monitor.py: 1) mất liên lạc / hoạt động lại · 2) cảnh báo giá · 3) tổng kết ngày từ 22:00 giờ VN · 4) nhắc việc trước giờ (13/11).
// 22/11: 1b) canh EA MT5 (bảng qws_mt5_bot) — chỉ có ở Worker, monitor.py dự phòng chưa có.
// Ghi 'command': đọc lại bản MỚI NHẤT ngay trước khi ghi, chỉ sửa trường của monitor (không mất keys/config/cảnh báo app vừa thêm).
// Nhịp tim: ghi command.cfMonitorAt ≥ 30 phút/lần → monitor.py trên GitHub thấy Worker còn sống thì nhường (không báo trùng).
// Secret (đặt bằng `wrangler secret put`): QWS_EMAIL, QWS_PASSWORD. URL + anon key là khoá công khai.

export const SUPABASE_URL = "https://dbfffwtnxhytcoczhxhf.supabase.co";
export const ANON = "sb_publishable_TaKPhmv9_ig8Z7rl-PZupw_AnzYwFQo";
const TABLE = "qws_live_bot";
const MIN = 60000;
export const OFFLINE_MS = 8 * MIN;
export const HEARTBEAT_MS = 30 * MIN;
const DAILY_UTC_H = 15, DAILY_WINDOW_MIN = 120; // 15:00 UTC = 22:00 giờ VN; gửi ở lượt đầu tiên trong 15:00–16:59 UTC
const VN = 7 * 3600000;
const URL_LIVE = "/coin?tab=live", URL_MARKET = "/coin?tab=market", URL_FX = "/coin?tab=fxmarket";
const MT5_TABLE = "qws_mt5_bot", MT5_FRESH_MS = 10 * MIN; // giá Forex chỉ tin khi cầu nối MT5 gửi trong 10 phút gần nhất
const SPOT_HOSTS = ["https://api.binance.com", "https://data-api.binance.vision"];
const FUT_HOST = "https://fapi.binance.com";

// ---------- tiện ích ----------
export function toMs(v) {
  if (v == null || typeof v === "boolean") return null;
  if (typeof v === "string") { const n = Number(v); if (v.trim() !== "" && isFinite(n)) v = n; else { const t = Date.parse(v); return isFinite(t) ? t : null; } }
  if (typeof v !== "number" || !(v > 0)) return null;
  return v < 1e11 ? v * 1000 : v; // lỡ ghi giây
}
const vnParts = (ms) => { const d = new Date(ms + VN); return { day: d.toISOString().slice(0, 10), hm: d.toISOString().slice(11, 16), dm: `${d.toISOString().slice(8, 10)}/${d.toISOString().slice(5, 7)}` }; };
export const hhmm = (ms, now) => { const a = vnParts(ms); return a.hm + (a.day === vnParts(now).day ? "" : ` ${a.dm}`); };
export function viFixed(x, dec) {
  let v = Number(Number(x).toFixed(dec)); if (Object.is(v, -0) || v === 0) v = 0;
  const [i, f] = Math.abs(v).toFixed(dec).split(".");
  return (v < 0 ? "-" : "") + i.replace(/\B(?=(\d{3})+(?!\d))/g, ".") + (f ? `,${f}` : "");
}
export function fmtPrice(p) {
  const a = Math.abs(Number(p)), dec = a >= 1000 ? 2 : a >= 1 ? 4 : a >= 0.01 ? 6 : 10;
  let s = viFixed(p, dec); if (s.includes(",")) s = s.replace(/0+$/, "").replace(/,$/, "");
  return s;
}
export const signed = (x, dec) => { const s = viFixed(x, dec); return s.startsWith("-") || Number(Number(x).toFixed(dec)) === 0 ? s : `+${s}`; };
const num = (x) => { const v = Number(x); return x == null || x === "" || !isFinite(v) ? null : v; };

// ---------- 1) mất liên lạc ----------
export function decideOffline(status, cmd, now) {
  const at = toMs(status?.at); if (!at) return null;
  const off = toMs(cmd.offlineAlertAt), on = toMs(cmd.onlineAlertAt);
  if (now - at > OFFLINE_MS) {
    if (!off || off < at) return { kind: "offline", tag: "live-status", url: URL_LIVE, title: "⚠️ Bot giao dịch mất liên lạc",
      body: `Không nhận tín hiệu từ máy bàn từ ${hhmm(at, now)} (giờ VN) — kiểm tra điện/mạng/máy. Lệnh đang mở vẫn có SL/TP trên sàn.`,
      set: { offlineAlertAt: now, offlineSince: at } };
    return null;
  }
  if (off && at > off && (!on || on < off)) {
    const since = toMs(cmd.offlineSince);
    return { kind: "online", tag: "live-status", url: URL_LIVE, title: "✅ Bot hoạt động lại",
      body: `Máy bàn đã gửi tín hiệu lại lúc ${hhmm(at, now)} (giờ VN)${since ? ` sau khi mất liên lạc từ ${hhmm(since, now)}` : ""}. Kiểm tra lệnh đang mở trong app.`,
      set: { onlineAlertAt: now } };
  }
  return null;
}

// ---------- 1b) EA MT5 (22/11/2026) ----------
// Đọc qws_mt5_bot.status (cầu nối mt5_bridge.py ghi ~30 giây/lần, kể cả cuối tuần). Báo khi: cầu nối im > 10 phút · MT5 không chạy ·
// Algo Trading / quyền EA tắt · EA không ghi trạng thái > 10 phút · MT5 mất kết nối sàn (bỏ qua lúc chợ Forex đóng cuối tuần).
// Lỗi không phải "im lặng" phải kéo dài ≥ 10 phút mới báo (tránh báo nhầm lúc khởi động lại MT5). Trạng thái chống báo trùng: command.mt5Bad.
export const MT5_SILENT_MS = 10 * MIN, MT5_GRACE_MS = 10 * MIN;
const URL_MT5 = "/coin?tab=forex";
// Chợ Forex đóng: từ 05:00 thứ Bảy tới 05:00 thứ Hai giờ VN
export function fxClosed(now) { const d = new Date(now + VN), wd = d.getUTCDay(), h = d.getUTCHours(); return (wd === 6 && h >= 5) || wd === 0 || (wd === 1 && h < 5); }
export function mt5Problem(st, now) {
  const ts = toMs(st?.ts); if (!ts) return null;
  if (now - ts > MT5_SILENT_MS) return { code: "silent", since: ts };
  if (st.online === false) return { code: "mt5off", text: st.reason || "MT5 không chạy trên máy bàn" };
  if (st.algo === false) return { code: "algo", text: "Algo Trading trong MT5 đang TẮT — EA không vào lệnh được" };
  if (st.eaTrade === false) return { code: "eatrade", text: "Tài khoản không cho EA giao dịch (quyền EA tắt)" };
  const age = num(st.eaAgeS);
  if (age == null || age > MT5_SILENT_MS / 1000) return { code: "ea", text: `EA không ghi trạng thái ${age == null ? "" : `${Math.round(age / 60)} phút `}— EA có thể đã bị gỡ khỏi chart hoặc bị lỗi` };
  if (st.connected === false && !fxClosed(now)) return { code: "conn", text: "MT5 mất kết nối máy chủ sàn" };
  return null;
}
export function decideMt5(st, cmd, now) {
  if (!st) return null;
  const p = mt5Problem(st, now), b = cmd.mt5Bad && typeof cmd.mt5Bad === "object" ? cmd.mt5Bad : null, ea = st.ea?.ea || "EA";
  if (!p) {
    if (!b) return null;
    const ts = toMs(st.ts) || now;
    return b.alerted
      ? { kind: "online", tag: "mt5-status", url: URL_MT5, title: `✅ ${ea} MT5 hoạt động lại`, body: `Cầu nối và EA báo bình thường lúc ${hhmm(ts, now)} (giờ VN), sau sự cố từ ${hhmm(b.at, now)}. Kiểm tra lệnh trong app.`, set: { mt5Bad: null } }
      : { kind: "clear", set: { mt5Bad: null } }; // lỗi thoáng qua, chưa báo → xoá im lặng
  }
  const state = b && b.code === p.code ? { ...b } : { code: p.code, at: p.since || now, alerted: null };
  if (!state.alerted && now - state.at >= (p.code === "silent" ? 0 : MT5_GRACE_MS)) {
    state.alerted = now;
    const body = p.code === "silent"
      ? `Cầu nối MT5 không gửi tín hiệu từ ${hhmm(p.since, now)} (giờ VN) — máy bàn tắt/mất mạng hoặc cầu nối dừng. Lệnh đang mở vẫn có SL/TP trên sàn.`
      : `${p.text} (từ ${hhmm(state.at, now)} giờ VN). Kiểm tra MT5 trên máy bàn.`;
    return { kind: "offline", tag: "mt5-status", url: URL_MT5, title: p.code === "silent" ? `⚠️ ${ea} MT5 mất liên lạc` : `⚠️ ${ea} MT5 có vấn đề`, body, set: { mt5Bad: state } };
  }
  return JSON.stringify(state) === JSON.stringify(b) ? null : { kind: "pending", set: { mt5Bad: state } };
}

// ---------- 2) cảnh báo giá ----------
const OPS = { ">=": ">=", "≥": ">=", ">": ">=", "<=": "<=", "≤": "<=", "<": "<=" };
export function normSymbol(s) {
  s = String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s && !/(USDT|USDC|FDUSD|BUSD|TUSD)$/.test(s) && !(s.length > 4 && /(BTC|ETH|BNB)$/.test(s))) s += "USDT";
  return s;
}
export const alertKey = (a) => String(a.id || `${a.symbol}|${a.market}|${a.op}|${a.price}|${a.createdAt}`);
// Cảnh báo theo đường vẽ (30/12): command.lineAlerts. Công thức PHẢI giống quang-workspace/src/lib/lineAlerts.js
const WEEK = 604800, OFF = 172800, ANCHOR = 165600; // Forex nghỉ thứ Sáu 22:00 UTC → Chủ nhật 22:00 UTC
export function tradingSec(t) { const u = t - ANCHOR, w = Math.floor(u / WEEK); return t - (w * OFF + Math.min(u - w * WEEK, OFF)); }
export function lineValueAt(line, t) {
  const { t1, p1, t2, p2, log, wk } = line;
  if (p1 === p2) return p1;
  const x = wk ? tradingSec : (v) => v, span = x(t2) - x(t1);
  if (!span) return p1;
  const k = (x(t) - x(t1)) / span;
  return log && p1 > 0 && p2 > 0 ? Math.exp(Math.log(p1) + k * (Math.log(p2) - Math.log(p1))) : p1 + k * (p2 - p1);
}
const LINE_NAME = { hline: "đường ngang", hray: "tia ngang", trend: "đường xu hướng", ray: "tia", xline: "đường kéo dài", channel: "kênh", rect: "vùng giá" };
const EDGE_NAME = { a: "cạnh gốc", b: "cạnh song song", top: "mép trên", bottom: "mép dưới" };
export const lineName = (a) => `${LINE_NAME[a.kind] || "đường vẽ"}${a.edge ? ` (${EDGE_NAME[a.edge]})` : ""}`;

export function pendingAlerts(alerts) {
  const out = [];
  for (const a of Array.isArray(alerts) ? alerts : []) {
    if (!a || typeof a !== "object" || a.firedAt) continue;
    const mt5 = a.market === "mt5"; // 09/11: cảnh báo Forex/CFD từ tab Thị trường Forex — mã giữ nguyên (XAUUSD), giá lấy từ cầu nối MT5
    const op = OPS[String(a.op ?? "").trim()], target = num(a.price), symbol = mt5 ? String(a.symbol || "").toUpperCase().replace(/[^A-Z0-9]/g, "") : normSymbol(a.symbol);
    if (!op || target == null || target <= 0 || !symbol) continue;
    const l = a.line, line = l && [l.t1, l.p1, l.t2, l.p2].every((v) => typeof v === "number" && isFinite(v)) ? l : null;
    if (l && !line) continue; // đường hỏng dữ liệu → không báo bừa theo giá lúc đặt
    out.push({ key: alertKey(a), a, op, target, symbol, market: mt5 ? "mt5" : a.market === "spot" ? "spot" : "futures", ...(line ? { line } : {}) });
  }
  return out;
}
export function decidePriceAlerts(pend, prices, now) {
  const hits = [];
  for (const p of pend) {
    const got = prices[`${p.market}|${p.symbol}`]; if (!got) continue;
    const [price, approx, ex] = got;
    if (p.line?.from && now / 1000 < p.line.from) continue; // đường vẽ ở vùng tương lai: chưa tới lúc canh
    const target = p.line ? lineValueAt(p.line, now / 1000) : p.target;
    if (!(target > 0)) continue;
    // Nến M5 cho biết giá có CHẠM mức trong vài phút qua dù giá hiện đã quay lại (Forex: mọi cảnh báo; coin: chỉ cảnh báo theo đường).
    // Chỉ tính nến mở SAU khi cảnh báo được tạo / được kéo
    const made = toMs(p.a.createdAt), bars = (p.market === "mt5" || p.line) && made ? [].concat(ex || []).filter((b) => made <= b.barAt) : [];
    const seen = p.op === ">=" ? Math.max(price, ...bars.map((b) => b.hi)) : Math.min(price, ...bars.map((b) => b.lo));
    if (!(p.op === ">=" ? seen >= target : seen <= target)) continue;
    const note = String(p.a.note || "").trim(), cur = p.market === "mt5" ? `Giá MT5 hiện ${fmtPrice(price)}${seen !== price ? ` (đã chạm ${fmtPrice(seen)} trong 5 phút qua)` : ""}` : `Giá ${p.market === "spot" ? "Spot" : "Futures"} hiện ${fmtPrice(price)}${approx ? " (tham chiếu giá spot)" : ""}`;
    const what = p.line ? `chạm ${lineName(p.a)}` : `${p.op === ">=" ? "≥" : "≤"} ${fmtPrice(p.target)}`;
    const text = p.line ? `${cur} · đường đang ở ${fmtPrice(target)}` : cur;
    hits.push({ key: p.key, tag: `price-${p.key}`.slice(0, 64), url: p.market === "mt5" ? URL_FX : URL_MARKET, title: `🔔 ${p.symbol} ${what}`, body: note ? `${note} · ${text}` : text, set: { firedAt: now, firedPrice: seen } });
  }
  return hits;
}
// Giá Forex từ dòng mkq của cầu nối MT5 (bid + nến M5 đang chạy). Cầu nối ngừng gửi / chợ đóng cửa → không có giá → không báo nhầm.
export function mt5Prices(pend, mkq, now) {
  const out = {}, ts = toMs(mkq?.ts);
  if (!mkq || !ts || now - ts > MT5_FRESH_MS || mkq.live === false) return out;
  for (const p of pend) {
    if (p.market !== "mt5") continue;
    const q = mkq.q?.[p.symbol], bid = num(q?.bid); if (bid == null) continue;
    const f = q.f?.["5m"], ex = Array.isArray(f) && f.length >= 5 ? { barAt: Number(f[0]) * 1000, hi: num(f[2]) ?? bid, lo: num(f[3]) ?? bid } : null;
    out[`mt5|${p.symbol}`] = [bid, false, ex];
  }
  return out;
}
const getJson = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(15000) }); if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; } return r.json(); };
async function spotPrices(symbols) {
  const syms = [...new Set(symbols)].sort(), out = {}; if (!syms.length) return out;
  for (const host of SPOT_HOSTS) {
    const base = `${host}/api/v3/ticker/price`;
    try {
      const j = syms.length === 1 ? [await getJson(`${base}?symbol=${encodeURIComponent(syms[0])}`)] : await getJson(`${base}?symbols=${encodeURIComponent(JSON.stringify(syms))}`);
      for (const x of j) out[x.symbol] = Number(x.price); return out;
    } catch (e) {
      if (e.status === 400) { if (syms.length > 1) for (const s of syms) { try { out[s] = Number((await getJson(`${base}?symbol=${encodeURIComponent(s)}`)).price); } catch { /* mã không tồn tại */ } } return out; }
    }
  }
  return out;
}
const spotRef = (f) => { const m = /^(1000000|1000)([A-Z].*)$/.exec(f); return m ? [m[2], Number(m[1])] : [f, 1]; };
async function futuresPrices(symbols) {
  const want = [...new Set(symbols)].sort(), out = {}; if (!want.length) return out;
  try {
    const base = `${FUT_HOST}/fapi/v1/ticker/price`;
    const j = want.length === 1 ? [await getJson(`${base}?symbol=${encodeURIComponent(want[0])}`)] : await getJson(base);
    for (const x of j) if (want.includes(x.symbol)) out[x.symbol] = [Number(x.price), false];
    return out;
  } catch (e) { if (e.status === 400 && want.length === 1) return out; } // fapi chặn IP → dùng giá spot tham chiếu
  const refs = Object.fromEntries(want.map((s) => [s, spotRef(s)])), sp = await spotPrices(Object.values(refs).map((r) => r[0]));
  for (const [s, [r, k]] of Object.entries(refs)) if (sp[r] != null) out[s] = [sp[r] * k, true];
  return out;
}
// 2 nến M5 gần nhất cho cảnh báo theo đường (bắt cú chạm rồi quay đầu). Lỗi / bị chặn → bỏ qua, vẫn so giá hiện tại
async function recentBars(market, symbol) {
  for (const base of market === "spot" ? SPOT_HOSTS.map((h) => `${h}/api/v3`) : [`${FUT_HOST}/fapi/v1`]) {
    try { return (await getJson(`${base}/klines?symbol=${encodeURIComponent(symbol)}&interval=5m&limit=2`)).map((k) => ({ barAt: Number(k[0]), hi: Number(k[2]), lo: Number(k[3]) })); } catch { /* thử nguồn sau */ }
  }
  return null;
}
async function fetchPrices(pend) {
  const out = {};
  for (const [s, v] of Object.entries(await futuresPrices(pend.filter((p) => p.market === "futures").map((p) => p.symbol)))) out[`futures|${s}`] = v;
  for (const [s, v] of Object.entries(await spotPrices(pend.filter((p) => p.market === "spot").map((p) => p.symbol)))) out[`spot|${s}`] = [v, false];
  for (const k of new Set(pend.filter((p) => p.line && p.market !== "mt5").map((p) => `${p.market}|${p.symbol}`))) if (out[k]) out[k] = [out[k][0], out[k][1], await recentBars(...k.split("|"))];
  return out;
}

// ---------- 3) tổng kết ngày ----------
export function inDailyWindow(now) { const d = new Date(now), start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), DAILY_UTC_H); return now >= start && now < start + DAILY_WINDOW_MIN * MIN; }
export function decideDaily(history, status, cmd, now) {
  if (!inDailyWindow(now)) return null;
  const today = vnParts(now).day; if (cmd.dailySummaryDate === today) return null;
  status = status || {};
  const mode = status.mode || cmd.config?.mode || "testnet";
  const trades = (history?.trades || []).filter((t) => { const ex = t && typeof t === "object" ? toMs(t.exitAt) : null; return ex && vnParts(ex).day === today && (t.mode || mode) === mode && t.setup !== "TEST"; });
  const label = mode === "live" ? "Tiền thật" : "Testnet", eq = num(status.lastScan?.eq), tail = eq ? ` · Vốn ${viFixed(eq, 2)}$` : "";
  if (!trades.length) return { tag: "live-daily", url: URL_LIVE, title: "📊 Hôm nay bot chưa có lệnh", body: label + tail, set: { dailySummaryDate: today }, n: 0 };
  const pnls = trades.map((t) => num(t.pnl) || 0), rs = trades.map((t) => num(t.R)).filter((r) => r != null);
  let title = `📊 Bot hôm nay: ${trades.length} lệnh · ${pnls.filter((p) => p > 0).length} thắng · ${signed(pnls.reduce((s, p) => s + p, 0), 2)}$`;
  if (rs.length) title += ` (${signed(rs.reduce((s, r) => s + r, 0), 1)}R)`;
  const items = trades.map((t, i) => `${String(t.coin || "?").replace("USDT", "")} ${signed(pnls[i], 2)}$`);
  return { tag: "live-daily", url: URL_LIVE, title, body: `${label} · ${items.slice(0, 5).join(" · ")}${items.length > 5 ? ` · +${items.length - 5} lệnh khác` : ""}${tail}`, set: { dailySummaryDate: today }, n: trades.length };
}

// ---------- nhắc việc trước giờ (13/11) ----------
// Việc trong app (qws_workspaces.data.tasks) có ngày + giờ + "nhắc trước" 10/30/60 phút → gửi thông báo đẩy kể cả khi app đã tắt.
// Giờ trong app là giờ VN. Cùng khoá với app (id|ngày|giờ|nhắc) + cùng tag "task-<id>" → app đang mở thì thông báo thay nhau, không ra 2 cái.
export const remindKey = (t) => `${t.id}|${t.date}|${t.time}|${t.remind}`;
export function taskStartMs(t) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(t?.date || "")), m = /^(\d{1,2}):(\d{2})$/.exec(String(t?.time || ""));
  return d && m ? Date.UTC(+d[1], +d[2] - 1, +d[3], +m[1], +m[2]) - VN : null;
}
export function decideTaskReminders(tasks, now, fired = []) {
  const seen = new Set(Array.isArray(fired) ? fired : []), out = [];
  for (const t of Array.isArray(tasks) ? tasks : []) {
    const mins = Number(t?.remind);
    if (!t || t.status === "done" || !(mins > 0)) continue;
    const start = taskStartMs(t);
    if (start == null || now >= start || now < start - mins * MIN) continue;
    const key = remindKey(t);
    if (seen.has(key)) continue;
    const left = Math.max(1, Math.round((start - now) / MIN));
    out.push({ key, tag: `task-${t.id}`.slice(0, 64), url: "/cong-viec", title: `⏰ ${t.time} · ${String(t.title || "Việc").slice(0, 80)}`, body: `Còn ${left} phút nữa` });
  }
  return out;
}

// ---------- gộp vào bản MỚI NHẤT ----------
export function applyPatch(latest, sets, fired) {
  const merged = { ...structuredClone(latest), ...sets }; let n = 0;
  const mark = (a) => { if (a && typeof a === "object" && !a.firedAt && fired[alertKey(a)]) { n++; return { ...a, ...fired[alertKey(a)] }; } return a; };
  if (Object.keys(fired).length) for (const k of ["priceAlerts", "lineAlerts"]) if (Array.isArray(merged[k])) merged[k] = merged[k].map(mark);
  return [merged, n];
}

// ---------- Supabase ----------
export function makeApi(env, http = fetch) {
  const call = async (path, { token, method = "GET", body, prefer } = {}) => {
    const r = await http(`${SUPABASE_URL}${path}`, { method, headers: { apikey: ANON, Authorization: `Bearer ${token || ANON}`, "Content-Type": "application/json", ...(prefer ? { Prefer: prefer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const txt = await r.text();
    if (!r.ok) { const e = new Error(`HTTP ${r.status} ${txt.slice(0, 160)}`); e.status = r.status; e.text = txt; throw e; }
    return txt.trim() ? JSON.parse(txt) : null;
  };
  return {
    login: async () => { if (!env.QWS_EMAIL || !env.QWS_PASSWORD) throw new Error("thiếu secret QWS_EMAIL / QWS_PASSWORD"); const a = await call("/auth/v1/token?grant_type=password", { method: "POST", body: { email: env.QWS_EMAIL, password: env.QWS_PASSWORD } }); return [a.access_token, a.user.id]; },
    readTasks: async (token, uid) => { const rows = await call(`/rest/v1/qws_workspaces?user_id=eq.${uid}&select=tasks:data->tasks`, { token }); return rows?.length && Array.isArray(rows[0].tasks) ? rows[0].tasks : []; },
    readMkq: async (token) => { const rows = await call(`/rest/v1/${MT5_TABLE}?id=eq.mkq&select=data`, { token }); return rows?.length ? rows[0].data || null : null; },
    readMt5Status: async (token) => { const rows = await call(`/rest/v1/${MT5_TABLE}?id=eq.status&select=ts:data->ts,online:data->online,reason:data->reason,algo:data->algo,eaTrade:data->eaTrade,connected:data->connected,eaAgeS:data->eaAgeS,ea:data->ea->ea`, { token }); const r = rows?.[0]; return r ? { ...r, ea: r.ea ? { ea: r.ea } : null } : null; },
    logout: (token) => call("/auth/v1/logout?scope=local", { token, method: "POST", body: {} }).catch(() => {}), // chỉ phiên này, app vẫn đăng nhập
    readRows: async (token) => Object.fromEntries(((await call(`/rest/v1/${TABLE}?select=id,data`, { token })) || []).map((r) => [r.id, r.data || {}])),
    readCommand: async (token) => { const rows = await call(`/rest/v1/${TABLE}?id=eq.command&select=data`, { token }); return rows?.length ? rows[0].data || {} : null; },
    writeCommand: (token, data) => call(`/rest/v1/${TABLE}`, { token, method: "POST", prefer: "resolution=merge-duplicates,return=minimal", body: [{ id: "command", data, updated_at: new Date().toISOString() }] }),
    push: async (token, uid, m) => { try { await call("/functions/v1/qws-send-push", { token, method: "POST", body: { user_id: uid, title: m.title, body: m.body, url: m.url, tag: m.tag } }); return true; } catch (e) { console.log(`push lỗi: ${e.message}`); return false; } },
  };
}

export async function run(api, token, uid, now, deps = { fetchPrices }) {
  let rows;
  try { rows = await api.readRows(token); } catch (e) { console.log(`Lỗi đọc ${TABLE}: ${e.message}`); return; }
  const cmd = rows.command; if (!cmd) { console.log("Chưa có dòng 'command' — bỏ qua."); return; }
  const { status, history } = rows, sets = {}, fired = {};
  try { if (status) { const d = decideOffline(status, cmd, now); console.log(`Trạng thái: tín hiệu cách ${Math.round((now - (toMs(status.at) || now)) / 1000)}s → ${d ? d.kind : "không cần báo"}`); if (d && (await api.push(token, uid, d))) Object.assign(sets, d.set); } } catch (e) { console.log(`Mất liên lạc: lỗi ${e.message}`); }
  try {
    if (api.readMt5Status) {
      const m = decideMt5(await api.readMt5Status(token), cmd, now);
      console.log(`EA MT5: ${m ? m.kind : "bình thường"}`);
      if (m && (!m.title || (await api.push(token, uid, m)))) Object.assign(sets, m.set);
    }
  } catch (e) { console.log(`EA MT5: lỗi ${e.message}`); }
  try {
    const pend = pendingAlerts([...(Array.isArray(cmd.priceAlerts) ? cmd.priceAlerts : []), ...(Array.isArray(cmd.lineAlerts) ? cmd.lineAlerts : [])]);
    if (pend.length) {
      const mk = pend.some((p) => p.market === "mt5") && api.readMkq ? await api.readMkq(token).catch(() => null) : null;
      const hits = decidePriceAlerts(pend, { ...(await deps.fetchPrices(pend)), ...mt5Prices(pend, mk, now) }, now); console.log(`Cảnh báo giá: ${pend.length} đang chờ, chạm ${hits.length}`); for (const h of hits) if (await api.push(token, uid, h)) fired[h.key] = h.set; }
  } catch (e) { console.log(`Cảnh báo giá: lỗi ${e.message}`); }
  try {
    if (api.readTasks) {
      const hits = decideTaskReminders(await api.readTasks(token, uid), now, cmd.taskRemindFired);
      const done = []; for (const h of hits) if (await api.push(token, uid, h)) done.push(h.key);
      if (hits.length) console.log(`Nhắc việc: ${hits.length} đến giờ, gửi ${done.length}`);
      if (done.length) sets.taskRemindFired = [...(Array.isArray(cmd.taskRemindFired) ? cmd.taskRemindFired : []), ...done].slice(-100);
    }
  } catch (e) { console.log(`Nhắc việc: lỗi ${e.message}`); }
  try { if (history && inDailyWindow(now)) { const d = decideDaily(history, status, cmd, now); if (d && (await api.push(token, uid, d))) Object.assign(sets, d.set); } } catch (e) { console.log(`Tổng kết ngày: lỗi ${e.message}`); }
  const beat = !(toMs(cmd.cfMonitorAt) > now - HEARTBEAT_MS);
  if (!Object.keys(sets).length && !Object.keys(fired).length && !beat) return;
  try {
    const latest = await api.readCommand(token); if (!latest) return;
    const [merged, n] = applyPatch(latest, { ...sets, cfMonitorAt: now }, fired);
    await api.writeCommand(token, merged);
    console.log(`Đã ghi command: ${Object.keys(sets).join(",") || "nhịp tim"} + ${n} cảnh báo giá`);
  } catch (e) { console.log(`Ghi command lỗi: ${e.message}`); }
}

export default {
  async scheduled(_ev, env, ctx) {
    const api = makeApi(env);
    ctx.waitUntil((async () => {
      let token, uid;
      try { [token, uid] = await api.login(); } catch (e) { console.log(`LỖI đăng nhập: ${e.message}`); return; }
      try { await run(api, token, uid, Date.now()); } finally { await api.logout(token); }
    })());
  },
  async fetch() { return new Response("qws-monitor đang chạy (cron 5 phút/lần)", { headers: { "content-type": "text/plain; charset=utf-8" } }); },
};
