/**
 * core.js — 抓取 / 提示词 / Word 转换 / 配置（DSH 插件与独立 Web 端共用）
 *
 * 从 index.js 原样迁出的「无前端依赖」部分：B 站接口、分类与笔记提示词、
 * Markdown→Word 转换、配置解析与校验。两个前端（DSH 插件 / 本地 Web 控制台）
 * 通过它跑同一条流水线，避免逻辑漂移。行为与迁出前一致。
 */

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { mermaidSafe } from './title.js'

/** Markdown 代码围栏（源码里不写反引号，避免与打包/嵌入工具冲突）。 */
export const FENCE = String.fromCharCode(96).repeat(3)

const LIB_DIR = dirname(fileURLToPath(import.meta.url))
/** md2docx.py 的绝对路径（插件根目录下 scripts/）。 */
export const MD2DOCX_PATH = join(LIB_DIR, '..', 'scripts', 'md2docx.py')
export const DEFAULTS = {
  enabled: true,
  pollIntervalMs: 15000,
  stablePolls: 2,
  platform: 'bilibili',
  outputDir: null,
  provider: null,
  model: null,
  maxTokens: 4096,
  titleMinLen: 4,
  fetchContent: true,
  maxRunsPerHour: 6,
  failureCooldownMs: 300000,
  maxFailures: 3,
  newSession: true,
  newSessionAutoRun: true,
  newSessionPreset: null,
  newSessionCwd: null,
  memoryPrompt: true,
  logMaxBytes: 1048576,
  trashRetentionDays: 30,
  foregroundHelper: null,
}

const NUMBER_MIN_ONE = ['pollIntervalMs', 'stablePolls', 'maxTokens', 'titleMinLen', 'maxRunsPerHour', 'maxFailures', 'logMaxBytes']
const NUMBER_MIN_ZERO = ['failureCooldownMs', 'trashRetentionDays']
const BOOLEAN_KEYS = ['enabled', 'fetchContent', 'newSession', 'newSessionAutoRun', 'memoryPrompt']
const STRING_OR_NULL_KEYS = ['outputDir', 'provider', 'model', 'newSessionPreset', 'newSessionCwd', 'foregroundHelper']
const PLATFORMS = ['bilibili', 'any']

// 前台窗口标题读取脚本：结果写入文件，避免 stdout 编码问题（GBK/UTF-8 差异）。
// 逐行拼装（源码里不写反引号），最后用换行连接。
const POLL_PS1 = [
  'param([string]$OutFile)',
  'Add-Type -ErrorAction SilentlyContinue @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class FGWin {',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '}',
  '"@',
  '$h = [IntPtr]::Zero',
  '$sb = New-Object System.Text.StringBuilder 512',
  'for ($i = 0; $i -lt 5; $i++) {',
  '  $h = [FGWin]::GetForegroundWindow()',
  '  if ($h -ne [IntPtr]::Zero) { break }',
  '  Start-Sleep -Milliseconds 120',
  '}',
  '[void][FGWin]::GetWindowText($h, $sb, 512)',
  '$procId = 0',
  '[void][FGWin]::GetWindowThreadProcessId($h, [ref]$procId)',
  '$pname = (Get-Process -Id $procId -ErrorAction SilentlyContinue).ProcessName',
  '$empty = 0',
  'if ($h -eq [IntPtr]::Zero -or $sb.Length -eq 0) { $empty = 1 }',
  '$text = "TITLE=" + $sb.ToString() + [char]10 + "PROC=" + $pname + [char]10 + "EMPTY=" + $empty',
  '[System.IO.File]::WriteAllText($OutFile, $text, (New-Object System.Text.UTF8Encoding($false)))',
  '',
].join('\n')

const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function textOf(error) {
  if (error instanceof Error && error.message) return error.message
  return String(error === undefined || error === null ? '未知错误' : error)
}

function nowText(date) {
  const d = date instanceof Date ? date : new Date()
  const pad = (n) => (n < 10 ? '0' + n : String(n))
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
}

function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true })
}

function atomicWrite(file, content) {
  ensureDir(dirname(file))
  const tmp = file + '.tmp.' + process.pid
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, file)
}

function readConfigFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    return {}
  } catch {
    return {}
  }
}

/**
 * 合并并校验配置：内置默认 < 插件目录 config.json < profile 内联 config。
 * @param {object} inline profile 里给的配置。
 * @param {object} fileConfig 插件目录 config.json 的内容。
 * @returns {object} 已解析默认路径的最终配置。
 * @throws {Error} 未知键或类型不符。
 */
export function resolveConfig(inline, fileConfig) {
  const merged = { ...DEFAULTS }
  for (const source of [fileConfig || {}, inline || {}]) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      throw new Error('dsh-course-notes: 配置必须是对象')
    }
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue
      if (!Object.hasOwn(DEFAULTS, key)) {
        throw new Error('dsh-course-notes: 未知配置项 "' + key + '"（允许：' + Object.keys(DEFAULTS).join(', ') + '）')
      }
      merged[key] = value
    }
  }
  for (const key of NUMBER_MIN_ONE) {
    const value = merged[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error('dsh-course-notes: ' + key + ' 必须是正数')
    }
  }
  for (const key of NUMBER_MIN_ZERO) {
    const value = merged[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('dsh-course-notes: ' + key + ' 必须是非负数字')
    }
  }
  for (const key of BOOLEAN_KEYS) {
    if (typeof merged[key] !== 'boolean') throw new Error('dsh-course-notes: ' + key + ' 必须是布尔值')
  }
  for (const key of STRING_OR_NULL_KEYS) {
    const value = merged[key]
    if (value !== null && (typeof value !== 'string' || value.trim() === '')) {
      throw new Error('dsh-course-notes: ' + key + ' 必须是 null 或非空字符串')
    }
  }
  if (!PLATFORMS.includes(merged.platform)) {
    throw new Error('dsh-course-notes: platform 只能是 ' + PLATFORMS.join(' 或 '))
  }
  merged.outputDir = merged.outputDir ? String(merged.outputDir) : join(homedir(), '课程知识地图')
  merged.newSessionCwd = merged.newSessionCwd ? String(merged.newSessionCwd) : dirname(merged.outputDir)
  return merged
}

const userMsg = (text) => ({ role: 'user', id: randomUUID(), content: [{ type: 'text', text }] })

function resolveModel(ctx, config) {
  if (config.provider && config.model) return { provider: config.provider, model: config.model }
  try {
    const selector = ctx.get && ctx.get('agentDefaultModel')
    const selection = selector && typeof selector.currentSelection === 'function' ? selector.currentSelection() : null
    if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return { provider: selection.provider, model: selection.model }
    }
  } catch { /* 忽略 */ }
  try {
    const providers = (ctx.llm && typeof ctx.llm.listProviders === 'function' && ctx.llm.listProviders()) || []
    for (const provider of providers) {
      const modelId = (provider.models && provider.models[0] && provider.models[0].id) || provider.defaultModel || provider.model
      if (provider.id && modelId) return { provider: provider.id, model: modelId }
    }
  } catch { /* 忽略 */ }
  return { provider: '', model: '' }
}

async function callLlm(ctx, config, options) {
  const model = resolveModel(ctx, config)
  if (!model.provider || !model.model) throw new Error('没有可用的 LLM 模型（请在设置里选默认模型，或配置 provider/model）')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('dsh-course-notes: LLM 调用超时')), 120000)
  try {
    const stream = ctx.llm.stream({
      provider: model.provider,
      model: model.model,
      system: options.system,
      messages: options.messages,
      maxTokens: options.maxTokens === undefined ? config.maxTokens : options.maxTokens,
      signal: controller.signal,
    })
    let text = ''
    for await (const chunk of stream) {
      if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    }
    return text
  } finally {
    clearTimeout(timer)
  }
}

/** 容错 JSON 解析：直解 → 取最外层花括号 → 修常见瑕疵。 */
function parseJson(text) {
  if (!text) return null
  const trimmed = String(text).trim()
  try { return JSON.parse(trimmed) } catch { /* 继续 */ }
  const objectMatch = trimmed.match(/\{[\s\S]*\}/)
  if (objectMatch) {
    try { return JSON.parse(objectMatch[0]) } catch { /* 继续 */ }
  }
  const candidate = trimmed
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3')
    .replace(/:\s*'([^']*)'/g, ':"$1"')
  try { return JSON.parse(candidate) } catch { return null }
}

// ---------------- B 站内容抓取 ----------------

let cachedBuvid3 = null
async function getBuvid3() {
  if (cachedBuvid3 !== null) return cachedBuvid3
  try {
    const response = await fetch('https://api.bilibili.com/x/frontend/finger/spi', { headers: { 'User-Agent': BILI_UA } })
    const json = await response.json()
    cachedBuvid3 = (json && json.data && json.data.b_3) || ''
  } catch {
    cachedBuvid3 = ''
  }
  return cachedBuvid3
}

async function biliFetch(url, options) {
  const settings = options || {}
  const json = settings.json !== false
  const timeoutMs = settings.timeoutMs || 10000
  const retries = settings.retries === undefined ? 2 : settings.retries
  const buvid3 = await getBuvid3()
  let lastError = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    try {
      const headers = {
        'User-Agent': BILI_UA,
        'Referer': 'https://www.bilibili.com/',
        'Accept': 'application/json, text/plain, */*',
      }
      if (buvid3) headers.Cookie = 'buvid3=' + buvid3
      const response = await fetch(url, { headers, signal: controller.signal })
      if (response.status === 412) throw new Error('HTTP 412')
      if (!response.ok) throw new Error('HTTP ' + response.status)
      const body = await response.text()
      return json ? JSON.parse(body) : body
    } catch (error) {
      lastError = error
      if (attempt < retries) await sleep(1500 * (attempt + 1))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError
}

function stripHtml(value) {
  return String(value === null || value === undefined ? '' : value).replace(/<[^>]+>/g, '').trim()
}

function decodeXml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
}

function normTitle(value) {
  return String(value === null || value === undefined ? '' : value).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function titleSimilar(a, b) {
  const left = normTitle(a)
  const right = normTitle(b)
  if (!left || !right) return 0
  if (left.includes(right) || right.includes(left)) return 1
  const bigrams = (text) => {
    const set = new Set()
    for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2))
    return set
  }
  const A = bigrams(left)
  const B = bigrams(right)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const gram of A) if (B.has(gram)) inter += 1
  return (2 * inter) / (A.size + B.size)
}

/**
 * 在 B 站搜索结果里挑「最像目标标题」的一条。
 *
 * 实测：按完整标题搜索时，目标视频经常不在第一条（平台会优先推更热的相关视频），
 * 只看 results[0] 会误判为「没找到」并降级成纯标题总结。这里扫描全部结果取最高相似度。
 * @param {string} title 目标视频标题。
 * @param {readonly object[]} results B 站搜索结果数组。
 * @returns {{bvid: string, aid: number, title: string, desc: string, tags: string[]}|null}
 */
export function pickBestMatch(title, results) {
  let best = null
  let bestScore = 0
  for (const item of results || []) {
    if (!item || !item.bvid) continue
    const clean = stripHtml(item.title)
    const score = titleSimilar(title, clean)
    if (score > bestScore) {
      bestScore = score
      best = { item, clean }
    }
  }
  if (!best || bestScore < 0.5) return null
  return {
    bvid: best.item.bvid,
    aid: best.item.aid,
    title: best.clean,
    desc: stripHtml(best.item.description || ''),
    tags: String(best.item.tag || '').split(',').map((item) => item.trim()).filter(Boolean),
  }
}

async function searchBili(title) {
  const url = 'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' + encodeURIComponent(title)
  const data = await biliFetch(url)
  if (!data || data.code !== 0) throw new Error('bili search code ' + (data && data.code))
  const results = ((data.data && data.data.result) || []).filter((item) => item && item.bvid)
  if (!results.length) return null
  return pickBestMatch(title, results)
}

async function viewBili(bvid) {
  const data = await biliFetch('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid))
  if (!data || data.code !== 0) throw new Error('bili view code ' + (data && data.code))
  const detail = data.data || {}
  return {
    aid: detail.aid,
    cid: detail.cid || (detail.pages && detail.pages[0] && detail.pages[0].cid),
    desc: detail.desc || '',
    owner: (detail.owner && detail.owner.name) || '',
    stat: detail.stat || {},
    subtitle: (detail.subtitle && detail.subtitle.list) || [],
  }
}

async function fetchDanmaku(cid) {
  if (!cid) return []
  const xml = await biliFetch('https://comment.bilibili.com/' + cid + '.xml', { json: false })
  const items = []
  const pattern = /<d[^>]*>([\s\S]*?)<\/d>/g
  let match = pattern.exec(xml)
  while (match !== null) {
    const text = decodeXml(match[1]).trim()
    if (text && !(text.startsWith('[') && text.endsWith(']'))) items.push(text)
    match = pattern.exec(xml)
  }
  const seen = new Set()
  return items.filter((item) => {
    if (seen.has(item)) return false
    seen.add(item)
    return true
  }).slice(0, 150)
}

async function fetchComments(aid) {
  if (!aid) return []
  const data = await biliFetch('https://api.bilibili.com/x/v2/reply?type=1&oid=' + aid + '&sort=2&ps=20&pn=1')
  if (!data || data.code !== 0) throw new Error('bili reply code ' + (data && data.code))
  const replies = (data.data && data.data.replies) || []
  return replies.map((item) => String((item.content && item.content.message) || '').trim()).filter(Boolean).slice(0, 20)
}

async function fetchSubtitle(view) {
  const list = (view && view.subtitle) || []
  if (!list.length) return ''
  let url = list[0] && list[0].subtitle_url
  if (!url) return ''
  if (url.startsWith('//')) url = 'https:' + url
  const data = await biliFetch(url, { json: true })
  return ((data && data.body) || []).map((item) => String(item.content || '').trim()).filter(Boolean).join(' ')
}

async function fetchBiliContent(title) {
  const found = await searchBili(title)
  if (!found) return null
  let view = null
  try { view = await viewBili(found.bvid) } catch { /* 忽略 */ }
  const cid = view && view.cid
  const aid = (view && view.aid) || found.aid
  const [danmaku, comments] = await Promise.allSettled([
    cid ? fetchDanmaku(cid) : Promise.resolve([]),
    aid ? fetchComments(aid) : Promise.resolve([]),
  ])
  let transcript = ''
  try { transcript = await fetchSubtitle(view) } catch { /* 忽略 */ }
  return {
    bvid: found.bvid,
    aid,
    cid,
    title: found.title,
    desc: String((view && view.desc) || found.desc || '').trim(),
    tags: found.tags || [],
    owner: (view && view.owner) || '',
    stat: (view && view.stat) || {},
    transcript,
    danmaku: danmaku.status === 'fulfilled' ? danmaku.value : [],
    comments: comments.status === 'fulfilled' ? comments.value : [],
  }
}

// ---------------- LLM：分类 + 笔记生成 ----------------

async function classify(ctx, config, facts) {
  const system = '你是视频内容分类助手。判断一个「浏览器当前标题」是否值得整理成知识地图，并归类到学科。'
  const lines = []
  lines.push('浏览器当前标题：' + JSON.stringify(facts.title))
  lines.push('已有学科列表：' + JSON.stringify(facts.existing))
  if (facts.content) {
    if (facts.content.desc) lines.push('视频简介（节选）：' + facts.content.desc.slice(0, 400))
    if (facts.content.tags && facts.content.tags.length) lines.push('视频标签：' + facts.content.tags.join('、'))
  }
  lines.push('')
  lines.push('只返回一个合法 JSON 对象（不要任何多余文字、不要 markdown 代码块、不要尾逗号），格式：')
  lines.push('{"isCourse":true,"subject":"学科名","title":"清洗后的视频标题","keywords":["关键词1","关键词2"]}')
  lines.push('')
  lines.push('规则：')
  lines.push('- isCourse 填 true 的「有知识含量」内容：课程、教程、教学、科普、纪录片、开箱测评、知识分享、技能讲解、历史/文化/科技解读等。')
  lines.push('- isCourse 填 false 的「无知识含量」内容：纯音乐、纯搞笑段子、无解说游戏实况、直播聊天、新闻播报、普通网页、搜索页、社交页、邮箱、工作软件等。')
  lines.push('- 若该视频属于已有学科之一，subject 必须与列表里某个已有名字完全一致；否则给一个简洁的新学科名（中文，不超过 8 字，如 机器学习/前端开发/英语/历史/数学/算法/美食测评）。')
  lines.push('- title 为去掉浏览器与平台后缀后的纯视频标题。')
  lines.push('- keywords 为 3~6 个核心知识点关键词。')
  const prompt = lines.join('\n')
  let text = await callLlm(ctx, config, { system, messages: [userMsg(prompt)], maxTokens: 700 })
  let parsed = parseJson(text)
  if (!parsed) {
    const retry = prompt + '\n\n（注意：上一次你的回复无法被解析。请严格只输出一个合法 JSON 对象本身，前后不要任何解释文字、不要 markdown 代码块、不要尾逗号。）'
    text = await callLlm(ctx, config, { system, messages: [userMsg(retry)], maxTokens: 700 })
    parsed = parseJson(text)
  }
  return parsed
}

function buildSourceBlock(content) {
  if (!content) return ''
  const parts = []
  if (content.desc) parts.push('【视频简介】\n' + content.desc.slice(0, 800))
  if (content.tags && content.tags.length) parts.push('【视频标签】\n' + content.tags.join('、'))
  if (content.transcript) parts.push('【字幕/讲解文本（节选）】\n' + content.transcript.slice(0, 1500))
  if (content.danmaku && content.danmaku.length) {
    parts.push('【弹幕（节选 ' + content.danmaku.length + ' 条）】\n' + content.danmaku.slice(0, 120).join('\n'))
  }
  if (content.comments && content.comments.length) {
    parts.push('【评论区热评（节选 ' + content.comments.length + ' 条）】\n' + content.comments.slice(0, 20).join('\n'))
  }
  if (!parts.length) return ''
  return '已抓取到以下视频真实内容/弹幕/评论，请基于它们总结（不要凭空编造）：\n\n' + parts.join('\n\n')
}

async function generateNote(ctx, config, facts) {
  const system = '你是学习笔记整理专家，为视频课程生成「知识地图」式笔记（Markdown + Mermaid mindmap）。'
  const lines = []
  lines.push('视频标题：' + facts.title)
  lines.push('学科：' + facts.subject)
  lines.push('关键词：' + facts.keywords.join('、'))
  const source = buildSourceBlock(facts.content)
  if (source) {
    lines.push('')
    lines.push(source)
  }
  lines.push('')
  lines.push('只输出笔记正文（Markdown），不要任何解释，不要输出视频标题那一行（标题由程序添加）。结构：')
  lines.push('')
  lines.push('> 一句话（30 字内）概括本视频的核心内容')
  lines.push('')
  lines.push('## 核心知识点')
  lines.push('- **主题一**')
  lines.push('  - 要点')
  lines.push('  - 要点')
  lines.push('- **主题二**')
  lines.push('  - 要点')
  lines.push('')
  lines.push('## 弹幕与评论讨论焦点')
  lines.push('- 观众关注或争论的重点（1~3 条）')
  lines.push('')
  lines.push('## 思维导图')
  lines.push(FENCE + 'mermaid')
  lines.push('mindmap')
  lines.push('  root((' + mermaidSafe(facts.title) + '))')
  lines.push('    分支一')
  lines.push('      叶子')
  lines.push(FENCE)
  lines.push('')
  lines.push('## 学习建议')
  lines.push('- 怎么练习、怎么延伸学习（1~3 条）')
  lines.push('')
  lines.push('要求：全部用中文；核心知识点 8~20 条、分 2~3 层；优先基于抓取到的简介/字幕/弹幕/评论提炼真实知识点，不要编造；'
    + (facts.content ? '' : '本次没抓到正文，请基于标题与关键词合理推断，并在开头用一行 > 说明这是推断。')
    + 'mermaid 用 mindmap 语法、2~3 层、节点文字避免括号等特殊字符。')
  return await callLlm(ctx, config, { system, messages: [userMsg(lines.join('\n'))], maxTokens: config.maxTokens })
}

function buildFetchStats(content) {
  if (!content) return '抓取：失败（仅标题与标签）'
  const parts = []
  parts.push('字幕 ' + String((content.transcript || '').length) + ' 字')
  parts.push('弹幕 ' + String((content.danmaku || []).length) + ' 条')
  parts.push('评论 ' + String((content.comments || []).length) + ' 条')
  const stat = content.stat || {}
  if (stat.view !== undefined) parts.push('播放 ' + String(stat.view))
  return '抓取：' + parts.join(' / ')
}

/** 短哈希（FNV-1a 32 位，base36 六位），用于文件名去重后缀。 */
function shortHash(value) {
  const text = String(value === null || value === undefined ? '' : value)
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36).slice(0, 6)
}

function normalizeKeywords(raw, content) {
  const keywords = (Array.isArray(raw) ? raw : []).map(String).filter(Boolean)
  for (const tag of ((content && content.tags) || [])) {
    if (tag && !keywords.includes(tag) && keywords.length < 10) keywords.push(tag)
  }
  return keywords
}

// ---------------- Python / Word 转换 ----------------

function findPython() {
  const candidates = []
  const runtimesDir = join(homedir(), '.dsh', 'dsh-runtimes')
  try {
    for (const runtime of readdirSync(runtimesDir)) {
      candidates.push(join(runtimesDir, runtime, 'dependencies', 'python', 'python.exe'))
    }
  } catch { /* 忽略 */ }
  candidates.push('python', 'python3')
  for (const candidate of candidates) {
    if (candidate === 'python' || candidate === 'python3') {
      const probe = spawnSync(candidate, ['--version'], { timeout: 8000, windowsHide: true })
      if (probe.status === 0) return candidate
      continue
    }
    if (existsSync(candidate)) return candidate
  }
  return 'python'
}

/**
 * 用 Python 把 Markdown 转成 Word。mermaid mindmap 会渲染成原生分级大纲。
 * @param {string} pythonPath python 可执行文件。
 * @param {string} mdPath 输入 Markdown。
 * @param {string} docxPath 输出 .docx。
 * @throws {Error} 转换失败时带 stderr 摘要。
 */
export function convertToDocx(pythonPath, mdPath, docxPath) {
  ensureDir(dirname(docxPath))
  const result = spawnSync(pythonPath, [MD2DOCX_PATH, mdPath, docxPath], { timeout: 60000, windowsHide: true, encoding: 'utf8' })
  if (result.status !== 0) {
    const detail = String((result.stderr || result.stdout || '')).trim()
      || String((result.error && result.error.message) || '')
      || '退出码 ' + String(result.status) + (result.signal ? '（' + result.signal + '）' : '')
    throw new Error('md2docx 转换失败（' + pythonPath + '）：' + detail.slice(0, 400))
  }
}

// 显式导出：这些声明原本在 index.js 是模块私有的，拆出来后要给 engine/独立端使用。
export {
  BILI_UA, POLL_PS1,
  atomicWrite, buildFetchStats, buildSourceBlock, biliFetch, classify, decodeXml,
  ensureDir, fetchBiliContent, fetchComments, fetchDanmaku, fetchSubtitle, findPython,
  generateNote, getBuvid3, normTitle, normalizeKeywords, nowText, parseJson, resolveModel,
  readConfigFile, searchBili, shortHash, stripHtml, textOf, titleSimilar, viewBili,
}
