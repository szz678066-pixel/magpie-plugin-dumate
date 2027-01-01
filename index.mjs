// magpie-plugin-dumate — 百度搭子（DuMate）自研供应商插件
// 协议来源：公开开源项目只读研究（Cookie 换短期网关 token、dumate-svc OpenAI 兼容网关、
// console.bce.baidu.com 签到 loginBonusInfo/loginBonus、积分总览 quota_overview）。
// 零第三方运行时依赖；登录开独立 Google Chrome（chrome-login.mjs），绝不调用默认浏览器。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { launchChromeWindow } from "./chrome-login.mjs";

const PROVIDER_ID = "dumate";
const PROVIDER_NAME = "百度搭子 DuMate";
const CHAT_BASE = "https://dumate-svc.baidu.com";
const CHAT_PATH = "/gateway/apis/v1/chat/completions";
const MODELS_PATH = "/gateway/apis/v1/models";
const TOKEN_PATH = "/api/dumate/app/token/get";
// 官方个人版 token/get 位于 CONSOLE_BASE 下（PERSONAL_TOKEN_PATH），优先走控制台；www.dumate.cn 仅作备用
const WEB_HOSTS = ["https://console.bce.baidu.com", "https://www.dumate.cn"];
const CONSOLE_BASE = "https://console.bce.baidu.com";
const OFFICIAL_LOGIN_URL = "https://login.bce.baidu.com/?from=oa_dumate&redirect=https%3A%2F%2Fconsole.bce.baidu.com%2F";
const UA_CHROME_VERSION = "150.0.7871.114";
const UA_ELECTRON_VERSION = "43.1.1";
const WEB_BASE = "https://www.dumate.cn";
const QUOTA_PATH = "/api/dumate/points/quota_overview?clientType=desktop&timezone=Asia%2FShanghai&ignoreLoginBonus=true";
const CHECKIN_INFO_PATH = "/api/dumate/points/loginBonusInfo";
const CHECKIN_CLAIM_PATH = "/api/dumate/points/loginBonus";
const USER_INFO_PATH = "/api/dumate/user/info";
const TOKEN_SKEW_MS = 60_000; // 网关 token 提前 1 分钟视为过期
const FALLBACK_TOKEN_TTL_MS = 12 * 3600_000; // 官方实测约 13 小时，保守取 12h
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

// 网关目录里的内部路由/工具模型，不给用户选
const INTERNAL_PATTERNS = [
  /^llm-mock$/,
  /^model-(routing|routing2|routing3|coding-routing|coding-routing2|followup|reason-summary|wiki|tm-)/,
  /^model-(artifact-validate|ppt-validate|meeting-notes)$/,
  /^model-aiassist$/,
  /^model-gui-use$/,
  /^dumate-image/,
  /^qianfan-ocr$/,
  /^qwen3-(embedding|reranker)/,
  /^tmp\d+-/,
];

const STATIC_MODELS = {
  "model-text": { name: "搭子通用文本", limit: { context: 1000000, output: 384000 } },
  "deepseek-v4-pro": { name: "DeepSeek V4 Pro", limit: { context: 1000000, output: 384000 } },
  "deepseek-v41-flash": { name: "DeepSeek V4.1 Flash", limit: { context: 1000000, output: 384000 } },
  "kimi-k3": { name: "Kimi K3", limit: { context: 1048576, output: 131072 } },
  "kimi-k31": { name: "Kimi K3.1", limit: { context: 1048576, output: 131072 } },
  "glm-53": { name: "GLM-5.3", limit: { context: 1000000, output: 128000 } },
  "glm-53-flash": { name: "GLM-5.3 Flash", limit: { context: 1000000, output: 128000 } },
  "qwen3.8-max": { name: "Qwen3.8 Max", limit: { context: 983000, output: 128000 } },
};

// 内部/网关模型 ID 到友好展示名的固定映射（仅改展示 name，绝不增删模型 key）
const FRIENDLY_MODEL_NAMES = {
  "model-text": "搭子通用文本",
  "model-mm": "搭子多模态",
  "model-mm-fallback": "搭子多模态（备用）",
  "model-compression": "上下文压缩调度",
  "model-agent-perm": "智能体权限判定",
  "model-agent-search-plan": "智能搜索规划",
  "dm-auto-model/text.L0": "搭子智能文本 L0",
  "dm-auto-model/text.L1": "搭子智能文本 L1",
  "dm-auto-model/text.L2": "搭子智能文本 L2",
  "dm-auto-model/mm.L0": "搭子多模态 L0",
  "dm-auto-model/mm.L1": "搭子多模态 L1",
  "dm-auto-model/mm.L2": "搭子多模态 L2",
  "glm-5": "GLM-5",
  "glm-53": "GLM-5.3",
  "glm-53-flash": "GLM-5.3 Flash",
  "qwen4-max": "Qwen4 Max",
  "qwen3.8-max": "Qwen3.8 Max",
  "qwen38-flash": "Qwen3.8 Flash",
  "qwen3.5-27b": "Qwen3.5 27B",
  "qwen3.5-35b-a3b": "Qwen3.5 35B-A3B",
  "qwen3.5-397b-a17b": "Qwen3.5 397B-A17B",
  "qwen2.5-vl-32b-instruct": "Qwen2.5 VL 32B",
  "kimi-k31": "Kimi K3.1",
  "kimi-k3": "Kimi K3",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "deepseek-v41-flash": "DeepSeek V4.1 Flash",
  "doubao-seed-2-0-pro": "豆包 Seed 2.0 Pro",
  "doubao-seed-2-1-lite": "豆包 Seed 2.1 Lite",
  "ernie-v55-flash-preview": "文心 ERNIE 5.5 Flash",
};

// 数据与状态目录：默认 D:/MagpieData/dumate，可用 DUMATE_DATA_DIR 覆盖供沙箱测试
function dataDir() {
  const dir = process.env.DUMATE_DATA_DIR || "D:/MagpieData/dumate";
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => { signal?.removeEventListener?.("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(Object.assign(new Error("已取消"), { aborted: true })); };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });

const sha256Hex = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");

// 进程内单飞去重 Map：同一个 Cookie 的换 token 并发请求共用一次上游调用
const tokenInflight = new Map();
const tokenCache = new Map(); // key: cookieHash -> { token, expiresAt }
const csrfCache = new Map(); // key: cookieHash -> { csrf, at }

// 可注入的浏览器启动器与 CDP Cookie 读取器（供沙箱测试替换，不影响生产默认实现）
let chromeLauncher = (opts) => launchChromeWindow(opts);

/** 解析客户端版本号：环境变量 DUMATE_VERSION 优先，其次默认已验证下限 1.0.103。 */
let cachedDesktopVersion = null;
function readDesktopAppVersion() {
  const envV = String(process.env.DUMATE_VERSION || "").trim();
  if (/^\d+\.\d+\.\d+/.test(envV)) return envV;
  if (cachedDesktopVersion) return cachedDesktopVersion;
  // 只读探测本机已安装的百度搭子桌面端自报版本号（失败回退官方兜底 1.0.103，绝不写桌面端目录）
  const localApp = process.env.LOCALAPPDATA || "";
  const dirs = [
    localApp && path.join(localApp, "DuMate"),
    localApp && path.join(localApp, "dumate"),
    localApp && path.join(localApp, "qianfan-desktop"),
    localApp && path.join(localApp, "Programs", "DuMate"),
  ].filter(Boolean);
  for (const dir of dirs) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, "dumate-install.json"), "utf8"));
      if (typeof raw?.version === "string" && /^\d+\.\d+\.\d+$/.test(raw.version)) {
        cachedDesktopVersion = raw.version;
        return raw.version;
      }
    } catch {}
  }
  cachedDesktopVersion = "1.0.103";
  return cachedDesktopVersion;
}

function clientVersion() {
  return readDesktopAppVersion();
}

function buildDesktopUserAgent(ver = clientVersion()) {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/${ver} Chrome/${UA_CHROME_VERSION} Electron/${UA_ELECTRON_VERSION} Safari/537.36`;
}

/** 计算次日北京时间 00:20 对应的 RFC3339 UTC 字符串（宿主用 time.Parse(time.RFC3339) 解析 until）。 */
function nextBjCheckinIso(now = Date.now(), minMsFromNow = 0) {
  const bjNow = new Date(now + 8 * 3600_000);
  let targetBj = Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate(), 0, 20, 0, 0);
  const threshold = now + Math.max(5 * 60_000, minMsFromNow);
  while (targetBj - 8 * 3600_000 <= threshold) targetBj += 24 * 3600_000;
  return new Date(targetBj - 8 * 3600_000).toISOString();
}

/** 计算北京时间今天日期 YYYY-MM-DD。 */
function beijingToday(now = Date.now()) {
  const d = new Date(now + 8 * 3600_000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

function retryAfterUntil(headers, now = Date.now(), minMs = 3600_000) {
  let extra = minMs;
  try {
    const ra = headers?.get?.("retry-after") ?? headers?.["retry-after"];
    if (ra != null) {
      const n = Number(ra);
      if (Number.isFinite(n) && n > 0) extra = Math.max(extra, n * 1000);
      else {
        const t = Date.parse(String(ra));
        if (Number.isFinite(t) && t > now) extra = Math.max(extra, t - now);
      }
    }
  } catch {}
  return nextBjCheckinIso(now, extra);
}

/** 解析 Set-Cookie 数组中的 bce-user-info 等 Cookie（Node fetch headers.getSetCookie()）。 */
function absorbSetCookies(setCookies, jarMap) {
  if (!Array.isArray(setCookies)) return;
  for (const line of setCookies) {
    const first = String(line).split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const k = first.slice(0, eq).trim();
    const v = first.slice(eq + 1).trim();
    if (v && v !== '""' && v !== "deleted") jarMap.set(k, v);
  }
}

/** 把用户粘贴的各种 Cookie 格式规范化为标准 Cookie 请求头字符串。 */
function normalizeCookie(raw, extra = {}) {
  let text = String(raw ?? "").trim();
  const map = new Map();
  // 1. curl -H 'Cookie: xxx' 形式
  const curl = /cookie:\s*([^\r\n]+)/i.exec(text);
  if (curl) {
    text = curl[1].trim().replace(/^['"]+|['"]+$/g, "");
  }
  // 2. JSON 数组或对象
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const j = JSON.parse(text);
      if (Array.isArray(j)) {
        for (const c of j) {
          if (c && typeof c.name === "string" && c.value != null) map.set(c.name.trim(), String(c.value));
        }
      } else if (j && typeof j === "object") {
        for (const [k, v] of Object.entries(j)) {
          if (v != null) map.set(k.trim(), String(v));
        }
      }
    } catch {}
  } else if (text.includes("=") && (text.includes(";") || /^[A-Za-z0-9_-]+=/.test(text))) {
    for (const part of text.split(";")) {
      const s = part.trim();
      const eq = s.indexOf("=");
      if (eq <= 0) continue;
      const k = s.slice(0, eq).trim();
      const v = s.slice(eq + 1).trim();
      if (k) map.set(k, v);
    }
  } else if (/^[A-Za-z0-9+/=_-]{20,}$/.test(text)) {
    // 纯 BDUSS 值（没有 = 号）
    map.set("BDUSS", text);
  }
  // 可选附加输入：stoken / 其他 Cookie
  if (extra.stoken && String(extra.stoken).trim()) {
    const st = String(extra.stoken).trim();
    map.set("STOKEN", st.replace(/^STOKEN=/, ""));
  }
  if (extra.cookies && String(extra.cookies).trim()) {
    const sub = normalizeCookie(extra.cookies);
    for (const part of sub.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) map.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
  }
  const priority = ["BDUSS", "STOKEN", "bce-sessionid", "bce-user-info", "BAIDUID", "sessionid", "PTOKEN"];
  const keys = [...priority.filter((k) => map.has(k)), ...[...map.keys()].filter((k) => !priority.includes(k))];
  return keys.map((k) => `${k}=${map.get(k)}`).join("; ");
}

function csrfFromCookie(cookie) {
  const m = /(?:^|;\s*)bce-user-info=([^;]+)/.exec(cookie || "");
  if (!m) return "";
  let v = m[1].trim();
  if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
  return decodeURIComponentSafe(v).replace(/^"|"$/g, "");
}

function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** 判断 Cookie 是否有效（含非空 BDUSS）。 */
function hasBduss(cookie) {
  return /(?:^|;\s*)BDUSS=[^;\s]{10,}/.test(cookie || "");
}

function hasBceSessionId(cookie) {
  return /(?:^|;\s*)bce-sessionid=[^;\s]{4,}/.test(cookie || "");
}

/** 桌面端官方 GET 请求头（对齐官方 consoleGet：无 Origin，Referer 为控制台根路径，带 dumate-version 与 X-Dumate-Client-Type）。 */
function consoleGetHeaders(cookie, origin = CONSOLE_BASE) {
  const ver = clientVersion();
  return {
    accept: "application/json",
    "accept-language": "zh-CN,zh;q=0.9",
    "user-agent": buildDesktopUserAgent(ver),
    "dumate-version": ver,
    "x-dumate-client-type": "desktop",
    referer: `${origin}/`,
    ...(cookie ? { cookie } : {}),
  };
}

function webHeaders(cookie, origin) {
  return consoleGetHeaders(cookie, origin);
}

/** 桌面端口径的积分/签到请求头（csrftoken、dumate-version、X-Dumate-Client-Type 为服务端校验必需）。 */
function desktopPointHeaders(cookie, origin = CONSOLE_BASE, csrfOverride, method = "GET") {
  const csrf = csrfOverride !== undefined ? csrfOverride : csrfFromCookie(cookie);
  const ver = clientVersion();
  const isPost = String(method || "GET").toUpperCase() !== "GET";
  const h = {
    accept: "application/json, text/plain, */*",
    "content-type": "application/json",
    referer: `${origin}/`,
    cookie,
    channel: "dumate-client",
    "x-dumate-client-type": "desktop",
    "x-dumate-channel": "default",
    "dumate-version": ver,
    "user-agent": buildDesktopUserAgent(ver),
  };
  if (isPost) {
    h.origin = origin;
    h["x-requested-with"] = "XMLHttpRequest";
    if (csrf) h.csrftoken = csrf;
  }
  return h;
}

/** 带超时的 fetch 包装，把网络异常统一成结构化结果，不吞状态码。 */
async function httpJson(url, { method = "GET", headers = {}, body, timeoutMs = 20_000, signal } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener?.("abort", onAbort, { once: true });
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
      signal: ctrl.signal,
      redirect: "manual",
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, headers: res.headers, text, json, networkError: false };
  } catch (e) {
    return { status: 0, headers: null, text: "", json: null, networkError: true, error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

/** 判断一个响应是否属于“登录失效”（仅 401 或明确未登录/凭证失效码，403/429/5xx 不算）。 */
function isExplicitAuthFailure(r) {
  if (!r) return false;
  if (r.status === 401) return true;
  if (r.status >= 300 && r.status < 400) return true; // 跳转登录页（302 等）
  const code = r.json?.code ?? r.json?.error;
  const msg = String(r.json?.message || r.json?.error_description || r.text || "");
  if (code === "Unauthorized" || code === "LoginRequired" || /登录凭证已过期|登录态已失效|登录已经过期|登录已过期|请重新登录|未登录|not logged in|bduss.*invalid|session.*expired/i.test(msg)) {
    if (r.status === 429 || r.status >= 500) return false;
    return true;
  }
  if (r.status === 200 && (!r.json || typeof r.json !== "object") && /<html|<!doctype|passport\.baidu|login\.bce/i.test(r.text || "")) {
    return true;
  }
  return false;
}

function isCaptchaLike(r) {
  const txt = `${r.text || ""} ${JSON.stringify(r.json || {})}`.toLowerCase();
  return /滑块|人机验证|安全验证|captcha|geetest|verifycode|风控验证/.test(txt);
}

/** 若 Cookie 缺 bce-user-info（csrf），访问一次 console 首页获取 Set-Cookie 补齐并合并进 Cookie。 */
async function ensureCsrfCookie(cookie) {
  const existing = csrfFromCookie(cookie);
  if (existing) return { cookie, csrf: existing };
  const key = sha256Hex(cookie);
  const hit = csrfCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit;
  const jar = new Map();
  for (const p of cookie.split(";")) {
    const eq = p.indexOf("=");
    if (eq > 0) jar.set(p.slice(0, eq).trim(), p.slice(eq + 1).trim());
  }
  try {
    const r = await fetch(`${CONSOLE_BASE}/`, {
      method: "GET",
      headers: consoleGetHeaders(cookie, CONSOLE_BASE),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    absorbSetCookies(r.headers.getSetCookie?.() || [], jar);
    try { await r.body?.cancel?.(); } catch {}
  } catch {}
  const merged = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  const csrf = csrfFromCookie(merged);
  const out = { cookie: merged, csrf, at: Date.now() };
  csrfCache.set(key, out);
  return out;
}

/** 用百度 Cookie 换 DuMate 网关短期 token（带单飞去重与双 host 故障切换）。 */
async function exchangeGatewayToken(cookie, { force = false } = {}) {
  const cacheKey = sha256Hex(cookie);
  const now = Date.now();
  if (!force) {
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt - 5 * 60_000 > now) {
      return { ok: true, token: cached.token, expiresAt: cached.expiresAt, cached: true };
    }
  }
  // 无论是否 force，同一 Cookie 正在进行的换 token 请求必须合并（单飞去重）
  if (tokenInflight.has(cacheKey)) return tokenInflight.get(cacheKey);
  const task = (async () => {
    let last = null;
    for (let i = 0; i < WEB_HOSTS.length; i++) {
      const origin = WEB_HOSTS[i];
      // 若缺 bce-user-info（csrf cookie），先从控制台补齐 Set-Cookie，确保 Cookie 中带上 bce-user-info
      const { cookie: fullCookie } = await ensureCsrfCookie(cookie);
      const r = await httpJson(`${origin}${TOKEN_PATH}`, {
        method: "GET",
        headers: consoleGetHeaders(fullCookie, origin),
        timeoutMs: 20_000,
      });
      // 429 限流：不继续打备用域触发二次限流，直接返回带 Retry-After 的分类
      if (r.status === 429) { last = r; break; }
      // 401 / 明确登录失效：不再用备用域掩盖，直接裁决
      if (isExplicitAuthFailure(r)) { last = r; break; }
      const token = r.json?.result?.token;
      if (r.status === 200 && typeof token === "string" && token) {
        const expRaw = r.json?.result?.expired_at || r.json?.result?.expiredAt;
        const parsed = expRaw ? Date.parse(expRaw) : NaN;
        const expiresAt = Number.isFinite(parsed) ? parsed : Date.now() + FALLBACK_TOKEN_TTL_MS;
        tokenCache.set(cacheKey, { token, expiresAt });
        return { ok: true, token, expiresAt, cached: false, usedOrigin: origin };
      }
      last = r;
      const hostDown = r.networkError || r.status >= 500 || (r.status >= 200 && r.status < 300 && r.json === null);
      if (!hostDown) break;
    }
    const status = last?.status || 0;
    const expired = isExplicitAuthFailure(last || { status: 0 });
    const rawMsg = last?.json?.message || last?.json?.error || last?.error || (expired ? "登录已经过期" : "") || last?.text?.slice(0, 160) || `HTTP ${status || "网络异常"}`;
    const msg = /登录已经过期|登录已过期/.test(String(rawMsg))
      ? `${String(rawMsg)}（请在登录窗口回跳控制台拿到 bce-sessionid 后再试，或改用「百度账号网页登录（官方入口）」重新登录）`
      : String(rawMsg);
    return {
      ok: false,
      status,
      expired,
      captcha: isCaptchaLike(last || {}),
      retryAfterUntil: status === 429 ? retryAfterUntil(last.headers) : undefined,
      message: `换取 DuMate 网关 token 失败：${msg}`,
    };
  })().finally(() => {
    if (tokenInflight.get(cacheKey) === task) tokenInflight.delete(cacheKey);
  });
  tokenInflight.set(cacheKey, task);
  return task;
}

/** 拉取 DuMate 账号昵称与用户 ID（非致命，失败返回空字符串）。 */
async function fetchUserInfo(cookie) {
  for (const origin of [WEB_BASE, CONSOLE_BASE]) {
    const r = await httpJson(`${origin}${USER_INFO_PATH}`, { headers: consoleGetHeaders(cookie, origin) });
    if (r.status === 200 && r.json?.success !== false && r.json?.result) {
      const res = r.json.result;
      return {
        name: String(res.displayName || res.username || res.nickname || "").trim(),
        uid: String(res.userId || res.bceUserId || res.uk || "").trim(),
      };
    }
    if (isExplicitAuthFailure(r)) return { name: "", uid: "", expired: true };
  }
  return { name: "", uid: "" };
}

/** 组装最终 OAuth 凭证对象。 */
function makeOAuthCredential(cookie, tokenResult, userInfo, loginMethodLabel) {
  const bduss = (/(?:^|;\s*)BDUSS=([^;]+)/.exec(cookie) || [])[1] || "";
  const stoken = (/(?:^|;\s*)STOKEN=([^;]+)/.exec(cookie) || [])[1] || "";
  const uid = userInfo?.uid || (bduss ? sha256Hex(bduss).slice(0, 16) : sha256Hex(cookie).slice(0, 16));
  const label = userInfo?.name || `百度账号 ${uid.slice(0, 6)}`;
  return {
    type: "success",
    access: tokenResult.token,
    refresh: cookie,
    expires: Math.max(Date.now() + 60_000, tokenResult.expiresAt - TOKEN_SKEW_MS),
    accountId: label,
    email: label,
    uid,
    metadata: {
      cookie,
      bduss,
      ...(stoken ? { stoken } : {}),
      loginMethod: loginMethodLabel,
      accountUid: uid,
    },
  };
}

/** 从 auth 对象提取 Cookie（兼容 OAuth refresh/metadata 与 api 槽 metadata）。 */
function cookieFromAuth(auth) {
  if (!auth || typeof auth !== "object") return "";
  if (auth.metadata?.cookie) return String(auth.metadata.cookie);
  const r = String(auth.refresh || "").trim();
  if (!r) return "";
  if (r.includes("=")) return normalizeCookie(r);
  if (/^[A-Za-z0-9+/=_-]{20,}$/.test(r)) return `BDUSS=${r}`;
  return "";
}

/** 供 loader / models 使用的网关 token（优先现有 access，临近过期则用 Cookie 续换）。 */
async function gatewayTokenForAuth(auth, { force = false } = {}) {
  const cookie = cookieFromAuth(auth);
  if (auth?.key && auth.metadata?.mode === "apikey") return { ok: true, token: String(auth.key), expiresAt: Date.now() + 3600_000 };
  if (!cookie) {
    if (auth?.access) return { ok: true, token: String(auth.access), expiresAt: Number(auth.expires) || Date.now() + 3600_000 };
    return { ok: false, message: "未登录或缺少 Cookie" };
  }
  const exp = Number(auth?.expires || 0);
  if (!force && auth?.access && (!exp || exp > Date.now() + TOKEN_SKEW_MS)) {
    return { ok: true, token: String(auth.access), expiresAt: exp || Date.now() + 3600_000 };
  }
  return exchangeGatewayToken(cookie, { force });
}

/** 通用 Web/Console 请求：对空 200 / 网络 / 5xx 允许在备用 host 重试一次。 */
async function consoleCall(path, { method = "GET", cookie, body } = {}) {
  const origins = [CONSOLE_BASE, WEB_BASE];
  let last = null;
  for (let i = 0; i < origins.length; i++) {
    const origin = origins[i];
    const { cookie: fullCookie, csrf } = await ensureCsrfCookie(cookie);
    const r = await httpJson(`${origin}${path}`, {
      method,
      headers: desktopPointHeaders(fullCookie, origin, csrf, method),
      body: method === "GET" ? undefined : (body ?? {}),
      timeoutMs: 20_000,
    });
    // 登录失效或明确业务码（非网关问题）直接返回，不再换 host
    if (isExplicitAuthFailure(r) || r.status === 403 || r.status === 429 || (r.json && !(r.json.success === true) && r.json.code !== undefined && r.status === 200)) {
      return { ...r, usedOrigin: origin, fullCookie };
    }
    const badEmpty = r.status >= 200 && r.status < 300 && (!r.text.trim() || (path === QUOTA_PATH && r.json === null));
    if (r.status >= 200 && r.status < 300 && !badEmpty) return { ...r, usedOrigin: origin, fullCookie };
    last = r;
  }
  return { ...(last || { status: 0, text: "", json: null }), usedOrigin: origins[0], fullCookie: cookie };
}

/** 查询签到状态并归一化字段。 */
async function queryCheckinInfo(cookie) {
  const r = await consoleCall(CHECKIN_INFO_PATH, { method: "GET", cookie });
  if (isExplicitAuthFailure(r)) return { kind: "expired", status: r.status, message: "百度 Cookie 已失效（401）" };
  if (r.status === 429) return { kind: "rate", status: 429, until: retryAfterUntil(r.headers), message: "签到状态查询触发限流（429）" };
  if (r.status === 403) {
    if (isCaptchaLike(r)) return { kind: "captcha", status: 403, message: "签到状态查询遇到人机/滑块验证" };
    return { kind: "forbidden", status: 403, message: "签到状态查询返回 403（风控或权限限制）" };
  }
  if (r.networkError || r.status === 0 || r.status >= 500) {
    return { kind: "transient", status: r.status, message: `签到状态服务暂不可用（${r.status || "网络超时"}）` };
  }
  const code = r.json?.code;
  if (Number(code) === 410105 || Number(r.json?.error?.code) === 410105 || /410105/.test(String(r.json?.message || r.json?.error || ""))) return { kind: "version_gate", status: r.status, message: "服务端返回 410105（客户端版本未达活动门槛）" };
  const res = r.json?.result;
  if (r.status !== 200 || !res || r.json?.success === false) {
    const msg = r.json?.message || r.json?.error || `HTTP ${r.status}`;
    if (/未登录|登录失效|重新登录/.test(String(msg))) return { kind: "expired", status: r.status, message: String(msg) };
    return { kind: "transient", status: r.status, message: `查询签到状态失败：${msg}` };
  }
  const today = beijingToday();
  const days = Array.isArray(res.signInDays)
    ? res.signInDays.map((d) => {
        if (typeof d === "string") return d.trim().slice(0, 10);
        if (typeof d === "number" && Number.isFinite(d) && d > 1e9) return new Date((d > 1e12 ? d : d * 1000) + 8 * 3600_000).toISOString().slice(0, 10);
        return "";
      }).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    : [];
  const toast = res.issuedToast == null ? "" : String(res.issuedToast);
  const entrance = String(res.entranceText || "");
  const totalMatch = /领\s*(\d+)\s*积分/.exec(entrance);
  const remainMatch = /可再领取\s*(\d+)\s*积分/.exec(toast);
  return {
    kind: "ok",
    hasIssued: res.hasIssued === true || days.includes(today),
    totalPoints: Number.isFinite(Number(res.totalPoints)) ? Number(res.totalPoints) : undefined,
    signInDays: days,
    streak: computeStreak(days, today),
    entranceText: entrance,
    issuedToast: toast,
    remainingGrant: remainMatch ? Number(remainMatch[1]) : undefined,
    totalGrant: totalMatch ? Number(totalMatch[1]) : undefined,
  };
}

function computeStreak(days, today) {
  const set = new Set(days);
  let streak = 0;
  // 今天未签时，从昨天开始往回数连续天数
  let base = Date.parse(`${today}T00:00:00Z`);
  if (!set.has(today)) base -= 86400_000;
  for (let i = 0; i < 400; i++) {
    const d = new Date(base - i * 86400_000).toISOString().slice(0, 10);
    if (set.has(d)) streak++;
    else break;
  }
  return streak;
}

/** 本地当日签到尝试记录（跨进程防重复提交）。 */
function checkinRecordFile(cookie) {
  const h = sha256Hex(cookie).slice(0, 32);
  return path.join(dataDir(), "checkin", `${h}.json`);
}
function readDayRecord(cookie) {
  try {
    const j = JSON.parse(fs.readFileSync(checkinRecordFile(cookie), "utf8"));
    return j && j.day === beijingToday() ? j : null;
  } catch { return null; }
}
function writeDayRecord(cookie, rec) {
  try {
    const f = checkinRecordFile(cookie);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec), "utf8");
    fs.renameSync(tmp, f);
  } catch {}
}

/** 查询积分总览（quota_overview），解析 DuMate 产品的周期积分包。 */
async function queryQuotaOverview(cookie) {
  const r = await consoleCall(QUOTA_PATH, { method: "GET", cookie });
  if (isExplicitAuthFailure(r)) return { ok: false, expired: true, status: r.status, error: "登录态失效（401）" };
  if (r.status === 429) return { ok: false, status: 429, error: "积分查询限流（429）" };
  if (r.status !== 200 || !r.json || r.json.success === false) {
    return { ok: false, status: r.status, error: r.json?.message || r.json?.error || `HTTP ${r.status || "网络异常"}` };
  }
  const result = r.json.result || {};
  const raw = [
    ...(Array.isArray(result.subscription) ? result.subscription : []),
    ...(Array.isArray(result.incremental) ? result.incremental : []),
  ];
  const now = Date.now();
  const activePkgs = [];
  for (const e of raw) {
    if (!e || typeof e !== "object") continue;
    const product = String(e.product || "dumate");
    const expireAt = Number.isFinite(Number(e.expireDate)) && Number(e.expireDate) > 0 ? Number(e.expireDate) * 1000 : 0;
    const active = product === "dumate" && e.status !== "inactive" && (!expireAt || expireAt > now);
    const total = Number(e.totalPoints) || 0;
    const used = Number(e.usedPoints) || 0;
    if (active) activePkgs.push({ total, used, remaining: Math.max(0, total - used), expireAt, source: e.source || "" });
  }
  const round2 = (n) => Math.round(n * 100) / 100;
  const remaining = round2(activePkgs.reduce((s, x) => s + x.remaining, 0));
  const used = round2(activePkgs.reduce((s, x) => s + x.used, 0));
  const granted = round2(activePkgs.reduce((s, x) => s + x.total, 0));
  const nextExpiryAt = activePkgs.reduce((m, x) => (x.expireAt && (!m || x.expireAt < m) ? x.expireAt : m), 0);
  const totalRaw = Number(result.totalPoints);
  return {
    ok: true,
    remaining,
    used,
    granted,
    rawTotalPoints: Number.isFinite(totalRaw) ? totalRaw : undefined,
    isSubscribed: result.isSubscribed === true,
    nextExpiryAt,
    activeCount: activePkgs.length,
  };
}

/** 拉取网关模型目录（OpenAI 兼容 /gateway/apis/v1/models）。 */
async function fetchGatewayModels(token, signal) {
  return httpJson(`${CHAT_BASE}${MODELS_PATH}`, {
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      "user-agent": "magpie-plugin-dumate/1.0.0",
    },
    timeoutMs: 20_000,
    signal,
  });
}

function isInternalModel(id) {
  return INTERNAL_PATTERNS.some((re) => re.test(String(id)));
}

const MODEL_BRAND_WORDS = {
  glm: "GLM", ernie: "ERNIE", ocr: "OCR", vl: "VL", api: "API", ai: "AI",
  qwen: "Qwen", deepseek: "DeepSeek", kimi: "Kimi", doubao: "豆包", seed: "Seed",
  max: "Max", pro: "Pro", plus: "Plus", flash: "Flash", lite: "Lite", turbo: "Turbo",
  instruct: "Instruct", preview: "Preview", thinking: "Thinking", chat: "Chat", coder: "Coder",
};

function beautifyHyphenName(key) {
  const parts = String(key).split(/[-_]+/).filter(Boolean);
  const words = [];
  for (const part of parts) {
    if (/^\d+$/.test(part) && words.length && /^\d+(\.\d+)*$/.test(words[words.length - 1])) {
      words[words.length - 1] += `.${part}`;
      continue;
    }
    const lower = part.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(MODEL_BRAND_WORDS, lower)) {
      words.push(MODEL_BRAND_WORDS[lower]);
      continue;
    }
    const m = /^([a-zA-Z]+)(\d[\d.]*)$/.exec(part);
    if (m) {
      const b = m[1].toLowerCase();
      const brand = Object.prototype.hasOwnProperty.call(MODEL_BRAND_WORDS, b)
        ? MODEL_BRAND_WORDS[b]
        : m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
      words.push(m[1].length === 1 ? `${brand}${m[2]}` : `${brand}-${m[2]}`);
      continue;
    }
    if (/^[\d.a-zA-Z]+$/.test(part) && /\d/.test(part)) {
      words.push(part.toUpperCase());
    } else if (/[\u4e00-\u9fa5]/.test(part)) {
      words.push(part);
    } else {
      words.push(part.charAt(0).toUpperCase() + part.slice(1).toLowerCase());
    }
  }
  return words.join(" ");
}

/** 模型 ID -> 展示名称（只改 name，不改 key / limit / capabilities）。 */
function friendlyModelName(id, upstreamRow) {
  const key = String(id || "");
  if (Object.prototype.hasOwnProperty.call(FRIENDLY_MODEL_NAMES, key)) {
    return FRIENDLY_MODEL_NAMES[key];
  }
  const dn = upstreamRow && typeof upstreamRow.display_name === "string" ? upstreamRow.display_name.trim() : "";
  if (dn && dn !== key && !dn.includes("dm-auto-model") && !/\(model-/.test(dn)) {
    return dn;
  }
  if (key.startsWith("dm-auto-model/")) {
    const tail = key.slice("dm-auto-model/".length).replace(/[./_-]+/g, " ").trim();
    return `搭子智能调度 ${tail}`.trim();
  }
  if (key.startsWith("model-")) {
    const suffix = key.slice("model-".length).replace(/-/g, "").trim();
    return suffix ? `搭子 · ${suffix}` : "搭子模型";
  }
  const pretty = beautifyHyphenName(key);
  return pretty || "搭子模型";
}

function applyFriendlyModelNames(modelsObj, rowById) {
  if (!modelsObj || typeof modelsObj !== "object") return modelsObj;
  for (const k of Object.keys(modelsObj)) {
    const row = rowById && typeof rowById.get === "function" ? rowById.get(k) : undefined;
    const e = modelsObj[k];
    if (e && typeof e === "object") modelsObj[k] = { ...e, name: friendlyModelName(k, row) };
    else modelsObj[k] = { name: friendlyModelName(k, row) };
  }
  return modelsObj;
}

function toModelEntry(row, prev) {
  const id = String(row.id);
  const vision = Array.isArray(row.modalities?.input)
    ? row.modalities.input.includes("image")
    : row.modalities?.vision ?? row.supports_vision ?? prev?.capabilities?.input?.image ?? true;
  const thinking = row.thinking;
  const switchable = thinking && typeof thinking === "object" ? thinking.mode === "switchable" : Boolean(row.supports_reasoning ?? false);
  const context = Number(row.limit?.input || row.limit?.context || row.context_length || row.context_window || row.max_context_tokens || prev?.limit?.context || 200000);
  const output = Number(row.limit?.output || row.max_output_tokens || row.max_completion_tokens || prev?.limit?.output || 65536);
  return {
    ...(prev || {}),
    id,
    name: friendlyModelName(id, row),
    limit: { context, output },
    reasoning: switchable || prev?.reasoning === true,
    capabilities: {
      temperature: true,
      toolcall: row.supports_tools !== false,
      attachment: Boolean(vision),
      input: { text: true, image: Boolean(vision) },
      output: { text: true },
    },
  };
}

// CDP 默认 Cookie 读取器：通过浏览器级 WebSocket 调用 Network.getAllCookies（含 httpOnly），
// 若目标内核不支持则回退 Storage.getCookies。绝不读 document.cookie。
async function defaultCdpCookieReader(port, { timeoutMs = 5000 } = {}) {
  const verRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
  const ver = await verRes.json();
  const wsUrl = ver.webSocketDebuggerUrl;
  if (!wsUrl || typeof globalThis.WebSocket !== "function") throw new Error("CDP WebSocket 不可用");
  return new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(wsUrl);
    let sentFallback = false;
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("CDP 获取 Cookie 超时"));
    }, timeoutMs);
    const finish = (cookies) => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(cookies || []);
    };
    ws.onopen = () => {
      try { ws.send(JSON.stringify({ id: 1, method: "Network.getAllCookies", params: {} })); } catch (e) { clearTimeout(timer); reject(e); }
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
        if (msg.id === 1) {
          if (!msg.error && Array.isArray(msg.result?.cookies)) {
            finish(msg.result.cookies);
          } else if (!sentFallback) {
            sentFallback = true;
            ws.send(JSON.stringify({ id: 2, method: "Storage.getCookies", params: {} }));
          } else {
            finish([]);
          }
        } else if (msg.id === 2) {
          finish(msg.result?.cookies || []);
        }
      } catch {}
    };
    ws.onerror = () => { clearTimeout(timer); try { ws.close(); } catch {} reject(new Error("CDP WebSocket 连接失败")); };
  });
}

// CDP 在页面上下文执行脚本（用于页面内自带 TLS 指纹 + Cookie 调 /api/dumate/app/token/get）
async function defaultCdpEval(port, expression, { timeoutMs = 15_000 } = {}) {
  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
  const list = await listRes.json();
  const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  const page = pages.find((t) => /console\.bce\.baidu\.com/.test(String(t.url || ""))) || pages[0];
  if (!page) throw new Error("未找到可调试页面 target");
  return new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(page.webSocketDebuggerUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("CDP Runtime.evaluate 超时")); }, timeoutMs);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
        if (msg.id === 1) {
          clearTimeout(timer);
          try { ws.close(); } catch {}
          resolve(msg.result?.result?.value);
        }
      } catch {}
    };
    ws.onerror = () => { clearTimeout(timer); try { ws.close(); } catch {} reject(new Error("CDP 页面连接失败")); };
  });
}

let cdpCookieReader = defaultCdpCookieReader;
let cdpPageEvaluator = defaultCdpEval;

// 错误响应封装（OpenAI 兼容 JSON 错误体）
function estTokens(text) {
  const s = String(text ?? "");
  let n = 0;
  for (const ch of s) n += ch.codePointAt(0) >= 0x2e80 ? 1 : 0.25;
  return Math.max(1, Math.ceil(n));
}

function contentTextOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => {
      if (typeof p === "string") return p;
      if (p && typeof p.text === "string") return p.text;
      return p ? JSON.stringify(p) : "";
    }).join("\n");
  }
  if (content === undefined || content === null) return "";
  return typeof content === "object" ? JSON.stringify(content) : String(content);
}

function promptTextOfBody(bodyObj) {
  if (!bodyObj || typeof bodyObj !== "object") return "";
  const parts = [];
  if (Array.isArray(bodyObj.messages)) {
    for (const m of bodyObj.messages) {
      if (!m || typeof m !== "object") continue;
      parts.push(contentTextOf(m.content));
      if (m.tool_calls) parts.push(JSON.stringify(m.tool_calls));
    }
  }
  if (bodyObj.tools) parts.push(JSON.stringify(bodyObj.tools));
  return parts.filter(Boolean).join("\n");
}

function openaiError(status, message, signIn) {
  const headers = { "Content-Type": "application/json" };
  if (signIn) headers["X-Magpie-Sign-In"] = signIn;
  return new Response(JSON.stringify({ error: { message: String(message).slice(0, 500), type: status === 401 ? "authentication_error" : "upstream_error", code: status } }), {
    status,
    headers,
  });
}

export async function DuMatePlugin(_input, _options) {
  const __plugin = {
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] = {
        ...(cfg.provider[PROVIDER_ID] || {}),
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: CHAT_BASE,
        models: { ...STATIC_MODELS, ...(cfg.provider[PROVIDER_ID]?.models || {}) },
      };
    },

    provider: {
      id: PROVIDER_ID,
      async models(p, { auth, signal } = {}) {
        const out = { ...(p?.models || {}) };
        if (!Object.keys(out).length) Object.assign(out, STATIC_MODELS);
        try {
          const tk = await gatewayTokenForAuth(auth || {}, {});
          if (!tk.ok || !tk.token) return applyFriendlyModelNames(out);
          const r = await fetchGatewayModels(tk.token, signal);
          const rows = Array.isArray(r.json?.data) ? r.json.data : null;
          if (r.status !== 200 || !rows || !rows.length) return applyFriendlyModelNames(out);
          const next = {};
          const rowById = new Map();
          for (const row of rows) {
            if (!row || typeof row.id !== "string" || !row.id || isInternalModel(row.id)) continue;
            const entry = toModelEntry(row, out[row.id]);
            entry.name = friendlyModelName(row.id, row);
            next[row.id] = entry;
            rowById.set(row.id, row);
          }
          return applyFriendlyModelNames(Object.keys(next).length ? next : out, rowById);
        } catch {
          return applyFriendlyModelNames(out);
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      // token 到期前 15 分钟续期（网关 token 官方约 13 小时有效）
      refreshLead: 15 * 60_000,

      methods: [
        // 方式 1：独立 Google Chrome 登录百度账号（官方 login.bce.baidu.com 入口），CDP Network.getAllCookies 轮询 BDUSS + bce-sessionid
        {
          type: "oauth",
          label: "百度账号网页登录（官方入口，推荐）",
          async authorize(inputs) {
            // 默认打开官方 OAuth 入口 login.bce.baidu.com（种下 console.bce.baidu.com 的 bce-sessionid），
            // 绝不默认走 passport.baidu.com（passport 只给 .baidu.com 的 BDUSS，不给控制台会话 Cookie）
            const entry = inputs?.entry === "passport" ? "passport" : inputs?.entry === "dumate" ? "dumate" : "bce";
            const site = entry === "passport"
              ? `https://passport.baidu.com/v2/?login&tpl=mn&u=${encodeURIComponent("https://console.bce.baidu.com/")}`
              : entry === "dumate"
                ? `https://www.dumate.cn/app?redirect=${encodeURIComponent("https://login.bce.baidu.com/?from=oa_dumate&redirect=https%3A%2F%2Fconsole.bce.baidu.com%2F")}`
                : OFFICIAL_LOGIN_URL;
            const win = await chromeLauncher({
              startUrl: site,
              namespace: "dumate",
              rootDir: dataDir(),
            });
            const sleepFn = (ms) => sleep(ms).catch(() => {});
            const collectCookies = async () => {
              let cookies = [];
              try { cookies = await cdpCookieReader(win.port, { timeoutMs: 5000 }); } catch {}
              // 优先保留 console.bce.baidu.com 域的 bce-sessionid / bce-user-info（控制台会话专用）
              const map = new Map();
              const consoleMap = new Map();
              for (const c of cookies) {
                const d = String(c.domain || "");
                if (d.includes("baidu.com") || d.includes("dumate.cn")) {
                  const name = String(c.name || "");
                  const val = String(c.value || "");
                  map.set(name, val);
                  if (d === "console.bce.baidu.com" || d === ".console.bce.baidu.com" || d.endsWith(".bce.baidu.com")) {
                    if (val) consoleMap.set(name, val);
                  }
                }
              }
              for (const [k, v] of consoleMap) map.set(k, v);
              return normalizeCookie([...map.entries()].map(([k, v]) => `${k}=${v}`).join("; "));
            };
            const getPageUrl = async () => {
              try {
                const r = await fetch(`http://127.0.0.1:${win.port}/json/list`, { signal: AbortSignal.timeout(2500) });
                const list = await r.json();
                const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === "page");
                return pages.map((p) => String(p.url || "")).join(" ");
              } catch { return ""; }
            };
            const tryBrowserTokenGet = async (cookieHint) => {
              if (process.env.DUMATE_DISABLE_INPAGE_TOKEN === "1") return null;
              const ver = clientVersion();
              const expr = `(async () => {
                try {
                  const r = await fetch('/api/dumate/app/token/get', {
                    method: 'GET',
                    credentials: 'include',
                    headers: { accept: 'application/json', 'X-Dumate-Client-Type': 'desktop', 'dumate-version': ${JSON.stringify(ver)} }
                  });
                  const text = await r.text();
                  let j = null; try { j = JSON.parse(text); } catch {}
                  return { status: r.status, token: j?.result?.token || '', expired_at: j?.result?.expired_at || '', text: text.slice(0, 300) };
                } catch (e) { return { error: String(e && e.message || e) }; }
              })()`;
              try {
                const r = await cdpPageEvaluator(win.port, expr, { timeoutMs: 15_000 });
                if (r && r.status === 200 && typeof r.token === "string" && r.token) {
                  const exp = r.expired_at ? Date.parse(r.expired_at) : NaN;
                  const expiresAt = Number.isFinite(exp) ? exp : Date.now() + FALLBACK_TOKEN_TTL_MS;
                  return { ok: true, token: r.token, expiresAt, fromBrowser: true };
                }
              } catch {}
              return null;
            };

            const cookiePromise = (async () => {
              const deadline = Date.now() + 5 * 60_000;
              try {
                let navigatedToConsoleOnce = false;
                while (Date.now() < deadline) {
                  if (win.child && win.child.exitCode !== null) throw new Error("Google Chrome 登录窗口已被手动关闭");
                  let cookieStr = await collectCookies();
                  const bduss = (/(?:^|;\s*)BDUSS=([^;]+)/.exec(cookieStr) || [])[1] || "";
                  const pageUrls = await getPageUrl();
                  const onConsole = /https:\/\/console\.bce\.baidu\.com\//.test(pageUrls);
                  const hasSession = hasBceSessionId(cookieStr);
                  // 绝不能一见 BDUSS 就关窗！passport 中途先发 BDUSS，必须等 bce-sessionid 或回跳 console
                  const readyToExchange = bduss.length >= 20 && (hasSession || onConsole);
                  if (readyToExchange) {
                    // 给 .baidu.com / console 的 bce-user-info 等 Cookie 一点落盘时间
                    if (!csrfFromCookie(cookieStr)) {
                      await sleepFn(1500);
                      cookieStr = await collectCookies();
                    }
                    // 先确保浏览器停在 console.bce.baidu.com（触发控制台种 bce-sessionid / bce-user-info）
                    let urlsAfter = await getPageUrl();
                    if (!/https:\/\/console\.bce\.baidu\.com\//.test(urlsAfter) && (!hasSession || !navigatedToConsoleOnce)) {
                      navigatedToConsoleOnce = true;
                      try { await cdpPageEvaluator(win.port, `location.replace('https://console.bce.baidu.com/'); true`, { timeoutMs: 5000 }); } catch {}
                      await sleepFn(3500);
                      cookieStr = await collectCookies();
                    }
                    // 关窗前在浏览器上下文内直接 fetch token/get（浏览器 TLS 指纹 + HttpOnly Cookie 最完整）
                    let browserTk = await tryBrowserTokenGet(cookieStr);
                    if (browserTk) cookieStr = await collectCookies().then((c) => c || cookieStr);
                    // 若浏览器内报登录过期，导航一次控制台首页触发种 Cookie 后重试一轮
                    if (!browserTk && hasBceSessionId(cookieStr)) {
                      try { await cdpPageEvaluator(win.port, `location.replace('https://console.bce.baidu.com/'); true`, { timeoutMs: 5000 }); } catch {}
                      await sleepFn(4000);
                      cookieStr = await collectCookies();
                      browserTk = await tryBrowserTokenGet(cookieStr);
                      if (browserTk) cookieStr = await collectCookies().then((c) => c || cookieStr);
                    }
                    try { await win.close(); } catch {}
                    return { cookieStr, browserTk };
                  }
                  await sleepFn(1500);
                }
                throw new Error("等待百度登录超时（5 分钟未检测到完整的 BDUSS + bce-sessionid 会话）");
              } catch (e) {
                try { await win.close(); } catch {}
                throw e;
              }
            })();
            return {
              url: "",
              instructions: "已为你打开独立的 Google Chrome 窗口（官方百度智能云登录入口）。请登录百度账号，窗口会自动回跳控制台建立会话、拿到 token 后自动关闭。",
              method: "auto",
              opened: true,
              async callback() {
                try {
                  const { cookieStr, browserTk } = await cookiePromise;
                  if (!hasBduss(cookieStr)) throw new Error("未捕获到有效的 BDUSS Cookie，请重新登录");
                  let tk = browserTk;
                  if (!tk || !tk.ok) {
                    tk = await exchangeGatewayToken(cookieStr, { force: true });
                  } else {
                    // 浏览器内拿到的 token 同步写入本地缓存，避免后续立刻用 Cookie 再换票
                    tokenCache.set(sha256Hex(cookieStr), { token: tk.token, expiresAt: tk.expiresAt });
                  }
                  if (!tk.ok) throw new Error(tk.message || "Cookie 换取网关 token 失败");
                  const info = await fetchUserInfo(cookieStr);
                  return makeOAuthCredential(cookieStr, tk, info, "chrome");
                } finally {
                  if (win && typeof win.close === "function") {
                    try { await win.close(); } catch {}
                  }
                }
              },
            };
          },
          prompts: [
            {
              type: "select",
              key: "entry",
              message: "选择登录入口页面",
              options: [
                { label: "官方登录入口（login.bce.baidu.com，推荐）", value: "bce" },
                { label: "百度通行证登录页（需回跳控制台，备用）", value: "passport" },
              ],
            },
          ],
        },

        // 方式 2：粘贴百度 Cookie / BDUSS
        {
          type: "oauth",
          label: "粘贴百度 Cookie / BDUSS 登录",
          prompts: [
            {
              type: "password",
              key: "cookie",
              message: "百度 Cookie 或 BDUSS（支持整段 Cookie、BDUSS=xxx 或纯 BDUSS 字符串）",
              placeholder: "BDUSS=...; STOKEN=...; bce-user-info=...",
              validate: (v) => (normalizeCookie(v).includes("BDUSS=") ? undefined : "请粘贴包含 BDUSS 的 Cookie 或纯 BDUSS 值"),
            },
            {
              type: "password",
              key: "stoken",
              message: "STOKEN（可选，粘贴整段 Cookie 时无需填写）",
              required: false,
            },
          ],
          async authorize(inputs) {
            const cookie = normalizeCookie(inputs?.cookie, { stoken: inputs?.stoken });
            if (!hasBduss(cookie)) throw new Error("请提供有效的 BDUSS（长度至少 20 位）");
            return {
              url: "",
              instructions: "正在在线验证百度 Cookie 并换取 DuMate 网关 token…",
              method: "auto",
              opened: true,
              async callback() {
                const tk = await exchangeGatewayToken(cookie, { force: true });
                if (!tk.ok) {
                  if (tk.status === 429) throw new Error("换取网关 token 触发限流（429），请 1 小时后再试");
                  throw new Error(`${tk.message}${tk.expired ? "（Cookie/BDUSS 无效或已过期）" : ""}`);
                }
                const info = await fetchUserInfo(cookie);
                return makeOAuthCredential(cookie, tk, info, "paste-cookie");
              },
            };
          },
        },

        // 方式 3：粘贴网关 token / API Key 直连
        {
          type: "api",
          label: "粘贴 DuMate 网关 token / API Key（无需 Cookie，不参与签到）",
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "DuMate 网关访问 token 或 API Key（可带 Bearer 前缀）",
              placeholder: "Bearer ...",
              validate: (v) => (String(v || "").trim().replace(/^Bearer\s+/i, "") ? undefined : "必填"),
            },
          ],
          async authorize(inputs) {
            const key = String(inputs?.apiKey || "").trim().replace(/^Bearer\s+/i, "");
            if (!key) throw new Error("请输入网关 token 或 API Key");
            // 宿主对 type:"api" 方法直接读取 authorize 返回的 { type:"success", key, metadata }
            const r = await fetchGatewayModels(key);
            if (r.status === 401) return { type: "failed", error: "网关 token / API Key 已被拒绝（401），请重新获取" };
            if (r.status !== 200 || !Array.isArray(r.json?.data)) {
              return { type: "failed", error: `网关 token 校验失败（HTTP ${r.status || "网络异常"}）` };
            }
            const idHint = sha256Hex(key).slice(0, 10);
            return {
              type: "success",
              key,
              accountId: `API Key (${idHint})`,
              metadata: {
                mode: "apikey",
                label: `API Key (${idHint})`,
                expiresAt: Date.now() + 12 * 3600_000,
              },
            };
          },
        },
      ],

      async refresh(auth) {
        if (!auth || typeof auth !== "object") throw Object.assign(new Error("无效凭证"), { signIn: "expired" });
        const cookie = cookieFromAuth(auth);
        // 纯 API Key 槽位没有可续期凭证，原样返回
        if (!cookie) {
          if (auth.type === "api" || auth.key || auth.metadata?.mode === "apikey") return { ...auth };
          return { ...auth };
        }
        const r = await exchangeGatewayToken(cookie, { force: true });
        if (r.ok) {
          const next = {
            ...auth,
            type: "oauth",
            access: r.token,
            refresh: cookie,
            expires: Math.max(Date.now() + 60_000, r.expiresAt - TOKEN_SKEW_MS),
            metadata: { ...(auth.metadata || {}), cookie },
          };
          return next;
        }
        // 仅 401 或明确 token 失效判 expired；403/429/5xx/网络超时一律 kept（不标过期）
        if (r.expired || r.status === 401) {
          throw Object.assign(new Error("DuMate: 百度 Cookie/BDUSS 已失效（401），请重新登录"), { signIn: "expired" });
        }
        return { ...auth, signIn: "kept" };
      },

      async loader(getAuth) {
        return {
          baseURL: CHAT_BASE,
          apiKey: "dumate",
          async fetch(input, init = {}) {
            const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || CHAT_BASE;
            const pathname = (() => { try { return new URL(rawUrl, CHAT_BASE).pathname; } catch { return ""; } })();
            const method = String(init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
            const auth = (await getAuth().catch(() => null)) || {};
            const cookie = cookieFromAuth(auth);

            let tokenResult = await gatewayTokenForAuth(auth);
            if (!tokenResult.ok || !tokenResult.token) {
              return openaiError(401, tokenResult.message || "缺少 DuMate 网关 token，请重新登录", cookie ? "expired" : undefined);
            }

            const buildHeaders = (tk) => {
              const headers = new Headers(init.headers || {});
              for (const k of [...headers.keys()]) {
                if (k.toLowerCase().startsWith("x-magpie-") || k.toLowerCase().startsWith("x-stainless-")) headers.delete(k);
              }
              headers.set("authorization", `Bearer ${tk}`);
              headers.set("content-type", "application/json");
              headers.set("user-agent", BROWSER_UA);
              return headers;
            };

            let targetPath = null;
            if (/\/chat\/completions$/.test(pathname) && method === "POST") targetPath = CHAT_PATH;
            else if (/\/models$/.test(pathname) && method === "GET") targetPath = MODELS_PATH;
            else return openaiError(404, `DuMate 插件不支持的上游路径：${pathname}`);

            const isChatPost = targetPath === CHAT_PATH;
            let bodyObj = null;
            let outgoingBody;
            if (method !== "GET") {
              let rawBody = init.body;
              if (rawBody === undefined && input instanceof Request) {
                try { rawBody = await input.clone().text(); } catch { rawBody = undefined; }
              }
              if (rawBody !== undefined && rawBody !== null) {
                const rawStr = typeof rawBody === "string"
                  ? rawBody
                  : rawBody instanceof ArrayBuffer
                    ? new TextDecoder().decode(new Uint8Array(rawBody))
                    : ArrayBuffer.isView(rawBody)
                      ? new TextDecoder().decode(rawBody)
                      : (typeof rawBody?.text === "function" ? await rawBody.text() : String(rawBody));
                outgoingBody = rawStr;
                if (isChatPost) {
                  try {
                    const parsed = JSON.parse(rawStr);
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) bodyObj = parsed;
                  } catch {}
                }
              }
            }
            if (isChatPost && bodyObj) {
              if (bodyObj.stream === true) {
                bodyObj.stream_options = {
                  ...(bodyObj.stream_options && typeof bodyObj.stream_options === "object" ? bodyObj.stream_options : {}),
                  include_usage: true,
                };
              }
              outgoingBody = JSON.stringify(bodyObj);
            }
            const estimatedPrompt = Math.max(1, estTokens(promptTextOfBody(bodyObj)));
            let realPromptSeen = 0;
            const nonZeroUsage = (u, outputChars = 0) => {
              const base = u && typeof u === "object" ? u : {};
              const p = Number(base.prompt_tokens ?? base.input_tokens ?? 0) || 0;
              if (p > 0) realPromptSeen = p;
              const c = Number(base.completion_tokens ?? base.output_tokens ?? 0) || 0;
              const prompt_tokens = p > 0 ? p : (realPromptSeen > 0 ? realPromptSeen : estimatedPrompt);
              const completion_tokens = c > 0 ? c : Math.max(1, estTokens("x".repeat(outputChars)));
              return { ...base, prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
            };
            const ensureStreamUsage = (upstreamBody) => {
              if (!upstreamBody || typeof upstreamBody.getReader !== "function") return upstreamBody;
              const reader = upstreamBody.getReader();
              const dec = new TextDecoder();
              const enc = new TextEncoder();
              let rest = "";
              let lastUsage = null;
              let lastChunkPrompt = 0;
              let outputChars = 0;
              let sawDone = false;
              const chunkMeta = () => ({ id: `chatcmpl-dumate-${Date.now()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: String(bodyObj?.model || "dumate") });
              const usageOnlyFrame = () => `data: ${JSON.stringify({ ...chunkMeta(), choices: [], usage: nonZeroUsage(lastUsage, outputChars) })}\n\n`;
              const handleEvent = (ev) => {
                if (sawDone) return "";
                const dataLines = ev.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart());
                if (!dataLines.length) return ev ? `${ev}\n\n` : "";
                const isDone = dataLines.some((d) => d === "[DONE]");
                const outFrames = [];
                let suppressOriginal = false;
                for (const d of dataLines) {
                  if (d === "[DONE]") continue;
                  let j = null;
                  try { j = JSON.parse(d); } catch {}
                  if (!j || typeof j !== "object") { outFrames.push(`data: ${d}`); continue; }
                  if (Array.isArray(j.choices)) {
                    for (const c of j.choices) {
                      const dc = c?.delta?.content;
                      const dr = c?.delta?.reasoning_content;
                      if (typeof dc === "string") outputChars += dc.length;
                      if (typeof dr === "string") outputChars += dr.length;
                      const mc = c?.message?.content;
                      if (typeof mc === "string") outputChars += mc.length;
                    }
                  }
                  const hasFinish = Array.isArray(j.choices) && j.choices.some((c) => c && c.finish_reason);
                  if ("usage" in j && j.usage !== undefined && j.usage !== null) {
                    j.usage = nonZeroUsage(j.usage, outputChars);
                    lastUsage = j.usage;
                    lastChunkPrompt = j.usage.prompt_tokens;
                  } else if (hasFinish) {
                    j.usage = nonZeroUsage(lastUsage, outputChars);
                    lastUsage = j.usage;
                    lastChunkPrompt = j.usage.prompt_tokens;
                  }
                  outFrames.push(`data: ${JSON.stringify(j)}`);
                }
                if (isDone) {
                  if (lastChunkPrompt <= 0) outFrames.push(`data: ${JSON.stringify({ ...chunkMeta(), choices: [], usage: nonZeroUsage(lastUsage, outputChars) })}`);
                  outFrames.push("data: [DONE]");
                  sawDone = true;
                }
                return outFrames.length ? outFrames.join("\n\n") + "\n\n" : "";
              };
              return new ReadableStream({
                async pull(controller) {
                  for (;;) {
                    const cut = rest.indexOf("\n\n");
                    if (cut >= 0) {
                      const ev = rest.slice(0, cut).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
                      rest = rest.slice(cut + 2).replace(/^\r?\n/, "");
                      const out = handleEvent(ev);
                      if (out) { controller.enqueue(enc.encode(out)); return; }
                      continue;
                    }
                    const { done, value } = await reader.read();
                    if (done) {
                      rest += dec.decode();
                      if (rest.trim() && !sawDone) { controller.enqueue(enc.encode(handleEvent(rest.replace(/\r\n/g, "\n")))); rest = ""; return; }
                      if (!sawDone && lastChunkPrompt <= 0) { controller.enqueue(enc.encode(usageOnlyFrame())); lastChunkPrompt = 1; return; }
                      if (!sawDone) { controller.enqueue(enc.encode("data: [DONE]\n\n")); sawDone = true; return; }
                      controller.close();
                      return;
                    }
                    rest += dec.decode(value, { stream: true });
                  }
                },
                cancel(reason) { return reader.cancel(reason).catch(() => {}); },
              });
            };
            const ensureJsonUsage = async (res) => {
              try {
                const ct = String(res.headers.get("content-type") || "");
                if (!ct.includes("json") || res.bodyUsed) return res;
                const text = await res.text();
                const j = JSON.parse(text);
                if (!j || typeof j !== "object" || Array.isArray(j)) return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
                j.usage = nonZeroUsage(j.usage, 0);
                const headers = new Headers(res.headers);
                headers.delete("content-length");
                headers.delete("content-encoding");
                return new Response(JSON.stringify(j), { status: res.status, statusText: res.statusText, headers });
              } catch { return res; }
            };

            const doFetch = async (tk) => {
              try {
                return await fetch(`${CHAT_BASE}${targetPath}`, {
                  method,
                  headers: buildHeaders(tk),
                  body: method === "GET" ? undefined : outgoingBody,
                  signal: init.signal,
                });
              } catch (e) {
                return openaiError(502, `连接 DuMate 网关失败：${e?.message || e}`);
              }
            };

            let res = await doFetch(tokenResult.token);
            // 网关 token 过期导致 401 时：有 Cookie 则强制换 token 重试一次
            if (res.status === 401 && cookie) {
              try { await res.body?.cancel?.(); } catch {}
              tokenResult = await exchangeGatewayToken(cookie, { force: true });
              if (!tokenResult.ok) {
                const expired = tokenResult.status === 401 || tokenResult.expired;
                return openaiError(expired ? 401 : (tokenResult.status || 503), tokenResult.message, expired ? "expired" : "kept");
              }
              res = await doFetch(tokenResult.token);
            }
            if (res.status === 401 || res.status === 403 || res.status === 429) {
              const extraHeaders = { "Content-Type": res.headers.get("content-type") || "application/json" };
              if (res.headers.get("retry-after")) extraHeaders["Retry-After"] = res.headers.get("retry-after");
              extraHeaders["X-Magpie-Sign-In"] = res.status === 401 ? "expired" : "kept";
              return new Response(res.body, { status: res.status, headers: extraHeaders });
            }
            if (isChatPost && res.ok) {
              if (bodyObj?.stream === true || /text\/event-stream/i.test(String(res.headers.get("content-type") || ""))) {
                const headers = new Headers(res.headers);
                headers.set("content-type", "text/event-stream; charset=utf-8");
                headers.delete("content-length");
                headers.delete("content-encoding");
                return new Response(ensureStreamUsage(res.body), { status: res.status, statusText: res.statusText, headers });
              }
              return ensureJsonUsage(res);
            }
            return res;
          },
        };
      },

      async usage(getAuth, _provider) {
        const auth = (await getAuth().catch(() => null)) || {};
        const cookie = cookieFromAuth(auth);
        const apiKey = auth.key || (auth.metadata?.mode === "apikey" ? auth.access : "");
        if (!cookie && !apiKey && !auth.access) return { error: "未登录", signIn: "kept", windows: [] };

        if (!cookie) {
          const tk = await gatewayTokenForAuth(auth);
          const r = await fetchGatewayModels(tk.token || "");
          return {
            plan: "DuMate API Key 直连",
            balance: r.status === 200 ? "API Key 可用（积分需 Cookie 查询）" : `API Key 状态异常（HTTP ${r.status || "网络"}）`,
            signIn: r.status === 401 ? "expired" : "kept",
            windows: [
              { name: "API Key 状态", aside: true, display: r.status === 200 ? "网关验证通过" : "网关验证未通过，可能已过期" },
              { name: "积分查询说明", aside: true, display: "纯网关 token 不含网页 Cookie，无法查询积分包与签到；请用 Cookie 登录查看" },
            ],
          };
        }

        const [quota, ci] = await Promise.all([queryQuotaOverview(cookie), queryCheckinInfo(cookie)]);
        if (!quota.ok) {
          return {
            error: quota.error,
            signIn: quota.expired ? "expired" : "kept",
            windows: [],
          };
        }
        const windows = [];
        // 纯文本 aside 行（不带 used/amount/limit/balance 数值字段），宿主 w.Text=true 只渲染 display，不画进度条也不拼百分比。
        const balanceText = quota.granted > 0
          ? `剩余 ${quota.remaining} 积分（已用 ${quota.used} / 共 ${quota.granted}）`
          : `剩余 ${quota.remaining} 积分`;
        windows.push({ name: "积分余额", aside: true, display: balanceText });
        let checkinText;
        if (ci.kind === "ok") {
          if (ci.hasIssued) {
            const parts = ["今日已签"];
            if (ci.streak > 0) parts.push(`连续 ${ci.streak} 天`);
            if (ci.totalPoints !== undefined) parts.push(`累计 ${ci.totalPoints} 分`);
            checkinText = parts.join(" · ");
          } else {
            const canClaim = ci.remainingGrant ?? ci.totalGrant;
            checkinText = canClaim !== undefined && canClaim > 0 ? `今日未签 · 可领 ${canClaim} 积分` : "今日未签";
          }
        } else {
          checkinText = ci.kind === "expired" ? "登录态失效，暂无法查询签到状态" : "签到状态暂未获取，稍后刷新查看";
        }
        windows.push({ name: "今日签到", aside: true, display: checkinText });
        return {
          plan: quota.isSubscribed ? "DuMate 订阅会员" : "DuMate 免费版",
          signIn: "kept",
          windows,
        };
      },

      async checkin(getAuth) {
        const now = Date.now();
        const tomorrowIso = nextBjCheckinIso(now);
        const auth = (await getAuth().catch(() => null)) || {};
        const cookie = cookieFromAuth(auth);
        if (!cookie) {
          if (auth.key || auth.access || auth.metadata?.mode === "apikey") {
            return { outcome: "ineligible", signIn: "kept", until: tomorrowIso, message: "当前为纯网关 token / API Key 登录，无网页 Cookie，无法参加每日签到；请改用 Cookie 登录" };
          }
          return { outcome: "ineligible", signIn: "kept", until: tomorrowIso, message: "尚未登录百度搭子，请先登录" };
        }

        // 1. 领前预查状态（幂等预检，已领不发写请求）
        const pre = await queryCheckinInfo(cookie);
        if (pre.kind === "expired") {
          return { outcome: "failed", signIn: "expired", until: tomorrowIso, message: `登录失效：${pre.message}` };
        }
        if (pre.kind === "captcha") {
          return { outcome: "captcha", signIn: "kept", until: tomorrowIso, message: `${pre.message}，请到网页手动完成一次签到` };
        }
        if (pre.kind === "rate") {
          const until = pre.until || retryAfterUntil(null, now);
          return { outcome: "failed", signIn: "kept", until, message: `${pre.message}，已按 Retry-After 退避` };
        }
        if (pre.kind === "forbidden") {
          return { outcome: "failed", signIn: "kept", until: tomorrowIso, message: `${pre.message}（HTTP 403，保留登录态）` };
        }
        if (pre.kind === "version_gate") {
          return { outcome: "ineligible", signIn: "kept", until: tomorrowIso, message: "签到接口返回 410105（客户端版本未达门槛），可设置环境变量 DUMATE_VERSION 为最新桌面版版本号后重试" };
        }
        if (pre.kind !== "ok") {
          return { outcome: "failed", signIn: "kept", until: tomorrowIso, message: `${pre.message || "查询签到状态失败"}，已安排下次重查` };
        }

        const needClaim = !pre.hasIssued || (pre.remainingGrant !== undefined && pre.remainingGrant > 0);
        if (!needClaim) {
          return {
            outcome: "done",
            ...(pre.totalPoints !== undefined ? { credit: pre.totalPoints } : {}),
            ...(pre.streak ? { streak: pre.streak } : {}),
            until: tomorrowIso,
            message: `今日已签到${pre.streak ? `，连续 ${pre.streak} 天` : ""}${pre.totalPoints !== undefined ? `（累计 ${pre.totalPoints} 积分）` : ""}`,
          };
        }

        // 跨进程本地当日防重：今天已尝试过领取的，只回查状态不再 POST
        const dayRec = readDayRecord(cookie);
        if (dayRec?.attempted) {
          const re = await queryCheckinInfo(cookie);
          if (re.kind === "ok" && re.hasIssued) {
            return { outcome: "done", signIn: "kept", until: tomorrowIso, ...(re.totalPoints !== undefined ? { credit: re.totalPoints } : {}), message: "今日签到已确认到账（本日不再重复提交）" };
          }
          return { outcome: "failed", signIn: "kept", until: tomorrowIso, message: "今日已提交过签到但服务端尚未确认到账，已安排明日再查（不重复写入）" };
        }

        // 2. 执行领取（桌面端口径请求头）
        writeDayRecord(cookie, { day: beijingToday(now), attempted: true, attemptedAt: now });
        const claim = await consoleCall(CHECKIN_CLAIM_PATH, { method: "POST", cookie, body: {} });
        if (isExplicitAuthFailure(claim)) {
          // 401 后立刻回查一次：若其实已签则按 done 处理
          const re = await queryCheckinInfo(cookie);
          if (re.kind === "ok" && re.hasIssued) {
            return { outcome: "done", signIn: "kept", until: tomorrowIso, ...(re.totalPoints !== undefined ? { credit: re.totalPoints } : {}), message: "今日已签到（领取回执幂等确认）" };
          }
          return { outcome: "failed", signIn: "expired", until: tomorrowIso, message: "领取签到时登录态已失效（401），请重新登录" };
        }
        if (claim.status === 429) {
          return { outcome: "failed", signIn: "kept", until: retryAfterUntil(claim.headers, now), message: "领取签到触发限流（HTTP 429），按 Retry-After 至少退避 1 小时" };
        }
        if (isCaptchaLike(claim)) {
          return { outcome: "captcha", signIn: "kept", until: tomorrowIso, message: "领取签到时遇到滑块/人机验证，请前往 DuMate 客户端或网页完成" };
        }
        if (Number(claim.json?.code) === 410105 || Number(claim.json?.error?.code) === 410105 || /410105/.test(String(claim.json?.message || claim.json?.error || ""))) {
          return { outcome: "ineligible", signIn: "kept", until: tomorrowIso, message: "领取被拒（code 410105）：客户端版本未达活动门槛，请通过 DUMATE_VERSION 指定新版桌面端版本号" };
        }
        if (claim.status === 403) {
          return { outcome: "failed", signIn: "kept", until: tomorrowIso, message: "领取接口返回 403（可能被风控或需更新客户端版本号），保留登录态，明日再试" };
        }

        const claimOk = claim.status === 200 && claim.json?.success === true && claim.json?.code !== 410105;
        const rawResult = claim.json?.result;
        const earned = typeof rawResult === "number" ? rawResult : (rawResult && typeof rawResult === "object" && Number.isFinite(Number(rawResult.points)) ? Number(rawResult.points) : undefined);

        // 3. 领后回查确认（确认已签才报 claimed，绝不盲报成功）
        let post = await queryCheckinInfo(cookie);
        if (post.kind !== "ok" && claimOk) {
          await sleep(1500).catch(() => {});
          post = await queryCheckinInfo(cookie);
        }
        if (post.kind === "ok" && post.hasIssued) {
          writeDayRecord(cookie, { day: beijingToday(now), attempted: true, confirmed: true, at: now });
          const stillRemaining = post.remainingGrant !== undefined && post.remainingGrant > 0 && pre.remainingGrant !== undefined && pre.remainingGrant > post.remainingGrant;
          const note = claimOk
            ? "签到成功，已回查确认今日奖励到账"
            : (post.issuedToast || "今日签到状态已确认");
          return {
            outcome: "claimed",
            signIn: "kept",
            ...(earned !== undefined ? { credit: earned } : {}),
            ...(post.streak ? { streak: post.streak } : {}),
            until: tomorrowIso,
            message: `${note}${stillRemaining ? `（剩余部分以 PC 端为准：${post.issuedToast}）` : ""}`,
          };
        }
        if (claimOk) {
          return { outcome: "failed", signIn: "kept", until: tomorrowIso, message: "领取接口返回成功，但回查尚未确认落账；今日不再重发写请求，明日自动核对" };
        }
        const errMsg = claim.json?.message || claim.json?.error || `HTTP ${claim.status || "网络异常"}`;
        return { outcome: "failed", signIn: "kept", until: tomorrowIso, message: `领取未成功：${String(errMsg).slice(0, 200)}` };
      },
    },
  };

  // 包装原生 checkin：同一账号 Cookie 在进程内单飞互斥（cookie/csrfCache/tokenCache 均按 sha256(cookie) 分键，
  // 多账号绝不共享可变 cookie 头）；补齐所有分支的 until 与正确的 signIn，异常不向上 throw。
  const __rawCheckin = __plugin.auth.checkin.bind(__plugin.auth);
  __plugin.auth.checkin = async (getAuth) => {
    const now = Date.now();
    const tomorrowIso = nextBjCheckinIso(now);
    const auth = (await getAuth().catch(() => null)) || {};
    const cookie = cookieFromAuth(auth);
    const runInner = async () => {
      let r;
      try {
        r = await __rawCheckin(async () => auth);
      } catch (e) {
        const msg = String(e?.message || e).slice(0, 180);
        return { outcome: "failed", signIn: "kept", until: tomorrowIso, message: `DuMate 签到异常：${msg}` };
      }
      const out = { ...(r && typeof r === "object" ? r : {}) };
      if (!out.outcome || !["claimed", "done", "ineligible", "inactive", "captcha", "action_required", "failed"].includes(out.outcome)) {
        out.outcome = "failed";
      }
      const t = typeof out.until === "number" ? out.until : Date.parse(out.until || "");
      if (!Number.isFinite(t) || t <= now) out.until = tomorrowIso;
      // 仅真 401 判 expired，403/429/5xx 一律 kept
      if (out.signIn !== "expired") out.signIn = "kept";
      return out;
    };
    if (!cookie) return runInner();
    const k = sha256Hex(cookie);
    if (checkinInflight.has(k)) return checkinInflight.get(k);
    const task = runInner().finally(() => { if (checkinInflight.get(k) === task) checkinInflight.delete(k); });
    checkinInflight.set(k, task);
    return task;
  };
  return __plugin;
}
const checkinInflight = new Map();

// 测试辅助挂载点（普通对象，不会被宿主当作插件工厂执行）
export const _internal = {
  providerId: PROVIDER_ID,
  normalizeCookie,
  csrfFromCookie,
  nextBjCheckinIso,
  beijingToday,
  exchangeGatewayToken,
  queryCheckinInfo,
  queryQuotaOverview,
  cookieFromAuth,
  toModelEntry,
  isInternalModel,
  friendlyModelName,
  FRIENDLY_MODEL_NAMES,
  setChromeLauncher(fn) { chromeLauncher = fn || ((opts) => launchChromeWindow(opts)); },
  setCdpCookieReader(fn) { cdpCookieReader = fn || defaultCdpCookieReader; },
  setCdpPageEvaluator(fn) { cdpPageEvaluator = fn || defaultCdpEval; },
  setTokenCacheForTest(cookie, value) { if (value) tokenCache.set(sha256Hex(cookie), value); else tokenCache.delete(sha256Hex(cookie)); },
  clientVersion,
  buildDesktopUserAgent,
  isExplicitAuthFailure,
  OFFICIAL_LOGIN_URL,
  estTokens,
  clearCaches() { tokenInflight.clear(); tokenCache.clear(); csrfCache.clear(); checkinInflight.clear(); cachedDesktopVersion = null; },
  checkinInflight,
};
