// 节点面板 · Egern 版（对标 Stash 主面板“经典中号”布局）
// Egern 原生 generic 脚本：入口是 export default async function(ctx)，
// 返回一个 Widget DSL 对象，Egern 把它渲染成 iOS 小组件。
//
// 先说清楚能做什么、做不了什么（依据：Egern 官方 JavaScript API 文档
// https://www.egernapp.com/docs/javascript-api/ 与小组件文档
// https://egernapp.com/zh-CN/docs/configuration/widgets/）：
//   能做：出口 IP + IPPure 健康分、延迟实测与历史折线（ctx.storage 持久化）、
//         订阅用量（Env 填 SUB_URL 后读 Subscription-Userinfo 响应头）、
//         点小组件打开 Egern 连接列表（DSL 的 url 属性 + egern:/connections）。
//   做不了：
//     - 读当前节点名：ctx 只给 widgetFamily / env / app 版本 / 设备网络信息，
//       没有当前节点、策略组、运行模式；所以节点名只显示 Env 里填的 POLICY，
//       没填就显示“当前节点”，归属用 IPPure 的地区/运营商实测回填。
//     - 切节点、切模式：JS API 里没有切换接口；URL Scheme 也只有
//       启动/停止、新增配置/代理/策略组/订阅/规则/模块、打开连接列表，
//       没有“选中某个节点/改模式”的 scheme。
//     - 读实时/累计流量：JS API 全文没有 traffic 相关接口；Egern 也没有
//       Stash 那种本地 HTTP 控制接口（http://127.0.0.1:9090 的 /proxies、
//       /stash/speed 等），所以流量只能去 Egern App 里的连接列表看。
//     - 26 种样式：只做经典中号为主 + 小号三行 + 大号补充信息。
//
// Env：
//   POLICY   可选，策略名，填了就固定测这个策略（要和 Egern 里的策略名一字不差），留空测当前节点
//   SUB_URL  可选，订阅地址，填了才显示用量（只读响应头，不把链接写进文件）
//   SUB_NAME 可选，订阅显示名
//
// 数据源：IPPure https://my.ippure.com/v1/info（公开接口，不用 token）
//   健康分 = 100 - IPPure 系数（fraudScore，0-100，越高风险越大）
// 如果 IPPure 没给系数（例如出口是 IPv6），会用 ipinfo + ip-api 兜底算分。

function riskText(fraud) {
  if (fraud <= 15) return '极低风险';
  if (fraud <= 25) return '低风险';
  if (fraud <= 40) return '轻度风险';
  if (fraud <= 50) return '中轻度风险';
  if (fraud <= 70) return '中度风险';
  if (fraud <= 90) return '高风险';
  return '极高风险';
}

function gradeText(score) {
  if (score >= 90) return { label: '非常干净', advice: '放心用，注册重要账号也可以', color: '#34C759' };
  if (score >= 70) return { label: '比较干净', advice: '可以用', color: '#34C759' };
  if (score >= 50) return { label: '一般', advice: '重要账号慎用', color: '#FF9500' };
  if (score >= 30) return { label: '比较脏', advice: '重要账号别用', color: '#FF9500' };
  return { label: '很脏', advice: '别用这个节点', color: '#FF3B30' };
}

const HOSTING_KEYWORDS = [
  'hytron', 'akile', 'squirrel', 'reliablesite', '1gservers', 'hostus',
  'choopa', 'vultr', 'digitalocean', 'linode', 'akamai', 'ovh', 'hetzner',
  'contabo', 'amazon', 'google cloud', 'microsoft', 'azure',
  'alibaba cloud', 'tencent cloud', 'novamatrix', 'm247', 'datacamp',
  'leaseweb', 'hosting', 'datacenter', 'data center', 'cloud', 'server',
];

function fallbackScore(api, info) {
  let score = 100;
  const hosting = api ? api.hosting === true : false;
  const proxy = api ? api.proxy === true : false;
  const mobile = api ? api.mobile === true : false;
  const orgText = [
    info && info.org ? info.org : '',
    api && api.isp ? api.isp : '',
    api && api.org ? api.org : '',
  ].join(' ').toLowerCase();
  const knownHosting = HOSTING_KEYWORDS.some((k) => orgText.includes(k));
  if (hosting) score -= 55;
  else if (knownHosting) score -= 50;
  if (proxy) score -= 45;
  if (mobile) score -= 10;
  if (!info || !api) score -= 10;
  return { score: Math.max(0, score), hosting, proxy, mobile, knownHosting };
}

function fmtSize(bytes) {
  if (!isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(0) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

function parseUserinfo(header) {
  const m = {};
  String(header).split(';').forEach((part) => {
    const kv = part.trim().split('=');
    if (kv.length === 2) m[kv[0].trim()] = Number(kv[1].trim());
  });
  if (!isFinite(m.total) || m.total <= 0) return null;
  return { upload: m.upload || 0, download: m.download || 0, total: m.total, expire: m.expire || 0 };
}

const SPARKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇'];
function sparkline(vals) {
  const nums = vals.filter((v) => typeof v === 'number');
  if (!nums.length) return '暂无历史';
  const max = Math.max.apply(null, nums);
  const min = Math.min.apply(null, nums);
  const range = max - min || 1;
  return vals.map((v) => (v === null || v === undefined ? '·' : SPARKS[Math.min(6, Math.floor(((v - min) / range) * 6))])).join('');
}

function loadJSON(ctx, key) {
  try {
    if (!ctx.storage || typeof ctx.storage.getJSON !== 'function') return null;
    const v = ctx.storage.getJSON(key);
    return v === undefined ? null : v;
  } catch (e) {
    return null;
  }
}

function saveJSON(ctx, key, value) {
  try {
    if (ctx.storage && typeof ctx.storage.setJSON === 'function') ctx.storage.setJSON(key, value);
  } catch (e) { /* 忽略持久化失败 */ }
}

function errorWidget(message) {
  return {
    type: 'widget',
    padding: 16,
    gap: 6,
    backgroundColor: '#1C1C1E',
    children: [
      { type: 'text', text: '节点面板加载失败', font: { size: 'headline', weight: 'bold' }, textColor: '#FF3B30' },
      { type: 'text', text: message, font: { size: 'caption1' }, textColor: '#AEAEB2' },
    ],
  };
}

export default async function (ctx) {
  try {
    const env = ctx.env || {};
    const policy = typeof env.POLICY === 'string' && env.POLICY.trim() ? env.POLICY.trim() : null;
    const subUrl = typeof env.SUB_URL === 'string' && env.SUB_URL.trim() ? env.SUB_URL.trim() : null;
    const subName = typeof env.SUB_NAME === 'string' && env.SUB_NAME.trim() ? env.SUB_NAME.trim() : '订阅';

    const nodeName = policy || '当前节点';
    const opts = { timeout: 5000, headers: { Accept: 'application/json' } };
    if (policy) opts.policy = policy;

    const fetchJson = async (url, o) => {
      try {
        const resp = await ctx.http.get(url, o || opts);
        if (!resp || resp.status !== 200) return null;
        return await resp.json();
      } catch (e) {
        return null;
      }
    };

    // 延迟实测：对一个极小的 204 接口计时，主备两个目标
    const probeLatency = async () => {
      const targets = ['https://www.google.com/generate_204', 'https://cp.cloudflare.com/generate_204'];
      for (const url of targets) {
        try {
          const t0 = Date.now();
          const resp = await ctx.http.get(url, opts);
          const ms = Date.now() - t0;
          if (resp && resp.status >= 200 && resp.status < 300) return ms;
        } catch (e) { /* 换下一个目标 */ }
      }
      return null;
    };

    // 订阅用量：只读 Subscription-Userinfo 响应头
    const fetchSub = async () => {
      if (!subUrl) return null;
      try {
        const resp = await ctx.http.get(subUrl, { timeout: 8000, headers: { Accept: '*/*' } });
        if (!resp) return { error: '无响应' };
        const h = resp.headers && typeof resp.headers.get === 'function'
          ? resp.headers.get('subscription-userinfo') : null;
        if (!h) return { error: '订阅未返回用量信息' };
        const info = parseUserinfo(h);
        return info ? { info } : { error: '用量头解析失败' };
      } catch (e) {
        return { error: '订阅读取失败' };
      }
    };

    // 三路并行，各自有自己的超时，总耗时取最慢的一路（<20 秒上限）
    const [pure, latency, sub] = await Promise.all([
      fetchJson('https://my.ippure.com/v1/info'),
      probeLatency(),
      fetchSub(),
    ]);

    let ip = pure && pure.ip ? pure.ip : null;
    let fraud = pure && typeof pure.fraudScore === 'number' ? pure.fraudScore : null;
    let score = null;
    let source = 'IPPure';
    let ipSource = '';
    let ipAttr = '';
    let place = '';
    let org = '';

    if (pure) {
      place = [pure.countryCode || pure.country || '', pure.region || '', pure.city || ''].filter(Boolean).join(' ');
      org = pure.asOrganization || '';
      if (pure.asn) org = org ? org + ' AS' + pure.asn : 'AS' + pure.asn;
      if (typeof pure.isBroadcast === 'boolean') ipSource = pure.isBroadcast ? '广播IP' : '原生IP';
      const dc = pure.isDatacenter || pure.isDataCenter || pure.isDC || pure.datacenter;
      if (dc === true) ipAttr = '机房IP';
      else if (pure.isResidential === true) ipAttr = '住宅IP';
      else if (pure.isResidential === false) ipAttr = '机房IP';
      if (pure.isMobile === true) ipAttr = '移动IP';
    }

    if (fraud !== null) {
      score = Math.max(0, 100 - fraud);
    } else {
      // 兜底：IPPure 没给分（常见于 IPv6 出口），用 ipinfo + ip-api 算
      const [info, api] = await Promise.all([
        fetchJson('https://ipinfo.io/json'),
        fetchJson('https://ip-api.com/json?lang=zh-CN'),
      ]);
      if (!ip) ip = (info && info.ip) || (api && api.query) || null;
      if (!ip) return errorWidget('IPPure 和备用接口都没返回数据，请确认节点已连通再试一次。');
      if (!place) place = [info && info.country, info && info.region, info && info.city].filter(Boolean).join(' ');
      if (!org) org = (info && info.org) || (api && (api.as || api.org)) || '';
      if (!ipAttr) {
        const fb = fallbackScore(api, info);
        score = fb.score;
        ipAttr = fb.mobile ? '移动IP' : (fb.hosting || fb.knownHosting) ? '机房IP' : '住宅IP';
      } else {
        score = fallbackScore(api, info).score;
      }
      if (!ipSource) ipSource = '未知';
      source = '备用算法（IPPure 没给分）';
    }

    const g = gradeText(score);
    const family = ctx.widgetFamily || 'systemMedium';
    const now = new Date().toISOString();
    const refresh = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    // 延迟历史：最近 24 次，存 ctx.storage，算平均与可用率
    let hist = loadJSON(ctx, 'egern-panel-latency');
    if (!Array.isArray(hist)) hist = [];
    hist.push({ t: Date.now(), ms: latency });
    hist = hist.slice(-24);
    saveJSON(ctx, 'egern-panel-latency', hist);
    const okHist = hist.filter((h) => typeof h.ms === 'number');
    const avg = okHist.length ? Math.round(okHist.reduce((a, h) => a + h.ms, 0) / okHist.length) : null;
    const avail = hist.length ? Math.round((okHist.length / hist.length) * 100) : 0;
    const spark = sparkline(hist.slice(-14).map((h) => h.ms));

    // 订阅用量行
    let subLines = [];
    if (subUrl) {
      if (sub && sub.info) {
        const used = sub.info.upload + sub.info.download;
        const total = sub.info.total;
        const pct = Math.round((used / total) * 100);
        const remain = Math.max(0, total - used);
        let expireText = '无到期日';
        let daysLeft = null;
        if (sub.info.expire > 0) {
          const expDate = new Date(sub.info.expire * 1000);
          expireText = expDate.toISOString().slice(0, 10);
          daysLeft = Math.ceil((sub.info.expire * 1000 - Date.now()) / 86400000);
        }
        // 日均估算：按每天存的用量快照算（至少跨 1 天才有意义）
        let snaps = loadJSON(ctx, 'egern-panel-sub');
        if (!Array.isArray(snaps)) snaps = [];
        const today = new Date().toISOString().slice(0, 10);
        const idx = snaps.findIndex((s) => s.d === today);
        if (idx >= 0) snaps[idx] = { d: today, used };
        else snaps.push({ d: today, used });
        snaps = snaps.slice(-14);
        saveJSON(ctx, 'egern-panel-sub', snaps);
        let dailyAvg = null;
        if (snaps.length >= 2) {
          const first = snaps[0];
          const last = snaps[snaps.length - 1];
          const daySpan = Math.max(1, Math.round((new Date(last.d) - new Date(first.d)) / 86400000));
          if (daySpan >= 1 && last.used > first.used) dailyAvg = (last.used - first.used) / daySpan;
        }
        subLines.push({
          type: 'text',
          text: subName + '：已用 ' + fmtSize(used) + ' / 共 ' + fmtSize(total) + '（' + pct + '%）· 剩 ' + fmtSize(remain),
          font: { size: 'caption1' }, textColor: '#FFFFFF',
        });
        let subLine2 = '到期：' + expireText + (daysLeft === null ? '' : daysLeft < 0 ? '（已过期）' : ' · 剩 ' + daysLeft + ' 天');
        if (dailyAvg !== null) subLine2 += ' · 日均约 ' + fmtSize(dailyAvg);
        subLines.push({ type: 'text', text: subLine2, font: { size: 'caption1' }, textColor: '#AEAEB2' });
      } else {
        subLines.push({
          type: 'text',
          text: subName + '：' + (sub && sub.error ? sub.error : '读取失败'),
          font: { size: 'caption1' }, textColor: '#FF9500',
        });
      }
    }

    const latencyText = latency === null ? '测速失败' : latency + 'ms';

    // 小号 / 锁屏：只放最关键的三行
    if (family === 'systemSmall' || family === 'accessoryCircular' || family === 'accessoryRectangular' || family === 'accessoryInline') {
      const children = [
        { type: 'text', text: nodeName, font: { size: 'headline', weight: 'bold' }, textColor: '#FFFFFF' },
        { type: 'text', text: '健康分 ' + score + '分 · ' + g.label, font: { size: 'subheadline', weight: 'semibold' }, textColor: g.color },
        { type: 'text', text: '延迟 ' + latencyText, font: { size: 'caption1' }, textColor: '#AEAEB2' },
      ];
      return { type: 'widget', padding: 16, gap: 6, backgroundColor: '#1C1C1E', refreshAfter: refresh, url: 'egern:/connections', children };
    }

    // 中号经典面板（默认）与大号
    const children = [
      { type: 'text', text: nodeName, font: { size: 'title2', weight: 'bold' }, textColor: '#FFFFFF' },
      { type: 'text', text: '健康分 ' + score + '分 · ' + g.label + ' · ' + g.advice, font: { size: 'subheadline', weight: 'semibold' }, textColor: g.color },
      { type: 'text', text: '延迟 ' + latencyText + ' · 平均 ' + (avg === null ? '—' : avg + 'ms') + ' · 可用率 ' + avail + '%', font: { size: 'caption1' }, textColor: '#FFFFFF' },
      { type: 'text', text: '延迟历史 ' + spark, font: { size: 'caption1' }, textColor: '#AEAEB2' },
      { type: 'text', text: 'IP: ' + ip + '　' + (place || '未知地区'), font: { size: 'caption1' }, textColor: '#AEAEB2' },
      { type: 'text', text: '运营商：' + (org || '未知'), font: { size: 'caption1' }, textColor: '#FFFFFF' },
    ];
    if (!policy) {
      children.push({ type: 'text', text: '节点名 Egern 未提供，Env 填 POLICY 可指定策略', font: { size: 'caption2' }, textColor: '#8E8E93' });
    }
    children.push.apply(children, subLines);
    if (family === 'systemLarge' || family === 'systemExtraLarge') {
      children.push(
        { type: 'text', text: 'IP来源：' + (ipSource || '未知') + '　IP属性：' + (ipAttr || '未知'), font: { size: 'caption1' }, textColor: '#FFFFFF' },
      );
      if (fraud !== null) {
        children.push({ type: 'text', text: 'IPPure系数：' + fraud + '% ' + riskText(fraud), font: { size: 'caption1' }, textColor: '#FFFFFF' });
      }
      children.push({ type: 'text', text: '数据来源：' + source + (policy ? ' · 策略：' + policy : ''), font: { size: 'caption1' }, textColor: '#AEAEB2' });
    }
    children.push({ type: 'date', date: now, format: 'relative', font: { size: 'caption2' }, textColor: '#AEAEB2' });

    return {
      type: 'widget',
      padding: 16,
      gap: 6,
      backgroundColor: '#1C1C1E',
      refreshAfter: refresh,
      url: 'egern:/connections',
      children,
    };
  } catch (e) {
    return errorWidget('脚本出错了：' + (e && e.message ? e.message : '未知错误'));
  }
}
