// ── 请求工具：实时行情与走势图均走腾讯，成分股对标头部行业ETF季报重仓，东财仅保留板块资金流 ──
const QT_BATCH_SIZE = 70;
const FETCH_TIMEOUT = 6000;

// 东财 push2 / push2his 经常整段拒连（空响应，不是 4xx/5xx），轮换多节点并持久化最近可用节点，
// 避免每次重新打开 popup 又先去撞挂掉的节点。
const EM_PUSH_HOSTS = [
  'push2delay.eastmoney.com',
  '82.push2.eastmoney.com',
  '48.push2.eastmoney.com',
  'push2.eastmoney.com',
];
const EM_HIS_HOSTS = [
  '82.push2his.eastmoney.com',
  '48.push2his.eastmoney.com',
  'push2his.eastmoney.com',
];
const EM_HOST_KEY = 'a-sector-em-host-v1';
const EM_HOST_TTL = 30 * 60 * 1000;

function loadPreferredHost() {
  try {
    const c = JSON.parse(localStorage.getItem(EM_HOST_KEY) || 'null');
    if (c && EM_PUSH_HOSTS.includes(c.host) && Date.now() - c.ts < EM_HOST_TTL) return c.host;
  } catch {}
  return null;
}

function savePreferredHost(host) {
  if (!EM_PUSH_HOSTS.includes(host)) return;
  try { localStorage.setItem(EM_HOST_KEY, JSON.stringify({ host, ts: Date.now() })); } catch {}
}

let preferredPushHost = loadPreferredHost();

function hostCandidates(url) {
  const host = new URL(url).host;
  if (EM_PUSH_HOSTS.includes(host)) {
    const ordered = preferredPushHost
      ? [preferredPushHost, ...EM_PUSH_HOSTS.filter(h => h !== preferredPushHost)]
      : EM_PUSH_HOSTS;
    return ordered.map(h => url.replace(host, h));
  }
  if (EM_HIS_HOSTS.includes(host)) {
    return EM_HIS_HOSTS.map(h => url.replace(host, h));
  }
  return [url];
}

async function fetchWithTimeout(url, timeout = FETCH_TIMEOUT) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchEmJson(url) {
  const urls = hostCandidates(url);
  const triesPerUrl = urls.length > 1 ? 1 : 2;
  let lastErr;
  for (const u of urls) {
    for (let i = 0; i < triesPerUrl; i++) {
      try {
        const res = await fetchWithTimeout(u);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const json = await res.json();
        const usedHost = new URL(u).host;
        if (EM_PUSH_HOSTS.includes(usedHost)) {
          preferredPushHost = usedHost;
          savePreferredHost(usedHost);
        }
        return json;
      } catch (e) {
        lastErr = e;
        if (i < triesPerUrl - 1) await new Promise(r => setTimeout(r, 300 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

// ── 腾讯行情批量接口：几乎不限流，单次可查 60~80 只 ──
// 按代码与市场判交易所（支持沪/深/北及港股通标的；港股实时行情走 r_hk，日K走 hk）
function isHkStock(f12, f13) {
  return Number(f13) === 116 || /^\d{5}$/.test(String(f12 || ''));
}

function toQtCode(f12, f13) {
  const code = String(f12 || '');
  if (isHkStock(code, f13)) return 'r_hk' + code.padStart(5, '0');
  if (/^(6|900)/.test(code)) return 'sh' + code;
  if (/^[023]/.test(code)) return 'sz' + code;
  if (/^[489]/.test(code)) return 'bj' + code;
  return (f13 === 1 ? 'sh' : f13 === 0 ? 'sz' : 'bj') + code;
}

function toKlineCode(f12, f13) {
  const code = String(f12 || '');
  if (isHkStock(code, f13)) return 'hk' + code.padStart(5, '0');
  return toQtCode(code, f13);
}

async function fetchTencentChunk(codes) {
  const url = `https://qt.gtimg.cn/q=${codes.join(',')}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = await res.arrayBuffer();
  let text;
  try {
    text = new TextDecoder('gbk').decode(buf);
  } catch {
    text = new TextDecoder('utf-8').decode(buf);
  }
  const map = {};
  for (const line of text.split(';')) {
    const m = line.match(/v_([^=\s]+)="([^"]*)"/);
    if (!m || !m[2]) continue;
    map[m[1]] = m[2].split('~');
  }
  return map;
}

async function fetchTencentBatch(codes) {
  const unique = [...new Set(codes)];
  const chunks = [];
  for (let i = 0; i < unique.length; i += QT_BATCH_SIZE) {
    chunks.push(unique.slice(i, i + QT_BATCH_SIZE));
  }
  const results = await Promise.all(chunks.map(fetchTencentChunk));
  return Object.assign({}, ...results);
}

// ── 交易时段 ──
// 北京时间固定 UTC+8，不涉及夏令时，直接加偏移用 UTC getter 取字段。
// 收盘沿后延 5 分钟：主力净流入这类数据 15:00 之后还会再落一次。
const BJ_OFFSET = 8 * 3600 * 1000;
const AM_OPEN = 9 * 60 + 15;   // 含集合竞价
const AM_CLOSE = 11 * 60 + 30;
const PM_OPEN = 13 * 60;
const PM_CLOSE = 15 * 60 + 5;

function bjParts(ts) {
  const d = new Date(ts + BJ_OFFSET);
  return {
    day: d.getUTCDay(),
    min: d.getUTCHours() * 60 + d.getUTCMinutes(),
    // 该北京日零点对应的真实时间戳
    dayStart: Math.floor((ts + BJ_OFFSET) / 86400000) * 86400000 - BJ_OFFSET,
  };
}

function isTradingNow(now = Date.now()) {
  const { day, min } = bjParts(now);
  if (day === 0 || day === 6) return false;
  return (min >= AM_OPEN && min < AM_CLOSE) || (min >= PM_OPEN && min < PM_CLOSE);
}

// 最近一次「行情停止变化」的时刻：上一段交易的收盘点。
// 中午休市返回当天 11:30，盘后返回当天 15:05，周末/节前返回上一个交易日收盘。
function lastSessionEnd(now = Date.now()) {
  let { day, min, dayStart } = bjParts(now);
  for (let back = 0; back < 8; back++) {
    if (day !== 0 && day !== 6) {
      for (const end of [PM_CLOSE, AM_CLOSE]) {
        if (end <= min) return dayStart + end * 60000;
      }
    }
    dayStart -= 86400000;
    day = (day + 6) % 7;
    min = 24 * 60;  // 往前翻一天，取当天最晚
  }
  return 0;
}

// ── 本地缓存 ──
// 交易时段内 1 分钟；非交易时段行情压根不动，缓存只要取自上一次收盘
// 之后就一直算新鲜，不用再拉。点刷新按钮永远强制拉新。
const CACHE_KEY = 'a-sector-cache-v3';
const CACHE_TTL = 60 * 1000;

function cacheFresh(ts, now = Date.now(), ttl = CACHE_TTL) {
  if (now - ts <= ttl) return true;
  return !isTradingNow(now) && ts >= lastSessionEnd(now);
}

let lastFetchTs = 0;

function saveCache() {
  if (!lastFetchTs || !rawData.length) return;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      ts: lastFetchTs, rawData, indices: indicesMap,
      weighted: weightedChgMap, stocks: stockCache,
    }));
  } catch {}
}

function loadCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (!c || !c.rawData?.length || !cacheFresh(c.ts)) return null;
    // 板块清单改过就别用旧缓存了，免得列表跟代码对不上
    const want = Object.keys(CUSTOM_SECTORS).sort().join(',');
    if (c.rawData.map(d => d.f12).sort().join(',') !== want) return null;
    return c;
  } catch {
    return null;
  }
}

// ── 全球指数（全走腾讯，1 个请求，0 东财消耗） ──
const INDICES = [
  { code: '000001', qt: 'sh000001',   name: '上证' },
  { code: '000016', qt: 'sh000016',   name: '上证50' },
  { code: '399006', qt: 'sz399006',   name: '创业板' },
  { code: '000688', qt: 'sh000688',   name: '科创50' },
  { code: 'HSTECH', qt: 'r_hkHSTECH', name: '恒生科技' },
  { code: 'NDX',    qt: 'usIXIC',     name: '纳指' },
  { code: 'N225',   qt: 'gzN225',     name: '日经', short: true },
  { code: 'KS11',   qt: 'gzKS11',     name: '韩国', short: true },
];

let indicesMap = {};

function renderIndices() {
  const bar = document.getElementById('indices-bar');
  bar.innerHTML = INDICES.map(idx => {
    const item = indicesMap[idx.code];
    const chg = item?.chg;
    const price = item?.price;
    const cls = (chg == null || isNaN(chg)) ? 'flat' : chg > 0 ? 'up' : chg < 0 ? 'down' : 'flat';
    const chgTxt = (chg == null || isNaN(chg)) ? '—' : (chg > 0 ? '+' : '') + chg.toFixed(2) + '%';
    const priceTxt = (price == null || isNaN(price)) ? '' : price.toFixed(2);
    return `<div class="idx-item"><span class="idx-name">${idx.name}</span><span class="idx-price ${cls}">${priceTxt}</span><span class="idx-chg ${cls}">${chgTxt}</span></div>`;
  }).join('');
}

async function fetchIndices() {
  try {
    const raw = await fetchTencentBatch(INDICES.map(i => i.qt));
    const map = {};
    INDICES.forEach(idx => {
      const p = raw[idx.qt];
      if (!p) return;
      const price = Number(p[3]);
      const chg = Number(idx.short ? p[5] : p[32]);
      if (isFinite(price) && isFinite(chg)) map[idx.code] = { price, chg };
    });
    if (Object.keys(map).length) {
      indicesMap = map;
      renderIndices();
      saveCache();
    }
  } catch {
    if (!Object.keys(indicesMap).length) document.getElementById('indices-bar').innerHTML = '';
  }
}

// ── 板块清单 ──
const CUSTOM_SECTORS = {
  BK0732: '黄金',
  BK1287: '工业金属',
  BK1128: 'CPO',
  BK0578: '稀土永磁',
  BK1206: '基础化工',
  BK0457: '电网设备',
  BK1184: '机器人',
  BK0963: '商业航天',
  BK1204: '国防军工',
  BK1629: 'AI应用',
  BK0486: '传媒',
  BK1326: '半导体设备',
  BK1137: '存储芯片',
  BK1031: '光伏',
  BK1277: '白酒',
  BK1106: '创新药',
  BK0433: '农林牧渔',
  BK1033: '电池',
  BK0437: '煤炭',
  BK0475: '银行',
  BK1202: '房地产',
  BK1210: '交通运输',
  BK0473: '证券',
  BK0428: '电力',
  BK1211: '汽车',
  BK0464: '石油石化',
};

const ALL_BKS = Object.keys(CUSTOM_SECTORS);
const SECIDS = ALL_BKS.map(k => '90.' + k).join(',');
const SECTOR_FLOW_URL = `https://push2delay.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=f12,f14,f3,f4,f6,f62,f8,f20&secids=${SECIDS}`;

// ── 成分股名单长缓存（对标头部行业/主题 ETF 季报前十大重仓股 + 持仓权重） ──
// 基金季报按季更新，本地持久化保存 14 天；实时行情与走势图全部走腾讯接口。
const ROSTER_KEY = 'a-sector-roster-v3';
const ROSTER_TTL = 14 * 86400 * 1000;
const ROSTER_SYNC_LIMIT = 4; // 每次打开最多静默增量刷新 4 个过期板块，遇失败即熔断

const rosterMap = {}; // bk -> { items: [[f12, f13, f14, weight], ...], ts, reportDate, etfCode }

function initRoster() {
  const baseTs = typeof DEFAULT_ROSTER_TS === 'number' ? DEFAULT_ROSTER_TS : 0;
  const baseReport = typeof DEFAULT_ROSTER_REPORT === 'string' ? DEFAULT_ROSTER_REPORT : '';
  if (typeof DEFAULT_ROSTER !== 'undefined') {
    for (const [bk, items] of Object.entries(DEFAULT_ROSTER)) {
      const etfCode = typeof SECTOR_ETFS !== 'undefined' ? SECTOR_ETFS[bk]?.code : '';
      if (Array.isArray(items) && items.length) {
        rosterMap[bk] = { items, ts: baseTs, reportDate: baseReport, etfCode };
      }
    }
  }
  try {
    const saved = JSON.parse(localStorage.getItem(ROSTER_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      for (const [bk, entry] of Object.entries(saved)) {
        const expectedCode = typeof SECTOR_ETFS !== 'undefined' ? SECTOR_ETFS[bk]?.code : '';
        if (
          expectedCode &&
          Array.isArray(entry?.items) && entry.items.length &&
          entry.etfCode === expectedCode
        ) {
          // 同一只 ETF 且本地记录更新于内置名单才覆盖；精选池（无 code）始终以内置为准
          if (!rosterMap[bk] || (entry.ts || 0) >= rosterMap[bk].ts) {
            rosterMap[bk] = {
              items: entry.items,
              ts: entry.ts || 0,
              reportDate: entry.reportDate || baseReport,
              etfCode: entry.etfCode,
            };
          }
        }
      }
    }
  } catch {}
}

function saveRoster() {
  try { localStorage.setItem(ROSTER_KEY, JSON.stringify(rosterMap)); } catch {}
}

function applyEtfOverrides(etf, items) {
  let list = items.slice();
  if (Array.isArray(etf?.exclude) && etf.exclude.length) {
    const ex = new Set(etf.exclude.map(String));
    list = list.filter(it => !ex.has(String(it[0])));
  }
  if (Array.isArray(etf?.pin) && etf.pin.length) {
    const existing = new Set(list.map(it => String(it[0])));
    const toAdd = etf.pin.filter(p => !existing.has(String(p[0])));
    if (toAdd.length) list = [...toAdd, ...list];
  }
  return list.sort((a, b) => (Number(b[3]) || 0) - (Number(a[3]) || 0)).slice(0, 10);
}

async function fetchRosterOne(bk) {
  const etf = typeof SECTOR_ETFS !== 'undefined' ? SECTOR_ETFS[bk] : null;
  if (!etf?.code) throw new Error('no mapped etf');
  const url = `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNInverstPosition?FCODE=${etf.code}&deviceid=1&plat=Android&product=EFund&version=6.2.8`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  const stocks = (json?.Datas?.fundStocks || []).filter(s => s?.GPDM && s?.GPJC).slice(0, 10);
  if (!stocks.length) throw new Error('empty etf holdings');
  const rawItems = stocks.map(s => [
    String(s.GPDM).trim(),
    Number(s.NEWTEXCH),
    String(s.GPJC).trim(),
    Number(s.JZBL) || 0,
  ]);
  const items = applyEtfOverrides(etf, rawItems);
  const prevSig = JSON.stringify(rosterMap[bk]?.items || []);
  rosterMap[bk] = {
    items,
    ts: Date.now(),
    reportDate: String(json?.Expansion || ''),
    etfCode: etf.code,
  };
  saveRoster();
  return { items, changed: JSON.stringify(items) !== prevSig };
}

let rosterSyncing = false;

// 低频增量同步缺失或超过 14 天的 ETF 季报前十大持仓：串行 + 间隔 + 首次失败即熔断
async function syncStaleRostersInBackground() {
  if (rosterSyncing) return;
  const now = Date.now();
  const syncable = bk => !!(typeof SECTOR_ETFS !== 'undefined' && SECTOR_ETFS[bk]?.code);
  const missing = ALL_BKS.filter(bk => syncable(bk) && !rosterMap[bk]?.items?.length);
  const stale = ALL_BKS
    .filter(bk => syncable(bk) && rosterMap[bk]?.items?.length && now - (rosterMap[bk].ts || 0) > ROSTER_TTL)
    .sort((a, b) => (rosterMap[a].ts || 0) - (rosterMap[b].ts || 0))
    .slice(0, ROSTER_SYNC_LIMIT);
  const queue = [...missing, ...stale];
  if (!queue.length) return;

  rosterSyncing = true;
  let updatedAny = false;
  try {
    for (const bk of queue) {
      try {
        const { changed } = await fetchRosterOne(bk);
        if (missing.includes(bk) || changed) {
          delete chartCache[bk];
          await fetchAllWeightedFromTencent([bk]);
          paintRowChg(bk);
          if (expandedSet.has(bk)) renderStockPanel(bk, stockCache[bk] || []);
          updatedAny = true;
        }
      } catch {
        break;
      }
      await new Promise(r => setTimeout(r, 400));
    }
    if (updatedAny) {
      render();
      saveCache();
    }
  } finally {
    rosterSyncing = false;
  }
}

initRoster();

// ── 状态与加权涨幅 ──
let sortCol = 'f3';
let sortDir = 'desc';
let rawData = [];
const stockCache = {};
const expandedSet = new Set();

// 板块涨幅按对标 ETF 前十大重仓股持仓权重加权后的结果，bk -> pct | null
const weightedChgMap = {};

// 优先按 ETF 季报持仓权重加权（自带单股权重上限，贴合指数与公募投研口径），无权重时回退市值加权。
function calcWeightedChg(stocks) {
  const list = stocks || [];
  const useWeight = list.some(s => Number(s.weight) > 0);
  let num = 0, den = 0;
  list.forEach(s => {
    const chg = Number(s.f3);
    const w = useWeight ? Number(s.weight) : Number(s.f20);
    if (!isFinite(chg) || !isFinite(w) || w <= 0) return;
    num += chg * w;
    den += w;
  });
  return den > 0 ? num / den : null;
}

// 排序取加权值，加权值缺失时回落到东财原始等权值
function chgOf(d) {
  const w = weightedChgMap[d.f12];
  return w == null ? Number(d.f3) : w;
}

// 通过腾讯接口批量拉取所有板块成分股实时行情并计算加权涨幅（~4 个并发请求）
async function fetchAllWeightedFromTencent(bks) {
  const codes = [];
  bks.forEach(bk => {
    const items = rosterMap[bk]?.items || [];
    items.forEach(([f12, f13]) => codes.push(toQtCode(f12, f13)));
  });
  if (!codes.length) return 0;

  const qtMap = await fetchTencentBatch(codes);
  let ready = 0;
  bks.forEach(bk => {
    const items = rosterMap[bk]?.items;
    if (!items?.length) return;
    const stocks = items.map(([f12, f13, f14, weight]) => {
      const w = Number(weight) || 0;
      const p = qtMap[toQtCode(f12, f13)];
      if (!p) return { f12, f13, f14, f2: undefined, f3: NaN, f20: 0, weight: w };
      const rawPrice = Number(p[3]);
      const prevClose = Number(p[4]);
      const price = rawPrice > 0 ? rawPrice : (prevClose > 0 ? prevClose : undefined);
      const chg = p[32] !== '' && p[32] != null ? Number(p[32]) : NaN;
      // 腾讯 p[45] 为总市值（亿元），统一换算成元供兜底使用
      const mv = Number(p[45]) > 0 ? Number(p[45]) * 1e8 : 0;
      return { f12, f13, f14: p[1] || f14, f2: price, f3: chg, f20: mv, weight: w };
    });
    // 按 ETF 持仓权重降序展示，无权重时按总市值降序
    const hasWeight = stocks.some(s => s.weight > 0);
    stocks.sort((a, b) => hasWeight ? (b.weight - a.weight) : ((b.f20 || 0) - (a.f20 || 0)));
    stockCache[bk] = stocks;
    weightedChgMap[bk] = calcWeightedChg(stocks);
    if (weightedChgMap[bk] != null) ready++;
  });
  return ready;
}

// ── 走势图：用腾讯前十大重仓股前复权日线按 ETF 持仓权重漂移合成（0 东财限流，与列表加权口径一致） ──
// 一次拉取近 1 年（~260 交易日）并持久化缓存，切换 1月/3月/半年/1年 全本地切片，0 请求瞬切。
const CHART_RANGES = [
  { label: '1月',  type: 'hist', days: 35 },
  { label: '3月',  type: 'hist', days: 95 },
  { label: '半年', type: 'hist', days: 185 },
  { label: '1年',  type: 'hist', days: 370 },
];
const CHART_CACHE_KEY = 'a-sector-chart-cache-v4';
const CHART_CACHE_TTL = 10 * 60 * 1000;
const CHART_CACHE_MAX = 26;
const QT_KLINE_DAYS = 265;

const chartCache = {};       // bk -> full year [{ date, close }, ...]
const stockKlineCache = {};  // qtCode -> { map: Map<date, close>, latestClose }
const chartExpandedSet = new Set();
const chartRangeMap = {};    // bk -> range label

function loadChartStore() {
  try {
    const store = JSON.parse(localStorage.getItem(CHART_CACHE_KEY) || '{}');
    return store && typeof store === 'object' ? store : {};
  } catch {
    return {};
  }
}

function saveChartStore(store) {
  try {
    const entries = Object.entries(store)
      .sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0))
      .slice(0, CHART_CACHE_MAX);
    localStorage.setItem(CHART_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
}

function begIsoDate(daysBack) {
  const d = new Date(Date.now() + BJ_OFFSET);
  d.setUTCDate(d.getUTCDate() - daysBack);
  return d.toISOString().slice(0, 10);
}

function sliceChartByRange(fullData, range) {
  if (!fullData?.length) return [];
  const cutoff = begIsoDate(range.days);
  const sliced = fullData.filter(d => d.date >= cutoff);
  return sliced.length >= 2 ? sliced : fullData;
}

async function fetchTencentStockKline(qtCode) {
  if (stockKlineCache[qtCode]) return stockKlineCache[qtCode];
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${qtCode},day,,,${QT_KLINE_DAYS},qfq`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  const node = json?.data?.[qtCode];
  const rows = node?.qfqday || node?.day || [];
  const map = new Map();
  let latestClose = 0;
  for (const row of rows) {
    const date = row?.[0];
    const close = parseFloat(row?.[2]);
    if (date && isFinite(close) && close > 0) {
      map.set(date, close);
      latestClose = close;
    }
  }
  const entry = { map, latestClose };
  if (map.size) stockKlineCache[qtCode] = entry;
  return entry;
}

// 链式动态权重指数合成：
// 以 ETF 持仓权重（无权重时回退市值）为基准，第 t-1 日权重随前复权价自然漂移 w_i(t-1) = baseW_i * (close_i[t-1] / latestClose_i)，
// 币种无关（支持 A+H 混合持仓）；仅用同时在 t 与 t-1 日有收盘价的成分股算当日加权涨跌幅并累乘，次新股/停牌/两地休市均平滑无跳变。
async function fetchSectorKlineFromTencent(bk) {
  const items = rosterMap[bk]?.items;
  if (!items?.length) return [];

  const mvByCode = {};
  (stockCache[bk] || []).forEach(s => {
    if (s.f12 && Number(s.f20) > 0) mvByCode[s.f12] = Number(s.f20);
  });
  const useWeight = items.some(it => Number(it[3]) > 0);

  const settled = await Promise.allSettled(
    items.map(async ([f12, f13, , weight]) => {
      const klineCode = toKlineCode(f12, f13);
      const kl = await fetchTencentStockKline(klineCode);
      const baseW = useWeight ? (Number(weight) || 0) : (mvByCode[f12] || 0);
      return { map: kl.map, latestClose: kl.latestClose, baseW };
    })
  );

  const series = settled
    .filter(r => r.status === 'fulfilled' && r.value.map.size >= 2)
    .map(r => r.value);
  if (!series.length) return [];

  const hasW = series.some(s => s.baseW > 0);
  const dateSet = new Set();
  series.forEach(s => { for (const d of s.map.keys()) dateSet.add(d); });
  const dates = [...dateSet].sort();
  if (dates.length < 2) return [];

  let idx = 100;
  const result = [{ date: dates[0], close: idx }];
  for (let i = 1; i < dates.length; i++) {
    const prevD = dates[i - 1], curD = dates[i];
    let num = 0, den = 0;
    for (const s of series) {
      const c0 = s.map.get(prevD), c1 = s.map.get(curD);
      if (!c0 || !c1) continue;
      const w = hasW && s.baseW > 0 && s.latestClose > 0 ? s.baseW * (c0 / s.latestClose) : 1;
      num += w * (c1 / c0 - 1);
      den += w;
    }
    if (den > 0) idx *= (1 + num / den);
    result.push({ date: curD, close: Number(idx.toFixed(4)) });
  }
  return result;
}

async function fetchSectorKlineFromEastmoney(bk) {
  const beg = begIsoDate(375).replace(/-/g, '');
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=90.${bk}&fields1=f1&fields2=f51,f53&klt=101&fqt=1&beg=${beg}&end=20500101`;
  const json = await fetchEmJson(url);
  return (json?.data?.klines || []).map(k => {
    const [date, close] = k.split(',');
    return { date, close: parseFloat(close) };
  });
}

async function fetchFullKline(bk) {
  if (chartCache[bk]) return chartCache[bk];

  const store = loadChartStore();
  const saved = store[bk];
  if (saved?.data?.length && cacheFresh(saved.ts, Date.now(), CHART_CACHE_TTL)) {
    chartCache[bk] = saved.data;
    return saved.data;
  }

  let data = [];
  try {
    data = await fetchSectorKlineFromTencent(bk);
  } catch {}
  if (!data.length) {
    data = await fetchSectorKlineFromEastmoney(bk);
  }

  if (data.length) {
    chartCache[bk] = data;
    store[bk] = { ts: Date.now(), data };
    saveChartStore(store);
  }
  return data;
}

async function fetchKline(bk, range) {
  const full = await fetchFullKline(bk);
  return sliceChartByRange(full, range);
}

function renderChartSvg(bk, data, container) {
  if (!data.length) { container.innerHTML = '<div class="chart-empty">暂无数据</div>'; return; }
  const W = 492, H = 120, pt = 10, pb = 20, pl = 46, pr = 6;
  const pw = W - pl - pr, ph = H - pt - pb;

  // 转为相对起点的涨跌幅 %
  const base = data[0].close;
  const pcts = data.map(d => (d.close - base) / base * 100);
  const minP = Math.min(...pcts), maxP = Math.max(...pcts);
  const pad = (maxP - minP) * 0.12 || 0.5;
  const lo = minP - pad, hi = maxP + pad;
  const span = hi - lo;

  const cx = i => pl + (i / Math.max(data.length - 1, 1)) * pw;
  const cy = p => pt + (1 - (p - lo) / span) * ph;

  const isUp = pcts[pcts.length - 1] >= 0;
  const color = isUp ? '#f04040' : '#18cc70';
  const gid = `cg_${bk}`;
  const pts = pcts.map((p, i) => `${cx(i).toFixed(1)},${cy(p).toFixed(1)}`);
  const line = `M ${pts.join(' L ')}`;
  const area = `M ${cx(0).toFixed(1)},${cy(0).toFixed(1)} L ${pts.join(' L ')} L ${cx(data.length - 1).toFixed(1)},${cy(0).toFixed(1)} Z`;

  // 计算合适的网格步长
  const range = hi - lo;
  const rawStep = range / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const step = [0.5, 1, 2, 2.5, 5, 10].map(s => s * mag).find(s => range / s <= 6) || rawStep;
  const gridStart = Math.ceil(lo / step) * step;
  const gridPcts = [];
  for (let g = gridStart; g <= hi + 1e-9; g += step) gridPcts.push(parseFloat(g.toFixed(6)));

  const hGrids = gridPcts.map(p => {
    const y = cy(p).toFixed(1);
    const isZero = Math.abs(p) < 1e-6;
    const label = (p > 0 ? '+' : '') + p.toFixed(p % 1 === 0 ? 0 : 1) + '%';
    return `<line x1="${pl}" y1="${y}" x2="${W - pr}" y2="${y}" stroke="${isZero ? '#2e3650' : '#1c2030'}" stroke-width="1" ${isZero ? 'stroke-dasharray="4,3"' : ''}/>
<text x="${pl - 5}" y="${(parseFloat(y) + 3.5).toFixed(1)}" text-anchor="end" fill="${isZero ? '#888' : '#666'}" font-size="11" font-family="monospace">${label}</text>`;
  }).join('');

  // 垂直网格线 + 日期标签
  const n = data.length;
  const vIdxs = n <= 2 ? [0, n - 1] : [0, Math.floor(n / 4), Math.floor(n / 2), Math.floor(n * 3 / 4), n - 1];
  const vGrids = vIdxs.map((i, idx) => {
    const x = cx(i).toFixed(1);
    const anchor = idx === 0 ? 'start' : idx === vIdxs.length - 1 ? 'end' : 'middle';
    const dateStr = data[i].date.slice(5);
    return `<line x1="${x}" y1="${pt}" x2="${x}" y2="${pt + ph}" stroke="#1c2030" stroke-width="1"/>
<text x="${x}" y="${H - 4}" text-anchor="${anchor}" fill="#666" font-size="11" font-family="monospace">${dateStr}</text>`;
  }).join('');

  container.innerHTML = `<svg width="100%" height="${H}" viewBox="0 0 ${W} ${H}" style="display:block;cursor:crosshair">
    <defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${color}" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="${color}" stop-opacity="0.03"/>
    </linearGradient></defs>
    ${hGrids}${vGrids}
    <path d="${area}" fill="url(#${gid})"/>
    <path d="${line}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>
    <g class="ch" style="display:none">
      <line class="ch-v" x1="0" y1="${pt}" x2="0" y2="${pt + ph}" stroke="#aaa" stroke-width="1" stroke-dasharray="3,2"/>
      <line class="ch-h" x1="${pl}" y1="0" x2="${W - pr}" y2="0" stroke="#aaa" stroke-width="1" stroke-dasharray="3,2"/>
      <circle class="ch-dot" r="3.5" fill="${color}" stroke="#0a0d14" stroke-width="1.5"/>
    </g>
    <g class="ch-tip" style="display:none">
      <rect class="tt-bg" width="88" height="38" rx="4" fill="#1e2535" stroke="#323a50" stroke-width="1"/>
      <text class="tt-date" dx="8" dy="14" fill="#aaa" font-size="11" font-family="monospace"></text>
      <text class="tt-pct"  dx="8" dy="30" font-size="13" font-weight="700" font-family="monospace"></text>
    </g>
    <rect x="${pl}" y="${pt}" width="${pw}" height="${ph}" fill="transparent"/>
  </svg>`;

  const svgEl = container.querySelector('svg');
  const chG   = svgEl.querySelector('.ch');
  const tipG  = svgEl.querySelector('.ch-tip');
  const chV   = svgEl.querySelector('.ch-v');
  const chH   = svgEl.querySelector('.ch-h');
  const chDot = svgEl.querySelector('.ch-dot');
  const ttBg  = svgEl.querySelector('.tt-bg');
  const ttDate= svgEl.querySelector('.tt-date');
  const ttPct = svgEl.querySelector('.tt-pct');

  svgEl.addEventListener('mousemove', e => {
    const r = svgEl.getBoundingClientRect();
    const mx = (e.clientX - r.left) * (W / r.width);
    const idx = Math.max(0, Math.min(data.length - 1, Math.round((mx - pl) / pw * (data.length - 1))));
    const px = cx(idx), py = cy(pcts[idx]);
    const pct = pcts[idx];

    chG.style.display = '';
    tipG.style.display = '';

    chV.setAttribute('x1', px); chV.setAttribute('x2', px);
    chH.setAttribute('y1', py); chH.setAttribute('y2', py);
    chDot.setAttribute('cx', px); chDot.setAttribute('cy', py);

    const ttW = 88, ttH = 38;
    const ttX = px + ttW + 12 > W - pr ? px - ttW - 8 : px + 8;
    const ttY = Math.max(pt, Math.min(pt + ph - ttH, py - ttH / 2));
    ttBg.setAttribute('x', ttX); ttBg.setAttribute('y', ttY);
    ttDate.setAttribute('x', ttX); ttDate.setAttribute('y', ttY);
    ttPct.setAttribute('x', ttX);  ttPct.setAttribute('y', ttY);
    ttDate.textContent = data[idx].date.slice(0, 10);
    ttPct.textContent  = (pct > 0 ? '+' : '') + pct.toFixed(2) + '%';
    ttPct.setAttribute('fill', pct > 0 ? '#f04040' : pct < 0 ? '#18cc70' : '#888');
  });

  svgEl.addEventListener('mouseleave', () => {
    chG.style.display = 'none';
    tipG.style.display = 'none';
  });
}

function updateChgEl(chgEl, data) {
  if (data.length < 2) { chgEl.textContent = ''; return; }
  const pct = (data[data.length - 1].close - data[0].close) / data[0].close * 100;
  chgEl.className = `chart-period-chg ${pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat'}`;
  chgEl.textContent = (pct > 0 ? '+' : '') + pct.toFixed(2) + '%';
}

async function loadChart(bk, range, svgWrap, chgEl) {
  svgWrap.innerHTML = '<div class="chart-empty">加载中…</div>';
  try {
    const data = await fetchKline(bk, range);
    updateChgEl(chgEl, data);
    renderChartSvg(bk, data, svgWrap);
  } catch {
    svgWrap.innerHTML = '<div class="chart-empty error">加载失败</div>';
  }
}

function bindChartPanel(bk, panel) {
  if (panel.dataset.bound) return;
  panel.dataset.bound = '1';
  panel.querySelectorAll('.crb').forEach(rb => {
    rb.addEventListener('click', async () => {
      panel.querySelectorAll('.crb').forEach(b => b.classList.remove('active'));
      rb.classList.add('active');
      const rangeLabel = rb.dataset.range;
      const range = CHART_RANGES.find(r => r.label === rangeLabel);
      chartRangeMap[bk] = rangeLabel;
      await loadChart(bk, range, panel.querySelector('.chart-svg-wrap'), panel.querySelector('.chart-period-chg'));
    });
  });
}

async function toggleChart(bk, btn) {
  const panel = document.getElementById(`chart-${bk}`);
  if (!panel) return;
  if (chartExpandedSet.has(bk)) {
    chartExpandedSet.delete(bk);
    panel.style.display = 'none';
    btn.classList.remove('active');
    return;
  }
  chartExpandedSet.add(bk);
  btn.classList.add('active');
  panel.style.display = 'block';
  bindChartPanel(bk, panel);
  const rangeLabel = chartRangeMap[bk] || CHART_RANGES[0].label;
  const range = CHART_RANGES.find(r => r.label === rangeLabel) || CHART_RANGES[0];
  await loadChart(bk, range, panel.querySelector('.chart-svg-wrap'), panel.querySelector('.chart-period-chg'));
}

// ── 格式化 ──
function fmt(val, digits = 2) {
  if (val === undefined || val === null || val === '-') return '—';
  return Number(val).toFixed(digits);
}

function fmtAmount(val) {
  if (!val || val === '-') return '—';
  const n = Number(val);
  if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(2) + '万';
  return n.toFixed(0);
}

function fmtFlow(val) {
  if (!val || val === '-') return '—';
  const n = Number(val);
  const abs = Math.abs(n);
  const sign = n >= 0 ? '+' : '-';
  if (abs >= 1e8) return sign + (abs / 1e8).toFixed(2) + '亿';
  if (abs >= 1e4) return sign + (abs / 1e4).toFixed(2) + '万';
  return sign + abs.toFixed(0);
}

function renderStockPanel(bk, stocks) {
  const panel = document.getElementById(`stocks-${bk}`);
  if (!panel) return;

  if (!stocks.length) {
    panel.innerHTML = '<div class="stock-empty">暂无数据</div>';
    return;
  }

  const etf = typeof SECTOR_ETFS !== 'undefined' ? SECTOR_ETFS[bk] : null;
  const reportDate = rosterMap[bk]?.reportDate || (typeof DEFAULT_ROSTER_REPORT !== 'undefined' ? DEFAULT_ROSTER_REPORT : '');
  const pinTag = etf?.pin?.length ? ' + 新股龙头' : '';
  const metaHtml = etf
    ? `<div class="stock-meta"><span>${etf.code ? `对标 ${etf.name} (${etf.code})${pinTag}` : etf.name}</span><span>${etf.code ? (reportDate ? `${reportDate} 重仓` : '') : (etf.note || '')}</span></div>`
    : '';

  panel.innerHTML = metaHtml + stocks.map(s => {
    const chg = Number(s.f3);
    const isUp = chg > 0;
    const cls = isNaN(chg) || chg === 0 ? 'flat' : isUp ? 'up' : 'down';
    const chgText = isNaN(chg) ? '—' : (isUp ? '+' : '') + chg.toFixed(2) + '%';
    const price = s.f2 !== undefined && isFinite(Number(s.f2)) ? Number(s.f2).toFixed(2) : '—';
    const weight = Number(s.weight) > 0 ? Number(s.weight).toFixed(1) + '%' : '';
    const code = s.f12 || '';
    let exchange, exCls;
    if (isHkStock(code, s.f13)) {
      exchange = '港';
      exCls = 'ex-hk';
    } else if (/^(6|900)/.test(code)) {
      exchange = code.startsWith('688') ? '科创' : '沪';
      exCls = code.startsWith('688') ? 'ex-star' : 'ex-sh';
    } else if (/^[023]/.test(code)) {
      exchange = code.startsWith('30') ? '创业' : '深';
      exCls = code.startsWith('30') ? 'ex-cy' : 'ex-sz';
    } else {
      exchange = '北';
      exCls = 'ex-bj';
    }
    return `
      <div class="stock-row">
        <span class="stock-exchange ${exCls}">${exchange}</span>
        <span class="stock-code">${code || '—'}</span>
        <span class="stock-name">${s.f14 || '—'}</span>
        <span class="stock-weight" title="ETF持仓占比">${weight}</span>
        <span class="stock-price">${price}</span>
        <span class="stock-chg ${cls}">${chgText}</span>
      </div>`;
  }).join('');
}

async function toggleStocks(bk, btn) {
  const panel = document.getElementById(`stocks-${bk}`);
  if (!panel) return;

  if (expandedSet.has(bk)) {
    expandedSet.delete(bk);
    panel.style.display = 'none';
    btn.classList.remove('expanded');
    return;
  }

  expandedSet.add(bk);
  btn.classList.add('expanded');
  panel.style.display = 'block';

  if (!stockCache[bk]) {
    panel.innerHTML = '<div class="stock-empty">加载中…</div>';
    try {
      if (!rosterMap[bk]?.items?.length) {
        await fetchRosterOne(bk);
      }
      await fetchAllWeightedFromTencent([bk]);
      paintRowChg(bk);
      renderStockPanel(bk, stockCache[bk] || []);
    } catch {
      panel.innerHTML = '<div class="stock-empty error">加载失败</div>';
    }
  } else {
    renderStockPanel(bk, stockCache[bk]);
  }
}

function setStatus(text) {
  document.getElementById('update-time').textContent = text;
}

function fmtClock(ts) {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function paintRowChg(bk) {
  const wrap = document.querySelector(`.row-wrap[data-bk="${bk}"]`);
  if (!wrap) return;
  const cell = wrap.querySelector('.col-chg');
  const pct = weightedChgMap[bk];
  const cls = (pct == null || isNaN(pct)) ? 'flat' : pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
  const txt = (pct == null || isNaN(pct)) ? '—' : (pct > 0 ? '+' : '') + fmt(pct) + '%';
  cell.className = `col-chg ${cls}`;
  cell.innerHTML = `<span class="chg-text">${txt}</span>`;
}

// ── 主刷新流程：腾讯批量拉全部成分股行情 + 东财仅 1 个资金流请求（并行 + 容错降级） ──
let refreshing = false;

function buildFallbackRows() {
  const prevByBk = Object.fromEntries(rawData.map(d => [d.f12, d]));
  return ALL_BKS.map(bk => prevByBk[bk] || {
    f12: bk, f14: CUSTOM_SECTORS[bk], f3: null, f6: null, f62: null,
  });
}

async function fetchData() {
  if (refreshing) return;
  refreshing = true;
  const btn = document.getElementById('refresh-btn');
  btn.disabled = true;
  const list = document.getElementById('list');
  if (!rawData.length) list.innerHTML = '<div class="loading">加载中…</div>';
  setStatus('刷新中…');

  try {
    const [qtRes, emRes] = await Promise.allSettled([
      fetchAllWeightedFromTencent(ALL_BKS),
      fetchEmJson(SECTOR_FLOW_URL + '&_=' + Date.now()),
    ]);

    const qtOk = qtRes.status === 'fulfilled' && qtRes.value > 0;
    const emDiff = emRes.status === 'fulfilled' ? (emRes.value?.data?.diff || []) : [];
    const emOk = emDiff.length > 0;

    if (!qtOk && !emOk) {
      throw new Error('both sources failed');
    }

    if (emOk) {
      rawData = emDiff.map(d => ({ ...d, f14: CUSTOM_SECTORS[d.f12] || d.f14 }));
    } else {
      rawData = buildFallbackRows();
    }

    render();
    lastFetchTs = Date.now();
    const note = !emOk ? ' (资金流暂缺)' : !qtOk ? ' (等权回退)' : '';
    setStatus(fmtClock(lastFetchTs) + note);
    saveCache();

    // 不阻塞主界面，后台低频增量同步缺失/过期的成分股名单
    syncStaleRostersInBackground();
  } catch {
    if (!rawData.length) list.innerHTML = '<div class="loading error">加载失败，请检查网络</div>';
    setStatus('加载失败');
  } finally {
    refreshing = false;
    btn.disabled = false;
  }
}

function render() {
  const data = [...rawData].sort((a, b) => {
    const va = (sortCol === 'f3' ? chgOf(a) : Number(a[sortCol])) || 0;
    const vb = (sortCol === 'f3' ? chgOf(b) : Number(b[sortCol])) || 0;
    return sortDir === 'desc' ? vb - va : va - vb;
  });

  const list = document.getElementById('list');

  // 保存滚动位置
  const listScrollTop = list.scrollTop;
  const panelScrollTops = {};
  expandedSet.forEach(bk => {
    const panel = document.getElementById(`stocks-${bk}`);
    if (panel) panelScrollTops[bk] = panel.scrollTop;
  });

  list.innerHTML = '';

  data.forEach((d, i) => {
    const bk = d.f12;
    const hasWeighted = bk in weightedChgMap && weightedChgMap[bk] != null;
    const chg = hasWeighted ? weightedChgMap[bk] : (d.f3 != null ? Number(d.f3) : null);
    const isUp = chg > 0;
    const isFlat = chg === 0 || chg == null || isNaN(chg);
    const cls = isFlat ? 'flat' : isUp ? 'up' : 'down';
    const chgText = (chg == null || isNaN(chg)) ? '—' : (isUp ? '+' : '') + fmt(chg) + '%';
    const flow = Number(d.f62);
    const flowCls = !d.f62 || d.f62 === '-' || isNaN(flow) ? '' : flow > 0 ? 'flow-up' : 'flow-down';
    const isExpanded = expandedSet.has(bk);

    const wrap = document.createElement('div');
    wrap.className = 'row-wrap';
    wrap.dataset.bk = bk;
    wrap.innerHTML = `
      <div class="row">
        <span class="col-rank">${i + 1}</span>
        <span class="col-name">${d.f14 || '—'}</span>
        <span class="col-chg ${cls}"><span class="chg-text">${chgText}</span></span>
        <span class="col-amount">${fmtAmount(d.f6)}</span>
        <span class="col-flow ${flowCls}">${fmtFlow(d.f62)}</span>
        <button class="chart-btn${chartExpandedSet.has(bk) ? ' active' : ''}" data-bk="${bk}" title="走势图">∿</button>
        <button class="expand-btn${isExpanded ? ' expanded' : ''}" data-bk="${bk}" title="查看成分股">▾</button>
      </div>
      <div class="chart-panel" id="chart-${bk}" style="display:${chartExpandedSet.has(bk) ? 'block' : 'none'}">
        <div class="chart-range-bar">
          ${CHART_RANGES.map(r => `<button class="crb${(chartRangeMap[bk] || CHART_RANGES[0].label) === r.label ? ' active' : ''}" data-range="${r.label}">${r.label}</button>`).join('')}
          <span class="chart-period-chg flat"></span>
        </div>
        <div class="chart-svg-wrap"></div>
      </div>
      <div class="stock-panel" id="stocks-${bk}" style="display:${isExpanded ? 'block' : 'none'}"></div>
    `;

    list.appendChild(wrap);

    if (isExpanded && stockCache[bk]) {
      renderStockPanel(bk, stockCache[bk]);
    }
  });

  // 绑定展开按钮事件
  list.querySelectorAll('.expand-btn').forEach(btn => {
    btn.addEventListener('click', () => toggleStocks(btn.dataset.bk, btn));
  });

  // 绑定走势图按钮
  list.querySelectorAll('.chart-btn').forEach(btn => {
    btn.addEventListener('click', () => toggleChart(btn.dataset.bk, btn));
  });

  // 还原滚动位置
  list.scrollTop = listScrollTop;
  expandedSet.forEach(bk => {
    if (panelScrollTops[bk] == null) return;
    const panel = document.getElementById(`stocks-${bk}`);
    if (panel) panel.scrollTop = panelScrollTops[bk];
  });

  // 恢复已展开的走势图
  data.forEach(d => {
    const bk = d.f12;
    if (!chartExpandedSet.has(bk)) return;
    const panel = document.getElementById(`chart-${bk}`);
    if (!panel) return;
    bindChartPanel(bk, panel);
    const rangeLabel = chartRangeMap[bk] || CHART_RANGES[0].label;
    const range = CHART_RANGES.find(r => r.label === rangeLabel) || CHART_RANGES[0];
    const svgWrap = panel.querySelector('.chart-svg-wrap');
    const chgEl = panel.querySelector('.chart-period-chg');
    const cachedFull = chartCache[bk];
    if (cachedFull) {
      const sliced = sliceChartByRange(cachedFull, range);
      updateChgEl(chgEl, sliced);
      renderChartSvg(bk, sliced, svgWrap);
    } else {
      loadChart(bk, range, svgWrap, chgEl);
    }
  });
}

document.getElementById('refresh-btn').addEventListener('click', () => { refreshAll(); });

document.querySelectorAll('.sortable').forEach(th => {
  th.addEventListener('click', () => {
    const col = th.dataset.col;
    if (sortCol === col) {
      sortDir = sortDir === 'desc' ? 'asc' : 'desc';
    } else {
      sortCol = col;
      sortDir = 'desc';
    }
    document.querySelectorAll('.sortable').forEach(el => {
      el.classList.remove('active', 'asc', 'desc');
    });
    th.classList.add('active', sortDir);
    render();
  });
});

function refreshAll() {
  fetchIndices();
  fetchData();
}

// 缓存新鲜就直接渲染；过期或没缓存才拉数据
const cached = loadCache();
if (cached) {
  indicesMap = cached.indices || {};
  rawData = cached.rawData;
  lastFetchTs = cached.ts;
  Object.assign(weightedChgMap, cached.weighted || {});
  Object.assign(stockCache, cached.stocks || {});
  renderIndices();
  render();
  setStatus(fmtClock(cached.ts) + (isTradingNow() ? ' (缓存)' : ' (休市)'));
  // 补齐缓存里缺少的指数；A 股休市时也单独刷新仍在变动的境外指数（全走腾讯，不碰东财）
  const missingIndex = INDICES.some(idx => !indicesMap[idx.code]);
  if (missingIndex || (!isTradingNow() && Date.now() - cached.ts > CACHE_TTL)) fetchIndices();
} else {
  refreshAll();
}
