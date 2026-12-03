/**
 * title.js — 窗口标题清洗 / 平台判定 / 文件名净化
 *
 * 纯函数模块：不依赖 DSH、不读写文件，可直接用 node --test 覆盖。
 *
 * 后缀表迁移自 dsh-video-coursemap 2.0.0（MIT），并修复两处真实缺陷：
 *   1) Edge 标题里夹着零宽字符（U+200B），' - Microsoft Edge' 永远匹配不上；
 *   2) Edge 多标签分组后缀「和另外 N 个页面 - 个人」没有剥离，清洗后标题仍含
 *      「哔哩哔哩」，被旧插件的列表页守卫误杀 —— B 站视频于是永远不处理。
 */

const ZERO_WIDTH_RE = /[\u200B-\u200F\u00AD\u2060\uFEFF]/g
const SPACE_RE = /[\s\u00A0]+/g

/** 浏览器 / 视频客户端进程名（统一小写、去 .exe 后比较）。 */
export const BROWSER_PROCESSES = new Set([
  // 浏览器
  'chrome', 'msedge', 'edge', 'firefox', 'iexplore', 'opera', 'brave', 'chromium',
  'vivaldi', 'yandex', 'librewolf', 'waterfox',
  '360chrome', '360se', '360browser', 'qqbrowser', 'sogouexplorer', 'maxthon', 'ucbrowser', 'quark', '夸克',
  // 视频客户端
  'bilibili', '哔哩哔哩', 'douyin', '抖音', 'aweme',
  'kuaishou', '快手', 'xigua', '西瓜视频',
  'youku', '优酷', 'iqiyi', '爱奇艺', 'pps',
  'qqlive', 'tencentvideo', '腾讯视频', 'mgtv', '芒果tv', 'migu', '咪咕视频',
  'weishi', '微视', 'sohuvideo', '搜狐视频', 'letv', '乐视',
  // 本地播放器
  'potplayer', 'vlc', 'mpv', 'kmplayer', 'mpc-hc', 'mpc-be',
])

/** 浏览器名后缀（长的在前，避免 'Edge' 先匹配掉 ' - Microsoft Edge' 的一部分）。 */
const BROWSER_SUFFIXES = [
  ' - Microsoft Edge', ' - Google Chrome', ' - Mozilla Firefox', ' - Internet Explorer',
  ' - Chromium', ' - Opera', ' - Brave', ' - Vivaldi', ' - Yandex',
  ' - 微软 Edge', ' - 谷歌浏览器', ' - 火狐浏览器', ' - 360极速浏览器', ' - 360安全浏览器',
]

/** 视频平台名后缀。 */
const PLATFORM_SUFFIXES = [
  '_哔哩哔哩_bilibili', '_哔哩哔哩', ' - 哔哩哔哩', ' - bilibili', '-bilibili', ' - Bilibili',
  ' - YouTube', ' - 优酷', ' - 爱奇艺', ' - 腾讯视频', ' - 芒果TV', ' - 抖音', ' - 快手', ' - 夸克', ' - Quark',
]

/** Edge 多标签分组后缀。 */
const TAB_GROUP_RE = /[\s]*[-–—:]?\s*(?:和另外|以及另外|还有另外|另外)\s*\d+\s*个(?:页面|标签页|选项卡)\s*$/
const TAB_GROUP_EN_RE = /[\s]*[-–—:]?\s*and\s+\d+\s+more\s+(?:pages?|tabs?)\s*$/i

/** 浏览器档案名后缀（个人 / 工作 / 学校 / 家庭）。只在标题里出现过标签分组后缀时才剥离，避免误伤标题。 */
const PROFILE_SUFFIX_RE = /[\s]*[-–—]\s*(?:个人|工作|学校|家庭|Personal|Work|School|Family)\s*$/i

/** 标签分组后缀是否出现在标题的任意位置（用于放行档案名剥离）。 */
const TAB_GROUP_ANY_RE = /(?:和另外|以及另外|还有另外|另外)\s*\d+\s*个(?:页面|标签页|选项卡)|and\s+\d+\s+more\s+(?:pages?|tabs?)/i

/** 列表页 / 非具体视频页的标题特征。 */
const LISTING_RE = /(哔哩哔哩|bilibili|搜索|首页|排行榜|热门|放映厅|稍后再看|历史记录|动态|消息中心|投稿管理|个人空间)/i

/** 归一化：去零宽字符、全角空格归一、折叠空白。 */
export function normalizeWindowTitle(raw) {
  const text = raw === null || raw === undefined ? '' : String(raw)
  return text.replace(ZERO_WIDTH_RE, '').replace(SPACE_RE, ' ').trim()
}

function stripTabGroup(text) {
  let t = text
  t = t.replace(TAB_GROUP_RE, '')
  t = t.replace(TAB_GROUP_EN_RE, '')
  return t
}

function stripKnownSuffix(text) {
  let t = text
  let changed = true
  while (changed) {
    changed = false
    for (const suffix of BROWSER_SUFFIXES) {
      if (t.endsWith(suffix)) {
        t = t.slice(0, -suffix.length).trim()
        changed = true
      }
    }
    for (const suffix of PLATFORM_SUFFIXES) {
      if (t.endsWith(suffix)) {
        t = t.slice(0, -suffix.length).trim()
        changed = true
      }
    }
  }
  return t
}

/** 判定平台：看归一化后的原始标题里是否带 B 站视频页标记。 */
export function detectPlatform(raw) {
  const text = normalizeWindowTitle(raw)
  if (/_哔哩哔哩/i.test(text)) return 'bilibili'
  if (/ - YouTube/i.test(text)) return 'youtube'
  return 'other'
}

/** 是否是 B 站视频详情页（标记为 _哔哩哔哩 / _哔哩哔哩_bilibili）。 */
export function isBiliVideoPage(raw) {
  return /_哔哩哔哩/i.test(normalizeWindowTitle(raw))
}

/**
 * 清洗一个前台窗口标题。
 * @param {string} raw 原始窗口标题。
 * @returns {{raw: string, title: string, platform: 'bilibili'|'youtube'|'other', tabGroup: boolean}}
 */
export function cleanWindowTitle(raw) {
  const original = raw === null || raw === undefined ? '' : String(raw)
  let text = normalizeWindowTitle(original)
  let tabGroup = false
  for (let i = 0; i < 10; i += 1) {
    const before = text
    // 档案名（如「 - 个人」）夹在视频标题与浏览器名之间，必须先剥，
    // 否则标签分组后缀不在结尾、剥不掉。只在确实出现过标签分组时才剥档案名。
    if (tabGroup || TAB_GROUP_ANY_RE.test(text)) {
      text = text.replace(PROFILE_SUFFIX_RE, '').trim()
    }
    const withoutTab = stripTabGroup(text)
    if (withoutTab !== text) {
      text = withoutTab
      tabGroup = true
    }
    text = stripKnownSuffix(text).trim()
    if (text === before) break
  }
  return { raw: original, title: text, platform: detectPlatform(original), tabGroup }
}

/** 列表页 / 非具体视频页判定（输入是清洗后的标题）。 */
export function isListingTitle(title) {
  const text = normalizeWindowTitle(title)
  if (!text) return true
  return LISTING_RE.test(text)
}

/** 去重键：小写、去掉空白与标点符号。 */
export function normKey(value) {
  return String(value === null || value === undefined ? '' : value)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 学科名净化：去掉 Windows 非法文件名字符，最长 60 字。 */
export function sanitizeSubject(value) {
  const text = normalizeWindowTitle(value)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return '未分类'
  return text.slice(0, 60)
}

/** 文件名净化：去掉非法字符 / 控制字符 / 首尾点空格，最长 limit 字。 */
export function safeFileBase(value, limit) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 80
  let text = String(value === null || value === undefined ? '' : value)
    .replace(ZERO_WIDTH_RE, '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
  if (!text) text = 'note'
  if (text.length > max) text = text.slice(0, max).replace(/[.\s]+$/, '')
  return text || 'note'
}

/** mermaid mindmap 节点文字：去掉括号/引号等特殊字符。 */
export function mermaidSafe(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[()[\]{}|<>'"\u0060\\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

/** 判断进程是否是浏览器 / 视频客户端。 */
export function isBrowserProc(proc) {
  const name = String(proc === null || proc === undefined ? '' : proc).toLowerCase().replace(/\.exe$/i, '').trim()
  return BROWSER_PROCESSES.has(name)
}

/**
 * 是否「浏览器窗口，或标题本身就像 B 站」。
 *
 * 正常情况用进程名判定；但在受限环境（进程列表被过滤、前台是提权进程）里
 * 拿不到进程名时，标题里的「哔哩哔哩 / bilibili」同样足以判定。
 * @param {string} proc 进程名。
 * @param {string} title 前台窗口标题。
 */
export function looksLikeBiliWindow(proc, title) {
  if (isBrowserProc(proc)) return true
  return /哔哩哔哩|bilibili/i.test(String(title || ''))
}

/**
 * 在同目录已有文件名里挑一个不冲突的名字。
 * @param {readonly string[]} existing 目录现有文件名。
 * @param {string} base 净化后的基名（不含扩展名）。
 * @param {string} ext 扩展名（含点）。
 * @returns {string} 可用文件名。
 */
export function pickUniqueName(existing, base, ext) {
  const taken = new Set((existing || []).map((name) => String(name).toLowerCase()))
  const first = base + ext
  if (!taken.has(first.toLowerCase())) return first
  for (let i = 2; i < 1000; i += 1) {
    const candidate = base + ' (' + i + ')' + ext
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return base + ' (' + Date.now() + ')' + ext
}
