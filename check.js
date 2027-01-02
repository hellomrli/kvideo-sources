// KVideo 采集源每日巡检
// 用法: node check.js [搜索关键字] [--dry-run]
// 输入: sources.json (主档)  输出: full.json / clean.json / lite.json / report.md / history.json

const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const SOURCES_PATH = path.join(ROOT, "sources.json");
const HISTORY_PATH = path.join(ROOT, "history.json");
const FULL_PATH = path.join(ROOT, "full.json");
const CLEAN_PATH = path.join(ROOT, "clean.json");
const LITE_PATH = path.join(ROOT, "lite.json");
const REPORT_PATH = path.join(ROOT, "report.md");

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes("--dry-run");
const SEARCH_KEYWORD = argv.find((a) => !a.startsWith("--")) || "斗罗大陆";

const TIMEOUT_MS = 12000;
const MAX_RETRY = 3;
const CONCURRENCY = 8;
const MIN_PASS_GUARD = 10; // 全网异常防雪崩保护: 正常巡检可用数低于下限时拒绝覆盖产物
// 与 KVideo 客户端 (lib/api/search-api.ts) 保持一致的 User-Agent
const UA = "Mozilla/5.0";

// 官采网页链接(无直链/m3u8, KVideo 无法直接播放)
const OFFICIAL_WEB_RE = /^https?:\/\/[^/]*?(iqiyi\.com|v\.qq\.com|youku\.com|mgtv\.com|bilibili\.com|sohu\.com|le\.com)\//i;
// 通用播放器标识不参与跨站指纹镜像归并
const GENERIC_PLAY_FROM = new Set(["m3u8", "ckplayer", "mahua", "yun", "mp4", "dplayer", "xgplayer"]);

const sources = JSON.parse(fs.readFileSync(SOURCES_PATH, "utf-8"));
let history = fs.existsSync(HISTORY_PATH)
  ? JSON.parse(fs.readFileSync(HISTORY_PATH, "utf-8"))
  : [];

// 校验主档 id 唯一性
{
  const seenIds = new Set();
  for (const s of sources) {
    if (!s.id || !s.baseUrl) {
      console.error("❌ sources.json 存在缺少 id 或 baseUrl 的记录");
      process.exit(1);
    }
    if (seenIds.has(s.id)) {
      console.error(`❌ sources.json 存在重复 id: ${s.id}`);
      process.exit(1);
    }
    seenIds.add(s.id);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sepOf = (u) => (u.includes("?") ? "&" : "?");

async function fetchJsonOnce(url) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": UA, Accept: "application/json,*/*" },
      redirect: "follow",
    });
    const text = await res.text();
    const ms = Date.now() - t0;
    const retryAfterSec = Number(res.headers.get("retry-after"));
    let data = null;
    try {
      data = JSON.parse(text.trim());
    } catch {}
    return {
      ok: res.ok && data !== null && typeof data === "object",
      httpOk: res.ok,
      status: res.status,
      ms,
      retryAfterMs: Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.min(retryAfterSec * 1000, 10000) : 0,
      data,
      body: text.slice(0, 120).replace(/\s+/g, " "),
    };
  } catch (e) {
    return {
      ok: false,
      httpOk: false,
      status: 0,
      ms: Date.now() - t0,
      error: e.name === "AbortError" ? "timeout" : e.cause?.code || e.message,
      data: null,
      body: "",
    };
  } finally {
    clearTimeout(timer);
  }
}

// 带 429/5xx 与网络异常退避重试的 JSON 请求
async function fetchJson(url, retries = MAX_RETRY) {
  let res = null;
  let retried = false;
  for (let attempt = 1; attempt <= retries; attempt++) {
    res = await fetchJsonOnce(url);
    const shouldRetry =
      res.status === 0 ||
      res.status === 429 ||
      res.status === 502 ||
      res.status === 503 ||
      res.status === 504;
    if (!shouldRetry || attempt === retries) break;
    retried = true;
    const waitMs = res.retryAfterMs || (res.status === 429 ? 2000 * attempt : 1000 * attempt);
    await sleep(waitMs);
  }
  return { ...res, retried };
}

// 从列表最新影片名中抽取一个用于验证搜索接口的真实关键词(供成人组使用)
function pickSampleKeyword(list) {
  for (const item of list || []) {
    const name = String(item?.vod_name || "").trim();
    const zh = name.match(/[\u4e00-\u9fa5]{2,4}/);
    if (zh) return zh[0];
    const alnum = name.match(/[A-Za-z]{2,6}-?\d{2,4}/);
    if (alnum) return alnum[0];
  }
  return "";
}

// 校验搜索结果是否真正响应了关键词过滤(拦截忽略 wd 参数的伪搜索站)
function isRealSearchHit(detailData, kw, listTotal, listArr) {
  const hits = Array.isArray(detailData?.list) ? detailData.list : [];
  if (hits.length === 0) return false;
  const searchTotal = Number(detailData?.total);
  // 拦截完全忽略 wd、原封不动吐回全库首页的伪搜索(防止成人组抽站内首条片名时被骗过)
  if (
    Number.isFinite(searchTotal) &&
    listTotal > 50 &&
    searchTotal === listTotal &&
    hits.length >= 3 &&
    listArr.length >= 3 &&
    hits.slice(0, 3).every((it, i) => String(it?.vod_id) === String(listArr[i]?.vod_id))
  ) {
    return false;
  }
  const low = kw.toLowerCase();
  const textMatch = hits.some((it) => {
    const hay = `${it?.vod_name || ""} ${it?.vod_sub || ""} ${it?.vod_en || ""} ${it?.vod_content || ""}`.toLowerCase();
    return hay.includes(low);
  });
  if (textMatch) return true;
  // 部分站点按繁体/拼音/演员命中，若过滤后总数明显小于全库也视为真实搜索
  if (Number.isFinite(searchTotal) && searchTotal > 0 && listTotal > 100 && searchTotal < listTotal * 0.5) {
    return true;
  }
  return false;
}

// 检查 vod_play_url 是否包含 KVideo 可直接播放的媒体链接(排除纯官采网页)
function inspectPlayable(item) {
  if (!item) return { playable: false, playFrom: "" };
  const rawUrls = String(item.vod_play_url || "");
  const rawFrom = String(item.vod_play_from || "");
  const urls = rawUrls.match(/https?:\/\/[^#\s$"'<>]+/gi) || [];
  const hasDirect = urls.some((u) => !OFFICIAL_WEB_RE.test(u));
  const fromParts = rawFrom.split("$$$").map((s) => s.trim()).filter(Boolean);
  const m3u8From = fromParts.find((f) => /m3u8/i.test(f));
  return {
    playable: hasDirect,
    playFrom: (m3u8From || fromParts[0] || "").toLowerCase(),
  };
}

// 综合检测:
// 1. ac=list 验证连通性、KVideo 兼容 code 与库规模
// 2. ac=detail&wd=&pg=1 按 KVideo 真实搜索口径验证(成人组自动抽站内词防误杀)
// 3. 校验真搜索过滤 + 有效播放地址(若搜索未带 vod_play_url 则补查 ac=detail&ids=)
async function testSource(item) {
  if (item.enabled === false) {
    return { pass: false, reason: "手动禁用", manual: true, total: null, ms: null, playFrom: "" };
  }

  const sep = sepOf(item.baseUrl);
  const list = await fetchJson(`${item.baseUrl}${sep}ac=list`);
  if (!list.ok) {
    if (list.status === 429) return { pass: false, reason: "触发限流(429)", total: null, ms: list.ms, playFrom: "" };
    if (list.status === 403) return { pass: false, reason: "接口被拦截(403)", total: null, ms: list.ms, playFrom: "" };
    if (list.status >= 400) return { pass: false, reason: `HTTP ${list.status}`, total: null, ms: list.ms, playFrom: "" };
    if (list.httpOk && !list.data) return { pass: false, reason: "非JSON响应", total: null, ms: list.ms, playFrom: "" };
    return { pass: false, reason: "超时/宕机", total: null, ms: list.ms, playFrom: "" };
  }

  const ld = list.data;
  if (ld.code !== undefined && ld.code !== 1 && ld.code !== 0) {
    return { pass: false, reason: `接口返回 code=${ld.code}`, total: null, ms: list.ms, playFrom: "" };
  }

  const total = Number(ld.total);
  const listArr = Array.isArray(ld.list) ? ld.list : [];
  if (!Number.isFinite(total) || total <= 0 || listArr.length === 0) {
    return { pass: false, reason: "库为空", total: 0, ms: list.ms, playFrom: "" };
  }

  // 对易触发频控的站点在列表与搜索之间留温和间隔
  if (list.retried || /\/api\/json\.php/i.test(item.baseUrl)) {
    await sleep(1200);
  }

  // 普通组使用指定关键词; 成人组优先从站内最新片名抽词, 避免拿普通影视剧名误杀成人源
  const group = item.group || "normal";
  const kw = group === "premium" ? pickSampleKeyword(listArr) || SEARCH_KEYWORD : SEARCH_KEYWORD;
  const detail = await fetchJson(
    `${item.baseUrl}${sep}ac=detail&wd=${encodeURIComponent(kw)}&pg=1`
  );

  if (!detail.ok) {
    if (detail.status === 429) return { pass: false, reason: "搜索限流(429)", total, ms: list.ms, playFrom: "" };
    if (detail.status === 403) return { pass: false, reason: "搜索被拦截(403)", total, ms: list.ms, playFrom: "" };
    if (/暂不支持搜索|not serarch|not search|禁止搜索|不允许搜索|forbid/i.test(detail.body)) {
      return { pass: false, reason: "禁止搜索", total, ms: list.ms, playFrom: "" };
    }
    return { pass: false, reason: detail.status >= 400 ? `搜索 HTTP ${detail.status}` : "搜索异常", total, ms: list.ms, playFrom: "" };
  }

  const dd = detail.data;
  if (/forbid|not allow|不允许|禁止|无权/i.test(String(dd.msg || "")) || dd.code === 1002) {
    return { pass: false, reason: "禁止搜索", total, ms: list.ms, playFrom: "" };
  }
  // 与 KVideo lib/api/search-api.ts 保持一致: 严格要求 code === 1 || code === 0
  if (dd.code !== 1 && dd.code !== 0) {
    return { pass: false, reason: `搜索 code=${dd.code} 不兼容KVideo`, total, ms: list.ms, playFrom: "" };
  }

  const hits = Array.isArray(dd.list) ? dd.list : [];
  if (hits.length === 0) {
    return { pass: false, reason: "搜索无结果", total, ms: Math.round((list.ms + detail.ms) / 2), playFrom: "" };
  }
  if (!isRealSearchHit(dd, kw, total, listArr)) {
    return { pass: false, reason: "伪搜索(忽略wd)", total, ms: Math.round((list.ms + detail.ms) / 2), playFrom: "" };
  }

  const matchedItem =
    hits.find((it) => `${it?.vod_name || ""} ${it?.vod_sub || ""}`.toLowerCase().includes(kw.toLowerCase())) ||
    hits[0];
  let play = inspectPlayable(matchedItem);
  if (!play.playable && matchedItem?.vod_id) {
    const byId = await fetchJson(
      `${item.baseUrl}${sep}ac=detail&ids=${encodeURIComponent(matchedItem.vod_id)}`,
      2
    );
    if (byId.ok && Array.isArray(byId.data?.list) && byId.data.list[0]) {
      play = inspectPlayable(byId.data.list[0]);
    }
  }

  const avgMs = Math.round((list.ms + detail.ms) / 2);
  if (!play.playable) {
    return { pass: false, reason: "无有效播放地址", total, ms: avgMs, playFrom: play.playFrom };
  }

  return { pass: true, reason: "正常", total, ms: avgMs, playFrom: play.playFrom };
}

// 简易并发池(对共享严格频控的 /api/json.php 站群自动串行限速, 避免同机房并发触发 429)
async function runPool(items, worker) {
  const out = new Array(items.length);
  const fastIndices = [];
  const slowIndices = [];
  items.forEach((it, i) => {
    if (/\/api\/json\.php/i.test(it.baseUrl)) slowIndices.push(i);
    else fastIndices.push(i);
  });

  let idx = 0;
  async function fastLane() {
    while (idx < fastIndices.length) {
      const i = fastIndices[idx++];
      out[i] = await worker(items[i]);
    }
  }
  async function slowLane() {
    for (let k = 0; k < slowIndices.length; k++) {
      if (k > 0) await sleep(1800);
      const i = slowIndices[k];
      out[i] = await worker(items[i]);
    }
  }

  await Promise.all([
    ...Array.from({ length: CONCURRENCY }, fastLane),
    ...(slowIndices.length ? [slowLane()] : []),
  ]);
  return out;
}

// 同库镜像聚类(并查集):
// 规则: 同组且通过检测且 total > 1000 时，若 total 相同，或主 playFrom 相同且库存差 <= max(30, 0.2%)
function detectMirrorGroups(results) {
  const active = results.filter((r) => r.pass && r.total > 1000);
  const parent = new Map(active.map((r) => [r.id, r.id]));
  const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i];
      const b = active[j];
      if ((a.group || "normal") !== (b.group || "normal")) continue;
      if (a.total === b.total) {
        union(a.id, b.id);
        continue;
      }
      if (
        a.playFrom &&
        a.playFrom === b.playFrom &&
        !GENERIC_PLAY_FROM.has(a.playFrom) &&
        Math.abs(a.total - b.total) <= Math.max(30, Math.min(a.total, b.total) * 0.002)
      ) {
        union(a.id, b.id);
      }
    }
  }

  const groups = new Map();
  for (const r of active) {
    const root = find(r.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r.id);
  }
  return [...groups.values()].filter((ids) => ids.length > 1);
}

(async () => {
  console.log(
    `巡检开始: ${sources.length} 个源, 关键词 [${SEARCH_KEYWORD}]${DRY_RUN ? " (DRY-RUN 不写文件)" : ""}`
  );
  const t0 = Date.now();
  const results = await runPool(sources, async (item) => {
    const r = await testSource(item);
    console.log(
      `${r.pass ? "✅" : "❌"} ${item.id.padEnd(14)} ${r.reason}${r.total ? ` (total=${r.total}` : ""}${r.ms ? `${r.total ? ", " : " ("}${r.ms}ms)` : r.total ? ")" : ""}`
    );
    return { ...item, ...r };
  });

  const passCount = results.filter((r) => r.pass).length;
  if (!DRY_RUN && passCount < MIN_PASS_GUARD) {
    console.error(
      `❌ 健康门禁触发: 本轮仅 ${passCount}/${results.length} 可用 (下限 ${MIN_PASS_GUARD}), 疑似运行环境断网, 放弃写入产物!`
    );
    process.exit(1);
  }

  const mirrors = detectMirrorGroups(results);

  // 更新历史(按 UTC 日期去重, 重跑当天只留最后一次)
  const today = new Date().toISOString().slice(0, 10);
  const nextHistory = history.filter((h) => h.date !== today);
  nextHistory.push({
    date: today,
    results: results.map((r) => ({ api: r.baseUrl, ok: r.pass })),
  });
  const trimmedHistory = nextHistory.length > 30 ? nextHistory.slice(-30) : nextHistory;

  const stats = results.map((item) => {
    const entries = trimmedHistory
      .map((h) => h.results.find((x) => x.api === item.baseUrl))
      .filter(Boolean);
    const okCount = entries.filter((h) => h.ok).length;
    const rate = entries.length ? (okCount / entries.length) * 100 : 0;
    const trend = trimmedHistory
      .slice(-7)
      .map((h) => {
        const r = h.results.find((x) => x.api === item.baseUrl);
        return r ? (r.ok ? "✅" : "❌") : "-";
      })
      .join("");

    let streakFail = 0;
    for (let i = trimmedHistory.length - 1; i >= 0; i--) {
      const r = trimmedHistory[i].results.find((x) => x.api === item.baseUrl);
      if (r && !r.ok) streakFail++;
      else break;
    }

    let icon = "✅";
    if (item.manual) icon = "🚫";
    else if (streakFail >= 3) icon = "🚨";
    else if (!item.pass) icon = "❌";

    // 新源不足 3 天历史时先在观察优先级 5, 满 3 天 100% 晋级 1
    let priority = 50;
    if (icon === "✅") {
      priority = entries.length >= 3 && rate >= 100 ? 1 : rate >= 90 ? 5 : 10;
    } else if (icon === "🚫") {
      priority = 999;
    } else {
      priority = 100 + streakFail;
    }

    const mirrorGroup = mirrors.find((ids) => ids.includes(item.id));
    // 粘性启用: 当日通过, 或 7 天内仍有成功且连续失败 < 3 天
    const recent = trimmedHistory
      .slice(-7)
      .map((h) => h.results.find((x) => x.api === item.baseUrl))
      .filter(Boolean);
    const ok7 = recent.filter((r) => r.ok).length;
    const sticky = !item.manual && (item.pass || (ok7 >= 1 && streakFail < 3));
    return {
      ...item,
      icon,
      histDays: entries.length,
      rateNum: rate,
      rate: rate.toFixed(1) + "%",
      trend,
      priority,
      sticky,
      mirror: mirrorGroup ? mirrorGroup.filter((i) => i !== item.id) : [],
    };
  });

  // 同库镜像只保留一条最优线路(优先级 > HTTPS 优先 > 满3天成熟源优先 > 历史成功率 > ID 字母序)
  const isHttps = (u) => /^https:\/\//i.test(u);
  const dropIds = new Set();
  for (const ids of mirrors) {
    const members = stats
      .filter((s) => ids.includes(s.id))
      .sort(
        (a, b) =>
          a.priority - b.priority ||
          Number(isHttps(b.baseUrl)) - Number(isHttps(a.baseUrl)) ||
          Number(b.histDays >= 3) - Number(a.histDays >= 3) ||
          b.rateNum - a.rateNum ||
          a.id.localeCompare(b.id)
      );
    members.slice(1).forEach((m) => dropIds.add(m.id));
  }

  const full = stats
    .filter((s) => !dropIds.has(s.id))
    .map((s) => {
      const alts = s.mirror
        .map((id) => {
          const m = stats.find((x) => x.id === id);
          return m ? m.baseUrl : null;
        })
        .filter(Boolean);
      return {
        id: s.id,
        name: s.name,
        baseUrl: s.baseUrl,
        group: s.group || "normal",
        enabled: s.sticky,
        priority: s.priority,
        ...(s.icon !== "✅"
          ? { _comment: s.sticky ? `${s.reason} (近期仍有成功,保留观察)` : s.reason }
          : {}),
        ...(alts.length ? { mirrors: s.mirror, mirrorUrls: alts } : {}),
      };
    })
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));

  const lite = full.filter((s) => s.group === "normal" && s.enabled);
  const clean = full.filter((s) => s.enabled);

  const normalPass = stats.filter((s) => s.icon === "✅" && (s.group || "normal") === "normal").length;
  const premiumPass = stats.filter((s) => s.icon === "✅" && s.group === "premium").length;

  // report.md
  const now = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 16);
  let md = `# 🎬 KVideo 采集源巡检报告\n\n`;
  md += `> **更新时间：** ${now} CST | **检测关键字：** ${SEARCH_KEYWORD} | **总源数：** ${stats.length} | **当日可用：** ${passCount}（普通 ${normalPass} + 成人 ${premiumPass}） | **去重订阅：** lite ${lite.length} / clean ${clean.length}\n\n`;
  md += `| 状态 | 名称 | 组 | 优先级 | 成功率 | 延迟 | 7天趋势 | 库存 | 镜像站 | 源站 | 备注 |\n`;
  md += `| :--- | :--- | :---: | :---: | :---: | ---: | :--- | ---: | :--- | :--- | :--- |\n`;
  for (const s of [...stats].sort((a, b) => a.priority - b.priority || (a.ms ?? 99999) - (b.ms ?? 99999))) {
    const host = s.baseUrl.replace(/^https?:\/\//, "").split("/")[0];
    const latency = s.icon === "✅" && s.ms ? `${s.ms}ms` : "-";
    md += `| ${s.icon} | **${s.name}** (${s.id}) | ${s.group} | ${s.priority} | ${s.rate} | ${latency} | \`${s.trend}\` | ${s.total ?? "-"} | ${s.mirror.join(",") || "-"} | [${host}](${s.baseUrl}) | ${s.icon === "✅" ? "-" : s.reason} |\n`;
  }
  md += `\n### 🪞 同库镜像组 (库存相同或同播放源近库存, 大概率同一后端)\n\n订阅文件 (full.json / clean.json / lite.json) 中每组只保留最优一条线路（优先高成功率与 HTTPS）, 备用域名见该线路的 \`mirrorUrls\` 字段。\n`;
  if (mirrors.length === 0) md += `- 无\n`;
  for (const ids of mirrors) md += `- ${ids.join(" / ")}\n`;
  md += `\n### 💡 状态说明\n- ✅ 可用(连通+真搜索+直链可播全通过) | ❌ 今日失联 | 🚨 连断3天+ | 🚫 手动禁用\n- 分组搜索策略: 普通组使用指定关键词，成人组自动抽取站内最新片名词校验真实搜索过滤，避免误杀\n- 订阅保留规则(粘性): 当日通过, 或 7 天内仍有成功且未连断 3 天; 连断 3 天才真正移出订阅\n- 优先级: 1=满3天且100%全勤 5=成功率≥90%(含新源观察期) 10=其他可用 100+=失联(数字为连续失败天数)\n- 巡检环境: GitHub Actions (海外视角, 国内直连可用性可能不同)\n`;

  if (!DRY_RUN) {
    fs.writeFileSync(FULL_PATH, JSON.stringify(full, null, 2) + "\n");
    fs.writeFileSync(LITE_PATH, JSON.stringify(lite, null, 2) + "\n");
    fs.writeFileSync(CLEAN_PATH, JSON.stringify(clean, null, 2) + "\n");
    fs.writeFileSync(HISTORY_PATH, JSON.stringify(trimmedHistory, null, 2) + "\n");
    fs.writeFileSync(REPORT_PATH, md);
  }

  console.log(
    `完成: ${passCount}/${stats.length} 可用 (普通 ${normalPass} + 成人 ${premiumPass}), 去重订阅 lite=${lite.length} clean=${clean.length}, 耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s${DRY_RUN ? " [DRY-RUN 未写入]" : ""}`
  );
})();
