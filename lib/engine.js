/**
 * engine.js — 与前端无关的轮询引擎（DSH 插件与本地 Web 控制台共用）
 *
 * 从原 index.js 的 apply() 原样迁出：状态读写、前台窗口观察、门禁、去重/退避/限流、
 * 单视频流水线（抓取 → 分类 → 笔记 → 三份 Word → 状态），外加两个新东西：
 *   1) 事件总线（给 UI 与工具用）；
 *   2) 运行锁（.state/runner.lock），DSH 端与独立端互斥，避免同一条视频被处理两次。
 *
 * 前端差异通过 deps 注入：
 *   deps.llm      ctx 形状的对象（需有 llm.stream 与 get），DSH 传 ctx，独立端传 HTTP 适配器
 *   deps.deliver  笔记生成后的投递回调（DSH=新会话投递；独立端=推给 UI）
 *   deps.onEvent  事件监听（可选）
 */

import { execFile } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

import {
  FENCE, POLL_PS1, atomicWrite, buildFetchStats, classify, convertToDocx, ensureDir,
  fetchBiliContent, findPython, generateNote, normalizeKeywords, nowText, shortHash, textOf,
} from './core.js'
import { buildExtractiveNote, guessSubject } from './extractive.js'
import { buildMetaLine, extractSummary, stripLeadingHeadings } from './summary.js'
import {
  cleanWindowTitle, isBiliVideoPage, isBrowserProc, isListingTitle, looksLikeBiliWindow,
  mermaidSafe, normKey, pickUniqueName, safeFileBase, sanitizeSubject,
} from './title.js'

const execFileP = promisify(execFile)

/**
 * 创建引擎。
 * @param {{config: object, deps: {llm?: object|null, deliver?: Function|null, onEvent?: Function|null}, owner?: string}} options
 * @returns {object} 引擎实例（start/stop/scan/snapshot/...）。
 */
export function createEngine(options) {
  const settings = options || {}
  const config = { ...(settings.config || {}) }
  const deps = settings.deps || {}
  const owner = String(options.owner || 'engine')
  const llmCtx = deps.llm || null
  // 有 fallback 时，模型不可用会降级为「基础整理」而不是整条失败（独立 Web 端没配 Key 时用）。
  const fallback = typeof deps.fallback === 'function' ? deps.fallback : null
  ensureDir(config.outputDir)
  const stateDir = join(config.outputDir, '.state')
  const manualsDir = join(stateDir, 'manuals')
  const notesMdDir = join(stateDir, 'notes')
  ensureDir(stateDir)
  ensureDir(manualsDir)
  ensureDir(notesMdDir)
  const statePath = join(stateDir, 'state.json')
  const ps1Path = join(stateDir, 'poll.ps1')
  const pollOutPath = join(stateDir, 'poll-out.txt')
  const logPath = join(stateDir, 'poll.log')
  const runsPath = join(stateDir, 'runs.jsonl')
  const pythonPath = findPython()
  atomicWrite(ps1Path, POLL_PS1)

  /** 日志轮转：超过阈值就滚成 .1（覆盖旧的 .1），避免长跑无限增长。 */
  function rotateIfNeeded(filePath, maxBytes) {
    const limit = Number.isFinite(maxBytes) ? maxBytes : 1048576
    try {
      if (!existsSync(filePath)) return
      if (statSync(filePath).size < limit) return
      const backup = filePath + '.1'
      if (existsSync(backup)) rmSync(backup, { force: true })
      renameSync(filePath, backup)
    } catch { /* 轮转失败不影响主流程 */ }
  }

  function logLine(message) {
    rotateIfNeeded(logPath, config.logMaxBytes)
    try { appendFileSync(logPath, '[' + new Date().toISOString() + '] ' + message + '\n', 'utf8') } catch { /* 忽略 */ }
  }

  function runLog(record) {
    rotateIfNeeded(runsPath, config.logMaxBytes)
    try { appendFileSync(runsPath, JSON.stringify(record) + '\n', 'utf8') } catch { /* 忽略 */ }
  }

  // ---- 事件总线（给 UI / 工具用；同一事件连续重复只记一次，避免刷屏） ----
  const listeners = typeof deps.onEvent === 'function' ? deps.onEvent : () => {}
  let events = []
  let lastEventKey = ''
  function emit(event) {
    const record = { ...event, at: Date.now() }
    const key = String(record.type) + '|' + String(record.title || record.raw || '') + '|' + String(record.reason || '')
    if (key === lastEventKey && record.type !== 'done' && record.type !== 'error') return
    lastEventKey = key
    events.push(record)
    if (events.length > 80) events = events.slice(-80)
    try { listeners(record) } catch { /* UI 回调异常不影响引擎 */ }
  }

  // ---- 运行锁：DSH 插件与独立 Web 端互斥，先到先跑 ----
  const lockPath = join(stateDir, 'runner.lock')
  function lockTtlMs() { return Math.max(config.pollIntervalMs * 3, 20000) }
  function readLock() {
    try {
      const parsed = JSON.parse(readFileSync(lockPath, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch { return null }
  }
  function writeLock() {
    try { atomicWrite(lockPath, JSON.stringify({ owner, pid: process.pid, at: Date.now() }) + '\n') } catch { /* 忽略 */ }
  }
  let currentObservation = null
  let pollError = ''
  const state = (() => {
    let parsed = {}
    try {
      const loaded = JSON.parse(readFileSync(statePath, 'utf8'))
      if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) parsed = loaded
    } catch { /* 忽略 */ }
    return parsed
  })()
  /** 补齐 state 的字段形状（初次加载与外部改动后重载都用它）。 */
  function ensureStateShape() {
    state.version = 2
    if (!state.subjects || typeof state.subjects !== 'object') state.subjects = {}
    if (!state.seen || typeof state.seen !== 'object') state.seen = {}
    if (!state.seenBvid || typeof state.seenBvid !== 'object') state.seenBvid = {}
    if (!state.failures || typeof state.failures !== 'object') state.failures = {}
    if (!state.delivered || typeof state.delivered !== 'object') state.delivered = {}
    if (!state.notes || typeof state.notes !== 'object' || Array.isArray(state.notes)) state.notes = {}
    if (!state.deleted || typeof state.deleted !== 'object' || Array.isArray(state.deleted)) state.deleted = {}
    if (!Array.isArray(state.runs)) state.runs = []
    if (typeof state.lastTitle !== 'string') state.lastTitle = ''
    if (typeof state.lastRunAt !== 'number') state.lastRunAt = 0
    if (!state.lastDelivery || typeof state.lastDelivery !== 'object') {
      state.lastDelivery = { ok: false, sessionId: '', docx: '', at: 0, error: '' }
    }
    if (!state.lastNote || typeof state.lastNote !== 'object') state.lastNote = null
    if (!state.lastLlmError || typeof state.lastLlmError !== 'object') state.lastLlmError = null
  }

  /**
   * 从磁盘重新读 state（删除/恢复前调用）。
   * 两边都可能改 state：DSH 插件在内存里也有一份，重读能避免用旧快照覆盖别人的改动。
   */
  function reloadState() {
    try {
      const loaded = JSON.parse(readFileSync(statePath, 'utf8'))
      if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) return false
      for (const key of Object.keys(state)) delete state[key]
      Object.assign(state, loaded)
      ensureStateShape()
      return true
    } catch {
      return false
    }
  }

  ensureStateShape()

  function saveState() {
    atomicWrite(statePath, JSON.stringify(state, null, 2) + '\n')
  }

  let lastLogKey = ''
  function logObservation(proc, title) {
    const key = proc + '|' + title
    if (key === lastLogKey) return
    lastLogKey = key
    logLine('fg proc=' + proc + ' title=' + JSON.stringify(title))
  }

  let pending = null
  let running = false
  let emptyForegroundWarned = false
  let lastForeground = null
  let activeReader = config.foregroundHelper ? 'helper' : 'powershell'

  async function pollForeground() {
    try {
      // 优先用原生读取器：不依赖 PowerShell，安全软件/执行策略拦 PowerShell 时也能工作
      const helper = config.foregroundHelper && existsSync(config.foregroundHelper) ? config.foregroundHelper : ''
      activeReader = helper ? 'helper' : 'powershell'
      if (helper) {
        await execFileP(helper, ['--out', pollOutPath], { timeout: 8000, windowsHide: true })
      } else {
        await execFileP('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', ps1Path, '-OutFile', pollOutPath,
        ], { timeout: 8000, windowsHide: true })
      }
      const text = readFileSync(pollOutPath, 'utf8').replace(/^\uFEFF/, '')
      const title = (text.match(/^TITLE=(.*)$/m) || [])[1] || ''
      const proc = (text.match(/^PROC=(.*)$/m) || [])[1] || ''
      const empty = (text.match(/^EMPTY=(\d+)$/m) || [])[1] === '1'
      if (pollError) { pollError = ''; logLine('读取前台窗口恢复正常') }
      return { title: title.trim(), proc: proc.trim(), empty }
    } catch (error) {
      const raw = textOf(error)
      const friendly = /EPERM|EACCES|spawn/i.test(raw)
        ? '读取前台窗口被系统拦下（PowerShell 启动失败）：' + raw + '｜仍可用「立即扫描」手动指定标题'
        : '读取前台窗口失败：' + raw
      const message = friendly
      if (pollError !== message) {
        pollError = message
        logLine(message)
        emit({ type: 'error', error: message })
      }
      return null
    }
  }

  const subjectDir = (subject) => join(config.outputDir, subject)
  const manualMdPath = (subject) => join(manualsDir, subject + '.md')
  const manualDocxPath = (subject) => join(subjectDir(subject), '学习手册.docx')
  const indexMdPath = () => join(manualsDir, 'index.md')

  function createSubjectManual(subject) {
    const header = '# ' + subject + ' 学习手册\n\n'
      + '<!-- OVERVIEW_START -->\n## 学科总览\n' + FENCE + 'mermaid\nmindmap\n  root((' + mermaidSafe(subject) + '))\n' + FENCE + '\n<!-- OVERVIEW_END -->\n'
    atomicWrite(manualMdPath(subject), header)
  }

  function buildOverviewBlock(subject) {
    const entry = state.subjects[subject] || { videos: [] }
    const lines = [FENCE + 'mermaid', 'mindmap', '  root((' + mermaidSafe(subject) + '))']
    for (const video of entry.videos || []) lines.push('    ' + mermaidSafe(video))
    lines.push(FENCE)
    return '<!-- OVERVIEW_START -->\n## 学科总览\n' + lines.join('\n') + '\n<!-- OVERVIEW_END -->'
  }

  function regenerateOverview(subject) {
    const path = manualMdPath(subject)
    if (!existsSync(path)) return
    const text = readFileSync(path, 'utf8')
    const start = text.indexOf('<!-- OVERVIEW_START -->')
    const end = text.indexOf('<!-- OVERVIEW_END -->')
    if (start === -1 || end === -1) return
    const tail = text.slice(end + '<!-- OVERVIEW_END -->'.length)
    atomicWrite(path, text.slice(0, start) + buildOverviewBlock(subject) + tail)
  }

  // ---- 手册小节：锚点 + 幂等写入（重新生成不会叠加，删除按锚点精准摘除） ----
  const ANCHOR_PREFIX = '<!-- note:'

  /** 小节锚点：有 BV 号用 BV 号（标题变了也能对上），否则用标题短哈希。 */
  function anchorOf(bvid, key) {
    return ANCHOR_PREFIX + (bvid ? 'bv-' + bvid : 'k-' + shortHash(key)) + ' -->'
  }

  function sectionHasAnchor(section, anchor) {
    if (!anchor) return false
    const first = String(section || '').trimStart().split('\n')[0] || ''
    return first.trim() === anchor
  }

  /** 写入/替换一条视频小节：先按锚点命中，再按标题兜底，都没有才追加。 */
  function upsertVideoSection(subject, anchor, title, section) {
    const path = manualMdPath(subject)
    if (!existsSync(path)) createSubjectManual(subject)
    const text = readFileSync(path, 'utf8')
    const { head, sections } = splitManual(text)
    const withAnchor = sectionHasAnchor(section, anchor) ? section : (anchor + '\n' + section)
    let replaced = false
    const next = sections.map((item) => {
      if (replaced) return item
      if (sectionHasAnchor(item, anchor)) {
        replaced = true
        return withAnchor
      }
      if (manualSectionTitle(item) === title) {
        replaced = true
        return withAnchor
      }
      return item
    })
    if (!replaced) next.push(withAnchor)
    atomicWrite(path, joinManual(head, next))
  }

  /** 摘掉一条视频的小节，返回被摘掉的原文（给回收站恢复用）。 */
  function removeVideoSections(subject, options) {
    const anchor = String((options && options.anchor) || '')
    const title = String((options && options.title) || '')
    const path = manualMdPath(subject)
    if (!existsSync(path)) return []
    const text = readFileSync(path, 'utf8')
    const { head, sections } = splitManual(text)
    const removed = []
    const kept = []
    for (const item of sections) {
      const hit = (anchor && sectionHasAnchor(item, anchor)) || (title && manualSectionTitle(item) === title)
      if (hit) removed.push(item)
      else kept.push(item)
    }
    if (removed.length) atomicWrite(path, joinManual(head, kept))
    return removed
  }

  /** 这条笔记的 docx 或 md 还在不在（判断 bvid 是否真的要重建）。 */
  function noteFilesExist(ref) {
    const subject = ref && ref.subject
    const title = ref && ref.title
    if (!subject || !title) return false
    const dir = join(config.outputDir, subject, '笔记')
    const base = safeFileBase(title)
    for (const file of readdirSafe(dir)) {
      if (!file.isFile()) continue
      const name = file.name.replace(/\.(docx|md)$/i, '')
      if (name === base || name.startsWith(base + ' (')) return true
    }
    return Boolean(findNoteMd(title))
  }

  /** 摘掉一条笔记的全部产物：笔记 docx/md、手册小节、subjects 里的标题。 */
  function dropNoteArtifacts(ref) {
    const subject = ref && ref.subject
    const title = ref && ref.title
    if (!subject || !title) return
    const dir = join(config.outputDir, subject, '笔记')
    const base = safeFileBase(title)
    for (const file of readdirSafe(dir)) {
      if (!file.isFile()) continue
      const name = file.name.replace(/\.(docx|md)$/i, '')
      if (name === base || name.startsWith(base + ' (')) {
        try { rmSync(join(dir, file.name), { force: true }) } catch { /* 忽略 */ }
      }
    }
    const md = findNoteMd(title)
    if (md) {
      try { rmSync(md, { force: true }) } catch { /* 忽略 */ }
    }
    try { removeVideoSections(subject, { anchor: ref.anchor, title }) } catch { /* 忽略 */ }
    const entry = state.subjects[subject]
    if (entry && Array.isArray(entry.videos)) entry.videos = entry.videos.filter((item) => item !== title)
  }

  /** 反查某条笔记的 bvid（删除时要把索引与墓碑一起处理）。 */
  function bvidOfNote(subject, title) {
    for (const [bvid, item] of Object.entries(state.notes || {})) {
      if (item && item.subject === subject && item.title === title) return bvid
    }
    return ''
  }

  function convertSubject(subject) {
    convertToDocx(pythonPath, manualMdPath(subject), manualDocxPath(subject))
  }

  function regenerateIndex() {
    const subjects = Object.keys(state.subjects)
    const lines = ['# 视频课程知识地图', '', '> 自动生成 · 最后更新 ' + nowText(), '', '## 学科总览', FENCE + 'mermaid', 'mindmap', '  root((课程知识地图))']
    for (const subject of subjects) lines.push('    ' + mermaidSafe(subject))
    lines.push(FENCE, '', '## 学科列表')
    if (!subjects.length) lines.push('（暂无，前台播放 B 站视频课程后会自动生成）')
    for (const subject of subjects) {
      const count = ((state.subjects[subject] || {}).videos || []).length
      lines.push('- ' + subject + ' — ' + count + ' 个视频 → 「' + subject + '/学习手册.docx」，单视频笔记在「' + subject + '/笔记/」')
    }
    lines.push('')
    const mdPath = indexMdPath()
    atomicWrite(mdPath, lines.join('\n'))
    convertToDocx(pythonPath, mdPath, join(config.outputDir, '课程总览.docx'))
  }

  function pruneSeen() {
    const prune = (map) => {
      const keys = Object.keys(map)
      if (keys.length <= 500) return
      keys.sort((a, b) => (map[a] || 0) - (map[b] || 0))
      for (const key of keys.slice(0, keys.length - 500)) delete map[key]
    }
    prune(state.seen)
    prune(state.seenBvid)
  }

  /** 记录最近一次模型错误：认证失败要能在界面上常驻提示，而不是静默降级。 */
  function recordLlmError(error) {
    if (!error) return
    const message = textOf(error)
    const explicit = error && error.code ? String(error.code) : ''
    const looksAuth = /401|403|authentication|invalid api key|unauthorized/i.test(message)
    const code = explicit === 'LLM_AUTH' || looksAuth ? 'LLM_AUTH' : (explicit || 'LLM_ERROR')
    state.lastLlmError = { code, message: message.slice(0, 300), at: Date.now() }
  }

  function markSeen(key, bvid) {
    const now = Date.now()
    if (key) state.seen[key] = now
    if (bvid) state.seenBvid[bvid] = now
    pruneSeen()
    saveState()
  }

  function isCoolingDown(key) {
    const failure = state.failures[key]
    if (!failure || typeof failure.lastAt !== 'number') return false
    if ((failure.count || 0) >= config.maxFailures) return false
    return Date.now() - failure.lastAt < config.failureCooldownMs
  }

  function recordFailure(key, error) {
    const previous = state.failures[key] || { count: 0, lastAt: 0, reason: '' }
    const next = {
      count: (previous.count || 0) + 1,
      lastAt: Date.now(),
      reason: textOf(error).slice(0, 300),
    }
    state.failures[key] = next
    if (next.count >= config.maxFailures) {
      state.seen[key] = Date.now()
      logLine('连续失败 ' + next.count + ' 次，转为静默 key=' + key)
    }
    saveState()
  }

  function allowRun() {
    const now = Date.now()
    state.runs = state.runs.filter((time) => typeof time === 'number' && now - time < 3600000)
    if (state.runs.length >= config.maxRunsPerHour) return false
    state.runs.push(now)
    return true
  }

  async function processTitle(title, force) {
    if (running) return { ok: false, skipped: 'busy', message: '已有任务在处理中' }
    running = true
    const startedAt = Date.now()
    const key = normKey(title)
    // 处理前先读磁盘：独立端可能刚删/恢复过，内存里的旧 state 不能盖掉它
    reloadState()
    emit({ type: 'start', title, force: !!force })
    try {
      if (!force && Object.hasOwn(state.seen, key)) return { ok: true, silent: true, reason: 'seen' }
      if (!force && isCoolingDown(key)) return { ok: true, silent: true, reason: 'backoff' }
      if (!force && !allowRun()) {
        logLine('限流：每小时最多 ' + config.maxRunsPerHour + ' 条，跳过 ' + JSON.stringify(title))
        return { ok: true, silent: true, reason: 'rate-limit' }
      }

      let content = null
      if (config.fetchContent) {
        try {
          content = await fetchBiliContent(title)
          logLine('bili content title=' + JSON.stringify(title)
            + ' bvid=' + ((content && content.bvid) || 'none')
            + ' danmaku=' + ((content && content.danmaku && content.danmaku.length) || 0)
            + ' comments=' + ((content && content.comments && content.comments.length) || 0))
        } catch (error) {
          logLine('bili fetch error title=' + JSON.stringify(title) + ' msg=' + textOf(error))
        }
      }
      emit({ type: 'fetched', title, bvid: (content && content.bvid) || '', danmaku: ((content && content.danmaku) || []).length, comments: ((content && content.comments) || []).length, tags: ((content && content.tags) || []).length, hasContent: !!content })
      const bvid = (content && content.bvid) || ''
      // bvid 级去重：以笔记索引为准，标题被模型改了措辞也不会重复生成；
      // 主动删过的记墓碑（deleted），不会因为「文件不在了」就自动复活。
      if (bvid) {
        const indexed = state.notes[bvid]
        if (indexed && noteFilesExist(indexed)) {
          if (!force) {
            markSeen(key, bvid)
            return { ok: true, silent: true, reason: 'seen-bvid' }
          }
        } else if (indexed) {
          delete state.notes[bvid]
        } else if (Object.hasOwn(state.deleted, bvid) && !force) {
          markSeen(key, bvid)
          return { ok: true, silent: true, reason: 'seen-bvid' }
        } else if (!force && Object.hasOwn(state.seenBvid, bvid)) {
          markSeen(key, bvid)
          return { ok: true, silent: true, reason: 'seen-bvid' }
        }
      }

      let cls = null
      let llmError = ''
      try {
        cls = await classify(llmCtx, config, { title, existing: Object.keys(state.subjects), content })
      } catch (error) {
        llmError = textOf(error)
        recordLlmError(error)
        emit({ type: 'llm-error', title, error: llmError })
        if (!fallback) throw error
        cls = { isCourse: true, subject: guessSubject(title, content, Object.keys(state.subjects)), title, keywords: [], degraded: true }
      }
      state.lastLlmError = null
      logLine('classify title=' + JSON.stringify(title) + ' result=' + JSON.stringify(cls))
      emit({ type: 'classified', title, isCourse: !!(cls && cls.isCourse !== false), subject: (cls && cls.subject) || '', keywords: (cls && cls.keywords) || [] })
      if (!cls || cls.isCourse === false) {
        markSeen(key, bvid)
        state.lastTitle = title
        saveState()
        runLog({ at: startedAt, title, bvid, action: 'ignored', ms: Date.now() - startedAt })
        return { ok: true, silent: true, reason: 'not-course' }
      }

      const subject = sanitizeSubject(cls.subject)
      const cleanTitle = String(cls.title || title).trim() || title
      const keywords = normalizeKeywords(cls.keywords, content)
      let body = ''
      try {
        body = stripLeadingHeadings(await generateNote(llmCtx, config, { title: cleanTitle, subject, keywords, content }), cleanTitle)
      } catch (error) {
        llmError = llmError || textOf(error)
        recordLlmError(error)
        emit({ type: 'llm-error', title: cleanTitle, error: llmError })
        if (!fallback) throw error
        body = buildExtractiveNote({ title: cleanTitle, subject, keywords, content, reason: llmError })
      }
      const meta = buildMetaLine({
        subject,
        bvid,
        owner: (content && content.owner) || '',
        stats: buildFetchStats(content),
        generatedAt: nowText(),
        partial: !content,
      })

      const noteAnchor = anchorOf(bvid, normKey(cleanTitle))
      // force 重新生成同一条视频：先摘掉旧文件与旧小节，避免出现「标题 (2).docx」
      if (bvid && state.notes[bvid]) dropNoteArtifacts(state.notes[bvid])
      if (bvid && Object.hasOwn(state.deleted, bvid)) delete state.deleted[bvid]

      const noteMarkdown = '# ' + cleanTitle + '\n\n' + meta + '\n\n' + body + '\n'
      const manualSection = '## ' + cleanTitle + '\n\n' + meta + '\n\n' + body + '\n'

      const notesDir = join(subjectDir(subject), '笔记')
      ensureDir(notesDir)
      let existingNames = []
      try { existingNames = readdirSync(notesDir) } catch { existingNames = [] }
      const docxName = pickUniqueName(existingNames, safeFileBase(cleanTitle), '.docx')
      const noteDocxPath = join(notesDir, docxName)
      const noteMdPath = join(notesMdDir, safeFileBase(cleanTitle, 50) + '-' + shortHash(key) + '.md')
      atomicWrite(noteMdPath, noteMarkdown)

      let docxOk = true
      let docxError = ''
      try {
        convertToDocx(pythonPath, noteMdPath, noteDocxPath)
      } catch (error) {
        docxOk = false
        docxError = textOf(error)
        logLine('note docx error title=' + JSON.stringify(cleanTitle) + ' msg=' + docxError)
      }
      emit({ type: 'docx', ok: docxOk, path: docxOk ? noteDocxPath : '', error: docxError })

      const isNewSubject = !state.subjects[subject]
      if (isNewSubject) {
        state.subjects[subject] = { createdAt: Date.now(), videos: [] }
        createSubjectManual(subject)
      }
      upsertVideoSection(subject, noteAnchor, cleanTitle, manualSection)
      if (!(state.subjects[subject].videos || []).includes(cleanTitle)) state.subjects[subject].videos.push(cleanTitle)
      if (bvid) {
        state.notes[bvid] = { subject, title: cleanTitle, key, anchor: noteAnchor, at: Date.now() }
        delete state.deleted[bvid]
      }
      try {
        regenerateOverview(subject)
        convertSubject(subject)
        state.subjects[subject].docx = { ok: true, error: '', at: Date.now() }
      } catch (error) {
        const message = textOf(error)
        state.subjects[subject].docx = { ok: false, error: message, at: Date.now() }
        logLine('manual docx error subject=' + subject + ' msg=' + message)
      }
      try {
        regenerateIndex()
        state.indexDocx = { ok: true, error: '', at: Date.now() }
      } catch (error) {
        const message = textOf(error)
        state.indexDocx = { ok: false, error: message, at: Date.now() }
        logLine('index docx error msg=' + message)
      }

      const summary = extractSummary(body)
      const note = {
        key,
        title: cleanTitle,
        subject,
        isNewSubject,
        bvid,
        owner: (content && content.owner) || '',
        stats: buildFetchStats(content),
        docx: docxOk ? noteDocxPath : '',
        docxError,
        md: noteMdPath,
        intro: summary.intro,
        points: summary.points,
        hasContent: !!content,
      }
      state.lastNote = note
      emit({ type: 'noted', note: { title: note.title, subject: note.subject, docx: note.docx, intro: note.intro, points: note.points } })
      let delivery = { ok: false, sessionId: '', error: '' }
      if (typeof deps.deliver === 'function') {
        try {
          const returned = await deps.deliver(note)
          if (returned && typeof returned === 'object') delivery = returned
        } catch (error) {
          delivery = { ok: false, sessionId: '', error: textOf(error) }
        }
        if (!delivery.ok) logLine('deliver error title=' + JSON.stringify(cleanTitle) + ' msg=' + (delivery.error || ''))
      }
      const now = Date.now()
      state.delivered[key] = {
        sessionId: delivery.sessionId || '',
        docx: docxOk ? noteDocxPath : '',
        at: now,
      }
      state.lastDelivery = {
        ok: !!delivery.ok,
        sessionId: delivery.sessionId || '',
        docx: docxOk ? noteDocxPath : '',
        at: now,
        error: delivery.error || (docxOk ? '' : docxError),
      }
      state.seen[key] = now
      if (bvid) state.seenBvid[bvid] = now
      state.lastTitle = title
      state.lastRunAt = now
      delete state.failures[key]
      pruneSeen()
      saveState()
      runLog({
        at: startedAt,
        title: cleanTitle,
        bvid,
        subject,
        isNewSubject,
        docx: docxOk ? noteDocxPath : '',
        docxError,
        delivery: { ok: !!delivery.ok, sessionId: delivery.sessionId || '', mode: delivery.mode || '', error: delivery.error || '' },
        ms: Date.now() - startedAt,
      })
      emit({ type: 'done', title: cleanTitle, subject, isNewSubject, docx: docxOk ? noteDocxPath : '', docxOk, sessionId: delivery.sessionId || '', deliveryOk: !!delivery.ok })
      return {
        ok: true,
        silent: false,
        subject,
        isNewSubject,
        docx: noteDocxPath,
        docxOk,
        sessionId: delivery.sessionId || '',
        deliveryOk: !!delivery.ok,
        deliveryError: delivery.error || '',
      }
    } catch (error) {
      logLine('error title=' + JSON.stringify(title) + ' msg=' + textOf(error))
      emit({ type: 'error', title, error: textOf(error) })
      recordFailure(key, error)
      runLog({ at: startedAt, title, action: 'error', error: textOf(error), ms: Date.now() - startedAt })
      return { ok: false, error: textOf(error) }
    } finally {
      running = false
    }
  }
  let yielded = false
  async function observeOnce() {
    if (!config.enabled) return null
    const lock = readLock()
    const yielding = !!(lock && lock.owner !== owner && Date.now() - (lock.at || 0) < lockTtlMs())
    if (yielding) {
      if (!yielded) {
        yielded = true
        logLine('让位：' + lock.owner + ' 正在轮询')
        emit({ type: 'yield', owner: lock.owner })
      }
      return null
    }
    if (yielded) {
      yielded = false
      emit({ type: 'yield-clear' })
    }
    writeLock()
    const fg = await pollForeground()
    if (!fg) return null
    if (!fg.title) {
      // 读不到前台窗口（GetForegroundWindow 返回 0）以前是静默返回，用户只看到「不扫描」；
      // 现在记一次日志 + 事件 + 快照，界面能显示「未读到前台窗口」并提示改用手动标题。
      lastForeground = { ok: false, proc: fg.proc || '', title: '', at: Date.now() }
      if (!emptyForegroundWarned) {
        emptyForegroundWarned = true
        logLine('未读到前台窗口（GetForegroundWindow=0 / 标题为空）；可能是窗口在别的桌面、全屏独占，或被安全软件拦下')
        emit({ type: 'error', error: '未读到前台窗口（GetForegroundWindow 返回 0），可改用「立即扫描」手动指定标题' })
      }
      return null
    }
    emptyForegroundWarned = false
    lastForeground = { ok: true, proc: fg.proc, title: fg.title, at: Date.now() }
    logObservation(fg.proc, fg.title)
    const info = cleanWindowTitle(fg.title)
    currentObservation = { proc: fg.proc, raw: fg.title, title: info.title, platform: info.platform, at: Date.now() }
    emit({ type: 'observe', proc: fg.proc, raw: fg.title, title: info.title, platform: info.platform })
    if (!looksLikeBiliWindow(fg.proc, fg.title)) return null
    const isBiliClient = /^(?:bilibili|哔哩哔哩)$/i.test(String(fg.proc || '').trim())
    if (config.platform === 'bilibili' && !isBiliClient && !isBiliVideoPage(fg.title)) {
      emit({ type: 'skip', title: info.title, reason: 'not-bilibili' })
      return null
    }
    if (config.platform !== 'bilibili' && info.platform === 'other' && !isBiliClient) {
      emit({ type: 'skip', title: info.title, reason: 'not-video' })
      return null
    }
    const title = info.title
    if (!title || title.length < config.titleMinLen) return null
    if (isListingTitle(title)) {
      emit({ type: 'skip', title, reason: 'listing' })
      return null
    }
    const key = normKey(title)
    if (Object.hasOwn(state.seen, key)) {
      pending = null
      emit({ type: 'skip', title, reason: 'seen' })
      return null
    }
    if (!pending || pending.title !== title) pending = { title, count: 1 }
    else pending.count += 1
    emit({ type: 'pending', title, count: pending.count, need: config.stablePolls })
    if (pending.count >= config.stablePolls) {
      const confirmed = pending.title
      pending = null
      return await processTitle(confirmed, false)
    }
    return null
  }
  // ---- 生命周期与快照 ----
  let timer = null
  function schedule() {
    if (timer) { clearInterval(timer); timer = null }
    if (!config.enabled) return
    timer = setInterval(() => {
      observeOnce().catch((error) => {
        logLine('observe error msg=' + textOf(error))
        emit({ type: 'error', error: textOf(error) })
      })
    }, config.pollIntervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }
  function start() {
    config.enabled = true
    writeLock()
    schedule()
    emit({ type: 'engine', running: true, pollIntervalMs: config.pollIntervalMs })
    return snapshot()
  }
  function stop() {
    if (timer) { clearInterval(timer); timer = null }
    emit({ type: 'engine', running: false, pollIntervalMs: config.pollIntervalMs })
    return snapshot()
  }
  function setEnabled(value) {
    config.enabled = !!value
    if (config.enabled) { writeLock(); schedule() } else if (timer) { clearInterval(timer); timer = null }
    emit({ type: 'engine', running: !!config.enabled, pollIntervalMs: config.pollIntervalMs })
    return snapshot()
  }
  function setPollInterval(ms) {
    const value = Number(ms)
    if (!Number.isFinite(value) || value <= 0) throw new Error('pollIntervalMs 必须是正数')
    config.pollIntervalMs = Math.max(1000, Math.floor(value))
    if (config.enabled) schedule()
    emit({ type: 'engine', running: !!config.enabled, pollIntervalMs: config.pollIntervalMs })
    return snapshot()
  }
  function setPlatform(platform) {
    config.platform = platform === 'any' ? 'any' : 'bilibili'
    return snapshot()
  }
  async function scan(title, force) {
    let waited = 0
    while (running && waited < 90000) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      waited += 1000
    }
    return await processTitle(title, force)
  }
  function snapshot() {
    const lock = readLock()
    const subjectRows = Object.entries(state.subjects || {}).map(([subject, entry]) => ({ subject, videos: (((entry || {}).videos) || []).length }))
    const videoCount = subjectRows.reduce((total, row) => total + row.videos, 0)
    return {
      owner,
      enabled: !!config.enabled,
      polling: !!timer,
      busy: running,
      yielded: !!(lock && lock.owner !== owner && Date.now() - (lock.at || 0) < lockTtlMs()),
      lock: lock ? { owner: lock.owner, at: lock.at } : null,
      config: {
        outputDir: config.outputDir,
        pollIntervalMs: config.pollIntervalMs,
        platform: config.platform,
        stablePolls: config.stablePolls,
        maxRunsPerHour: config.maxRunsPerHour,
        fetchContent: config.fetchContent,
        titleMinLen: config.titleMinLen,
        newSession: !!config.newSession,
        provider: config.provider || null,
        model: config.model || null,
      },
      stats: { subjects: subjectRows.length, videos: videoCount, seen: Object.keys(state.seen || {}).length },
      subjects: subjectRows.map((row) => {
        const entry = state.subjects[row.subject] || {}
        const docx = entry.docx || null
        return {
          ...row,
          manualDocx: manualDocxPath(row.subject),
          manualMd: manualMdPath(row.subject),
          empty: !(row.videos || 0),
          docxOk: docx ? docx.ok !== false : null,
          docxError: docx && docx.ok === false ? String(docx.error || '').slice(0, 300) : '',
          docxAt: docx ? Number(docx.at) || 0 : 0,
        }
      }),
      indexDocx: state.indexDocx
        ? { ok: state.indexDocx.ok !== false, error: String(state.indexDocx.error || '').slice(0, 300), at: Number(state.indexDocx.at) || 0 }
        : null,
      trashCount: countTrash(),
      lastLlmError: state.lastLlmError || null,
      foreground: lastForeground,
      foregroundReader: activeReader,
      current: currentObservation,
      lastTitle: state.lastTitle || '',
      lastRunAt: state.lastRunAt || 0,
      lastNote: state.lastNote || null,
      lastDelivery: state.lastDelivery || null,
      events: events.slice(-40),
    }
  }
  /** 启动时把已有学科的 Markdown 源重新转一遍 Word（失败只记日志）。 */
  function refreshArtifacts() {
    try {
      for (const subject of Object.keys(state.subjects || {})) {
        if (!existsSync(manualMdPath(subject))) continue
        try { convertSubject(subject) } catch (error) { logLine('startup docx error subject=' + subject + ' msg=' + textOf(error)) }
      }
      if (Object.keys(state.subjects || {}).length) {
        try { regenerateIndex() } catch (error) { logLine('startup index error msg=' + textOf(error)) }
      }
    } catch (error) {
      logLine('startup error msg=' + textOf(error))
    }
  }

  // ---------------- 回收站：删除 / 恢复 / 彻底删除 ----------------
  //
  // 删除一律「移入 .state/trash/<id>/」而不是真删：meta.json 记录原路径、
  // 被摘掉的手册小节、以及必要的 state 片段，恢复时原样搬回。
  // 彻底删除（purge）才真正 rm -rf，且只作用于 .state/trash 内部。

  const trashRoot = join(stateDir, 'trash')
  const MANUAL_SEP = '\n\n---\n\n'

  function ensureTrash() {
    ensureDir(trashRoot)
  }

  function readdirSafe(dir) {
    try { return readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  }

  function pad2(value) { return value < 10 ? '0' + value : String(value) }

  function newTrashId() {
    const now = new Date()
    const stamp = now.getFullYear() + pad2(now.getMonth() + 1) + pad2(now.getDate())
      + '-' + pad2(now.getHours()) + pad2(now.getMinutes()) + pad2(now.getSeconds())
    return stamp + '-' + Math.random().toString(36).slice(2, 6)
  }

  function countTrash() {
    return readdirSafe(trashRoot).filter((entry) => entry.isDirectory()).length
  }

  /** 把一个文件搬到目的地：同盘 rename，失败退化为 copy + 删源。 */
  function movePath(fromAbs, toAbs) {
    ensureDir(dirname(toAbs))
    try {
      renameSync(fromAbs, toAbs)
      return true
    } catch {
      try {
        copyFileSync(fromAbs, toAbs)
        rmSync(fromAbs, { force: true })
        return true
      } catch {
        return false
      }
    }
  }

  /** 恢复时目标已存在：加「（恢复）」后缀，绝不覆盖现有文件。 */
  function uniquePath(target) {
    if (!existsSync(target)) return target
    const slash = Math.max(target.lastIndexOf('\\'), target.lastIndexOf('/'))
    const dirPart = slash >= 0 ? target.slice(0, slash + 1) : ''
    const name = slash >= 0 ? target.slice(slash + 1) : target
    const dot = name.lastIndexOf('.')
    const base = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    let candidate = dirPart + base + '（恢复）' + ext
    let index = 2
    while (existsSync(candidate) && index < 100) {
      candidate = dirPart + base + '（恢复' + index + '）' + ext
      index += 1
    }
    return candidate
  }

  function writeTrashMeta(dir, meta) {
    atomicWrite(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n')
  }

  function readTrashMeta(dir) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }

  /** 找某条视频对应的笔记 Markdown 源（文件名以「标题-短哈希.md」命名）。 */
  function findNoteMd(title) {
    const prefix = safeFileBase(title, 50) + '-'
    for (const entry of readdirSafe(notesMdDir)) {
      if (entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith('.md')) {
        return join(notesMdDir, entry.name)
      }
    }
    return ''
  }

  /** 把绝对路径下的文件搬进回收站，并登记到 meta.files。 */
  function moveIntoTrash(dir, meta, absPaths, warnings) {
    for (const absPath of absPaths) {
      if (!absPath || !existsSync(absPath)) continue
      const relToOutput = relative(config.outputDir, absPath)
      if (relToOutput.startsWith('..')) {
        warnings.push('跳过产出目录之外的文件：' + absPath)
        continue
      }
      const targetName = 'files/' + meta.files.length + '-' + basename(absPath)
      if (!movePath(absPath, join(dir, targetName))) {
        warnings.push('移动失败：' + relToOutput)
        continue
      }
      meta.files.push({ from: relToOutput.split('\\').join('/'), to: targetName })
    }
  }

  /** 一个学科的全部产出文件（笔记 docx、手册 docx、手册 md、各笔记 md）。 */
  function collectSubjectFiles(subject, videos) {
    const out = []
    const notesDir = join(config.outputDir, subject, '笔记')
    for (const entry of readdirSafe(notesDir)) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.docx')) out.push(join(notesDir, entry.name))
    }
    const manualDocx = manualDocxPath(subject)
    if (existsSync(manualDocx)) out.push(manualDocx)
    const manualMd = manualMdPath(subject)
    if (existsSync(manualMd)) out.push(manualMd)
    for (const title of videos || []) {
      const md = findNoteMd(title)
      if (md) out.push(md)
    }
    return out
  }

  /** 拆手册 Markdown：头（标题 + 概览块）+ 若干小节。 */
  function splitManual(text) {
    const parts = String(text || '').split(MANUAL_SEP)
    if (!parts.length) return { head: '', sections: [] }
    return { head: parts[0], sections: parts.slice(1) }
  }

  function manualSectionTitle(section) {
    const line = String(section || '').split('\n').find((item) => item.startsWith('## '))
    return line ? line.slice(3).trim() : ''
  }

  function joinManual(head, sections) {
    if (!sections.length) return String(head || '').replace(/\s+$/, '') + '\n'
    return head + sections.map((section) => MANUAL_SEP + section).join('')
  }

  /**
   * 删除一条视频笔记（进回收站）。
   * @param {{subject: string, title: string, docxPath?: string, mdPath?: string}} input
   * @returns {{ok: boolean, trashId?: string, cascaded?: boolean, warnings?: string[], error?: string}}
   */
  function removeNote(input) {
    if (running) return { ok: false, error: '正在处理视频，请稍后再删' }
    reloadState()
    const subject = sanitizeSubject(String((input && input.subject) || ''))
    const title = String((input && input.title) || '').trim()
    const entry = state.subjects[subject]
    if (!entry || !title) return { ok: false, error: '找不到该学科或标题' }
    const videos = Array.isArray(entry.videos) ? entry.videos.slice() : []
    if (!videos.includes(title)) return { ok: false, error: '该学科里没有这条笔记：' + title }

    // 删完就没有视频了：整门学科一起进回收站，恢复时一并回来
    if (videos.length === 1) {
      const result = removeSubject(subject)
      if (result.ok) return { ...result, cascaded: true }
      return result
    }

    const warnings = []
    const id = newTrashId()
    const dir = join(trashRoot, id)
    ensureTrash()
    ensureDir(join(dir, 'files'))

    const key = normKey(title)
    const noteBvid = bvidOfNote(subject, title)
    const noteEntry = noteBvid ? { ...state.notes[noteBvid] } : null
    const meta = {
      id,
      kind: 'note',
      subject,
      title,
      createdAt: Date.now(),
      files: [],
      manualSections: [],
      bvids: noteBvid ? [noteBvid] : [],
      noteEntries: noteEntry ? { [noteBvid]: noteEntry } : {},
      state: {
        videosBefore: videos,
        subjectEntry: { createdAt: entry.createdAt || 0, videos },
        deliveredEntry: state.delivered[key] ? { ...state.delivered[key] } : null,
        cascadedSubject: false,
      },
    }

    // 手册里摘掉这条视频的小节：优先按锚点，旧手册按标题兜底
    const manualMd = manualMdPath(subject)
    if (existsSync(manualMd)) {
      const removed = removeVideoSections(subject, { anchor: noteEntry && noteEntry.anchor, title })
      if (removed.length) meta.manualSections = removed
      else warnings.push('手册里没有找到这条视频的小节（可能手册被手动改过）')
    } else {
      warnings.push('手册 Markdown 不存在，跳过小节删除')
    }

    // 笔记文件进回收站
    moveIntoTrash(dir, meta, [
      input && input.docxPath ? String(input.docxPath) : '',
      input && input.mdPath ? String(input.mdPath) : findNoteMd(title),
    ], warnings)

    // state：从学科视频列表移除、清掉投递记录与 bvid 索引（写入墓碑，避免自动重生）
    entry.videos = videos.filter((item) => item !== title)
    delete state.delivered[key]
    if (noteBvid) {
      delete state.notes[noteBvid]
      state.deleted[noteBvid] = Date.now()
    }
    saveState()

    logLine('删除笔记 subject=' + subject + ' title=' + JSON.stringify(title) + ' trash=' + id)
    emit({ type: 'note-removed', subject, title, trashId: id })
    writeTrashMeta(dir, meta)

    try {
      regenerateOverview(subject)
      convertSubject(subject)
      regenerateIndex()
    } catch (error) {
      warnings.push('Word 重新生成失败：' + textOf(error))
    }

    return { ok: true, trashId: id, warnings }
  }

  /**
   * 删除整个学科（进回收站）。
   * @param {string} subject 学科名。
   * @returns {{ok: boolean, trashId?: string, removedNotes?: number, warnings?: string[], error?: string}}
   */
  function removeSubject(subject) {
    if (running) return { ok: false, error: '正在处理视频，请稍后再删' }
    reloadState()
    const name = sanitizeSubject(String(subject || ''))
    const entry = state.subjects[name]
    if (!entry) return { ok: false, error: '没有这个学科：' + name }

    const warnings = []
    const id = newTrashId()
    const dir = join(trashRoot, id)
    ensureTrash()
    ensureDir(join(dir, 'files'))

    const videos = Array.isArray(entry.videos) ? entry.videos.slice() : []
    const noteEntries = {}
    for (const title of videos) {
      const bvid = bvidOfNote(name, title)
      if (!bvid) continue
      noteEntries[bvid] = { ...state.notes[bvid] }
      delete state.notes[bvid]
      state.deleted[bvid] = Date.now()
    }
    const meta = {
      id,
      kind: 'subject',
      subject: name,
      title: '',
      createdAt: Date.now(),
      files: [],
      manualSections: [],
      bvids: Object.keys(noteEntries),
      noteEntries,
      state: {
        videosBefore: videos,
        subjectEntry: { createdAt: entry.createdAt || 0, videos },
        deliveredEntry: null,
        cascadedSubject: false,
      },
    }

    moveIntoTrash(dir, meta, collectSubjectFiles(name, videos), warnings)
    for (const title of videos) delete state.delivered[normKey(title)]
    delete state.subjects[name]
    saveState()

    try { rmSync(join(config.outputDir, name), { recursive: true, force: true }) } catch { /* 忽略 */ }
    try { regenerateIndex() } catch (error) { warnings.push('课程总览重新生成失败：' + textOf(error)) }

    logLine('删除学科 subject=' + name + ' notes=' + videos.length + ' trash=' + id)
    emit({ type: 'subject-removed', subject: name, notes: videos.length, trashId: id })
    writeTrashMeta(dir, meta)
    return { ok: true, trashId: id, removedNotes: videos.length, warnings }
  }

  /** 列出回收站条目（按删除时间倒序）。 */
  function listTrash() {
    ensureTrash()
    const items = []
    for (const entry of readdirSafe(trashRoot)) {
      if (!entry.isDirectory()) continue
      const dir = join(trashRoot, entry.name)
      const meta = readTrashMeta(dir)
      if (!meta) continue
      let bytes = 0
      for (const file of meta.files || []) {
        try { bytes += statSync(join(dir, file.to)).size } catch { /* 文件可能已丢失 */ }
      }
      items.push({
        id: meta.id || entry.name,
        kind: meta.kind === 'subject' ? 'subject' : 'note',
        subject: meta.subject || '',
        title: meta.title || '',
        createdAt: Number(meta.createdAt) || 0,
        fileCount: (meta.files || []).length,
        bytes,
      })
    }
    items.sort((a, b) => b.createdAt - a.createdAt)
    return items
  }

  /** 从回收站恢复一条（笔记或学科）。 */
  function restoreTrash(id) {
    if (running) return { ok: false, error: '正在处理视频，请稍后再恢复' }
    reloadState()
    const dir = join(trashRoot, String(id || ''))
    const meta = readTrashMeta(dir)
    if (!meta) return { ok: false, error: '回收站里没有这一条：' + id }
    if (running) return { ok: false, error: '正在处理视频，请稍后再恢复' }

    const warnings = []
    for (const file of meta.files || []) {
      const from = join(dir, file.to)
      if (!existsSync(from)) {
        warnings.push('文件丢失：' + (file.to || ''))
        continue
      }
      const target = resolveRestorePath(file.from)
      if (!target) {
        warnings.push('跳过非法路径：' + (file.from || ''))
        continue
      }
      if (!movePath(from, uniquePath(target))) warnings.push('恢复失败：' + (file.from || ''))
    }

    // 恢复 bvid 索引与墓碑（删除时一起存进 meta）
    for (const bvid of meta.bvids || []) {
      delete state.deleted[bvid]
      const entry = meta.noteEntries && meta.noteEntries[bvid]
      if (entry) state.notes[bvid] = entry
    }

    if (meta.kind === 'subject') {
      if (meta.state && meta.state.subjectEntry) state.subjects[meta.subject] = meta.state.subjectEntry
      if (!existsSync(manualMdPath(meta.subject))) createSubjectManual(meta.subject)
    } else {
      const subject = sanitizeSubject(String(meta.subject || ''))
      if (!state.subjects[subject]) {
        state.subjects[subject] = { createdAt: Date.now(), videos: [] }
        createSubjectManual(subject)
      }
      const videos = state.subjects[subject].videos || []
      if (meta.title && !videos.includes(meta.title)) videos.push(meta.title)
      state.subjects[subject].videos = videos
      if (meta.state && meta.state.deliveredEntry && meta.title) {
        state.delivered[normKey(meta.title)] = meta.state.deliveredEntry
      }
      const sections = meta.manualSections || []
      if (sections.length) {
        if (!existsSync(manualMdPath(subject))) createSubjectManual(subject)
        for (const section of sections) {
          const first = String(section).trimStart().split('\n')[0].trim()
          const anchor = first.startsWith(ANCHOR_PREFIX) ? first : ''
          upsertVideoSection(subject, anchor, manualSectionTitle(section), section)
        }
      }
    }
    saveState()

    try {
      if (meta.kind === 'subject') {
        regenerateIndex()
      } else {
        regenerateOverview(meta.subject)
        convertSubject(meta.subject)
        regenerateIndex()
      }
    } catch (error) {
      warnings.push('Word 重新生成失败：' + textOf(error))
    }

    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ }
    logLine('恢复回收站 id=' + id + ' kind=' + meta.kind + ' subject=' + meta.subject)
    emit({ type: 'trash-restored', kind: meta.kind, subject: meta.subject || '', title: meta.title || '', trashId: id })
    return { ok: true, kind: meta.kind, subject: meta.subject || '', title: meta.title || '', warnings }
  }

  /** 恢复目标路径：必须是产出目录内部（防 meta.json 被篡改后写到别处）。 */
  function resolveRestorePath(relPath) {
    const text = String(relPath || '').trim()
    if (!text) return ''
    // ⚠️ 必须用 resolve() 归一化：config.outputDir 可能是前斜杠写法（E:/a/b），
    // 直接和 join() 出来的反斜杠路径比前缀会永远不匹配，导致「恢复」把文件当成越界跳过。
    const root = resolve(config.outputDir)
    const full = resolve(root, text.split('/').join(sep))
    const rootAbs = root.toLowerCase()
    const fullAbs = full.toLowerCase()
    if (fullAbs !== rootAbs && !fullAbs.startsWith(rootAbs + sep)) return ''
    return full
  }

  /** 彻底删除：给 id 删一条，不给 id 清空全部。 */
  function purgeTrash(id) {
    ensureTrash()
    if (id) {
      const dir = join(trashRoot, String(id))
      if (!existsSync(dir)) return { ok: false, error: '回收站里没有这一条：' + id }
      rmSync(dir, { recursive: true, force: true })
      emit({ type: 'trash-purged', trashId: String(id) })
      logLine('彻底删除回收站条目 id=' + id)
      return { ok: true }
    }
    for (const entry of readdirSafe(trashRoot)) {
      try { rmSync(join(trashRoot, entry.name), { recursive: true, force: true }) } catch { /* 忽略 */ }
    }
    emit({ type: 'trash-purged', trashId: 'all' })
    logLine('清空回收站')
    return { ok: true }
  }

  /**
   * 一致性自检：videos ↔ 实际文件双向对齐、补手册头、回填 bvid 索引。
   * 只在启动和用户点「检查修复」时调用，不在轮询里跑。
   */
  function reconcile() {
    reloadState()
    const changes = { removedVideos: [], addedVideos: [], rebuiltManuals: [], indexedBvids: 0 }

    for (const [subject, entry] of Object.entries(state.subjects || {})) {
      const videos = Array.isArray(entry.videos) ? entry.videos.slice() : []
      const kept = []
      for (const title of videos) {
        if (noteFilesExist({ subject, title })) kept.push(title)
        else changes.removedVideos.push(subject + ' / ' + title)
      }
      entry.videos = kept
    }

    for (const dir of readdirSafe(config.outputDir)) {
      if (!dir.isDirectory() || dir.name.startsWith('.')) continue
      const notesDir = join(config.outputDir, dir.name, '笔记')
      for (const file of readdirSafe(notesDir)) {
        if (!file.isFile() || !file.name.toLowerCase().endsWith('.docx')) continue
        const title = file.name.replace(/\.docx$/i, '')
        if (!state.subjects[dir.name]) {
          state.subjects[dir.name] = { createdAt: Date.now(), videos: [] }
          changes.addedVideos.push(dir.name + ' / ' + title)
        }
        const entry = state.subjects[dir.name]
        if (!Array.isArray(entry.videos)) entry.videos = []
        if (!entry.videos.includes(title)) {
          entry.videos.push(title)
          changes.addedVideos.push(dir.name + ' / ' + title)
        }
      }
    }

    for (const [subject, entry] of Object.entries(state.subjects || {})) {
      entry.empty = !(Array.isArray(entry.videos) ? entry.videos.length : 0)
      if (!existsSync(manualMdPath(subject))) {
        createSubjectManual(subject)
        changes.rebuiltManuals.push(subject)
      }
    }

    // 从笔记 Markdown 的元信息行回填 bvid 索引（老版本没有索引）
    for (const file of readdirSafe(notesMdDir)) {
      if (!file.isFile() || !file.name.endsWith('.md')) continue
      try {
        const text = readFileSync(join(notesMdDir, file.name), 'utf8')
        const metaLine = text.split('\n').find((line) => line.trim().startsWith('>')) || ''
        const bvidMatch = metaLine.match(/BV[0-9A-Za-z]{10}/)
        if (!bvidMatch) continue
        const bvid = bvidMatch[0]
        if (state.notes[bvid]) continue
        const titleLine = text.split('\n').find((line) => line.trim().startsWith('# '))
        const subjectMatch = metaLine.match(/学科：([^·]+)/)
        const title = titleLine ? titleLine.replace(/^#\s*/, '').trim() : ''
        const subject = subjectMatch ? subjectMatch[1].trim() : ''
        if (!title || !subject) continue
        state.notes[bvid] = { subject, title, key: normKey(title), anchor: anchorOf(bvid, normKey(title)), at: Date.now() }
        changes.indexedBvids += 1
      } catch { /* 单条解析失败不影响整体 */ }
    }

    saveState()
    const touched = changes.removedVideos.length + changes.addedVideos.length + changes.rebuiltManuals.length + changes.indexedBvids
    if (touched) logLine('reconcile removed=' + changes.removedVideos.length + ' added=' + changes.addedVideos.length + ' manuals=' + changes.rebuiltManuals.length + ' bvids=' + changes.indexedBvids)
    return changes
  }

  /** 重建所有 Word（手册 + 课程总览），返回逐项结果。 */
  function rebuildDocuments() {
    reloadState()
    const result = { ok: true, rebuilt: [], failed: [] }
    for (const subject of Object.keys(state.subjects || {})) {
      try {
        if (!existsSync(manualMdPath(subject))) createSubjectManual(subject)
        regenerateOverview(subject)
        convertSubject(subject)
        state.subjects[subject].docx = { ok: true, error: '', at: Date.now() }
        result.rebuilt.push(subject)
      } catch (error) {
        const message = textOf(error)
        state.subjects[subject].docx = { ok: false, error: message, at: Date.now() }
        result.failed.push({ what: subject, error: message })
      }
    }
    try {
      regenerateIndex()
      state.indexDocx = { ok: true, error: '', at: Date.now() }
      result.rebuilt.push('课程总览')
    } catch (error) {
      const message = textOf(error)
      state.indexDocx = { ok: false, error: message, at: Date.now() }
      result.failed.push({ what: '课程总览', error: message })
    }
    saveState()
    result.ok = result.failed.length === 0
    emit({ type: 'docs-rebuilt', rebuilt: result.rebuilt.length, failed: result.failed.length })
    return result
  }

  /** 回收站：一条命令全部恢复（按删除时间正序）。 */
  function restoreAllTrash() {
    const items = listTrash()
    const result = { ok: true, restored: 0, failed: [] }
    for (const item of items.slice().reverse()) {
      const one = restoreTrash(item.id)
      if (one && one.ok) result.restored += 1
      else result.failed.push({ id: item.id, error: (one && one.error) || '未知错误' })
    }
    result.ok = result.failed.length === 0
    return result
  }

  /** 回收站保留期：超过 days 天的条目彻底删除；days<=0 表示不清理。 */
  function pruneTrash(days) {
    const keepDays = Number(days)
    if (!Number.isFinite(keepDays) || keepDays <= 0) return { ok: true, removed: 0 }
    const cutoff = Date.now() - keepDays * 86400000
    let removed = 0
    for (const item of listTrash()) {
      if (!item.createdAt || item.createdAt >= cutoff) continue
      try {
        rmSync(join(trashRoot, item.id), { recursive: true, force: true })
        removed += 1
      } catch { /* 忽略 */ }
    }
    if (removed) logLine('回收站自动清理 ' + removed + ' 条（保留 ' + keepDays + ' 天）')
    return { ok: true, removed }
  }

  function clampInt(value, min, max, name) {
    const number = Number(value)
    if (!Number.isFinite(number) || !Number.isInteger(number) || number < min || number > max) {
      throw new Error(name + ' 必须是 ' + min + '~' + max + ' 的整数')
    }
    return number
  }

  function setStablePolls(value) {
    config.stablePolls = clampInt(value, 1, 10, 'stablePolls')
    return snapshot()
  }

  function setMaxRunsPerHour(value) {
    config.maxRunsPerHour = clampInt(value, 1, 100, 'maxRunsPerHour')
    return snapshot()
  }

  function setFetchContent(value) {
    config.fetchContent = !!value
    return snapshot()
  }

  function dispose() {
    if (timer) { clearInterval(timer); timer = null }
  }

  // 回收站保留期：启动时顺手清理过期条目（0 表示不清理）。
  // 必须放在这里：trashRoot 是 const，声明晚于初始化段，提前调用会踩 TDZ。
  try { pruneTrash(config.trashRetentionDays) } catch { /* 忽略 */ }

  return {
    owner,
    config,
    state,
    start,
    stop,
    setEnabled,
    setPollInterval,
    setPlatform,
    scan,
    snapshot,
    reloadState,
    reconcile,
    rebuildDocuments,
    pruneTrash,
    restoreAllTrash,
    removeNote,
    removeSubject,
    listTrash,
    restoreTrash,
    purgeTrash,
    setStablePolls,
    setMaxRunsPerHour,
    setFetchContent,
    refreshArtifacts,
    observeOnce,
    processTitle,
    pollForeground,
    dispose,
  }
}
