/**
 * index.js — DSH 插件适配层（薄壳）
 *
 * 轮询、抓取、分类、生成、落盘都在 engine.js / core.js；这里只做三件 DSH 特有的事：
 *   1) 把 ctx.llm 交给引擎当模型适配器；
 *   2) 笔记生成后投递到新会话（deliverToNewSession + memory 指令）；
 *   3) 注册 course_notes_status / course_notes_scan / course_notes_deliver 三个工具。
 *
 * 想在不启动 DSH 的情况下用同一套能力，见工作区 app/ 里的本地 Web 控制台。
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { cleanWindowTitle, isBiliVideoPage, isBrowserProc, isListingTitle } from './title.js'
import { DEFAULTS, nowText, pickBestMatch, readConfigFile, resolveConfig, resolveModel } from './core.js'
import { deliverToNewSession } from './deliver.js'
import { createEngine } from './engine.js'
import { buildDeliveryText } from './summary.js'

const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG_PATH = join(PLUGIN_DIR, 'config.json')

export const name = 'dsh-course-notes'
export const inject = ['llm', 'tools']

// 保持既有外部契约（测试与 DSH 侧都按这两处导入）
export { DEFAULTS, pickBestMatch, resolveConfig }

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig || {}, readConfigFile(CONFIG_PATH))
  const log = (message) => console.log('[dsh-course-notes] ' + message)

  const engine = createEngine({
    config,
    owner: 'dsh',
    deps: {
      llm: ctx,
      onEvent: (event) => {
        if (event.type === 'error' || event.type === 'yield') log(event.type + ' ' + (event.error || event.owner || ''))
      },
      deliver: async (note) => {
        if (!config.newSession) return { ok: false, sessionId: '', error: 'newSession 已关闭' }
        const model = resolveModel(ctx, config)
        const text = buildDeliveryText({
          title: note.title,
          subject: note.subject,
          isNewSubject: note.isNewSubject,
          docxPath: note.docx,
          mdPath: note.md,
          intro: note.intro,
          points: note.points,
          memoryPrompt: config.memoryPrompt,
        })
        return await deliverToNewSession({
          ctx,
          docxPath: note.docx || null,
          text,
          title: note.title,
          cwd: config.newSessionCwd,
          preset: config.newSessionPreset,
          autoRun: config.newSessionAutoRun,
          provider: model.provider,
          model: model.model,
          log,
        })
      },
    },
  })

  // ---- 工具：状态 ----
  ctx.effect(() => ctx.tools.register({
    name: 'course_notes_status',
    description: '查看「视频课程实时总结与知识笔记」应用状态：是否启用、输出目录、学科与视频数、最近一次检测与投递结果。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          enabled: { type: 'boolean' },
          outputDir: { type: 'string' },
          platform: { type: 'string' },
          lastTitle: { type: 'string' },
          lastRunAt: { type: 'integer' },
          subjectCount: { type: 'integer' },
          videoCount: { type: 'integer' },
          lastDeliveryText: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (args, value) => [{ type: 'text', text: value.message || '' }],
    },
    async execute() {
      const snapshot = engine.snapshot()
      const delivery = snapshot.lastDelivery || {}
      const lastDeliveryText = delivery.at
        ? (delivery.ok
            ? (delivery.sessionId ? '成功 → 会话 ' + delivery.sessionId : '已生成笔记（独立 Web 端模式，不投递会话）')
            : '失败：' + (delivery.error || '未知'))
          + '（' + nowText(new Date(delivery.at)) + '）'
        : '（还没有投递过）'
      const lines = [
        '视频课程实时总结与知识笔记 · 状态：',
        '- 启用：' + (snapshot.enabled ? '是' : '否'),
        '- 输出目录：' + snapshot.config.outputDir,
        '- 检测范围：' + (snapshot.config.platform === 'bilibili' ? 'B 站视频页（其他窗口静默）' : '所有视频平台'),
        '- 轮询：每 ' + snapshot.config.pollIntervalMs + 'ms，需连续 ' + snapshot.config.stablePolls + ' 次同标题',
        '- 学科数：' + snapshot.stats.subjects + '，视频数：' + snapshot.stats.videos,
        ...snapshot.subjects.map((row) => '  · ' + row.subject + '（' + row.videos + ' 个视频）'),
        '- 最近观察：' + (snapshot.lastTitle || '（无）'),
        '- 最近投递：' + lastDeliveryText,
        ...(snapshot.yielded ? ['- 注意：独立 Web 端正在轮询（运行锁被 ' + (snapshot.lock && snapshot.lock.owner) + ' 持有），插件本轮让位'] : []),
      ]
      return {
        ok: true,
        enabled: snapshot.enabled,
        outputDir: snapshot.config.outputDir,
        platform: snapshot.config.platform,
        lastTitle: snapshot.lastTitle,
        lastRunAt: Math.floor(snapshot.lastRunAt || 0),
        subjectCount: snapshot.stats.subjects,
        videoCount: snapshot.stats.videos,
        lastDeliveryText,
        message: lines.join('\n'),
      }
    },
  }), 'dsh-course-notes: status tool')

  // ---- 工具：立即扫描 ----
  ctx.effect(() => ctx.tools.register({
    name: 'course_notes_scan',
    description: '立即执行一次前台窗口观察与知识笔记生成（绕过轮询间隔，便于测试）；可传 title 直接指定视频标题，force 可绕过去重。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '可选：直接指定要处理的视频标题（跳过前台窗口读取）' },
        force: { type: 'boolean', description: '可选：true 绕过去重与退避，强制重新生成' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          silent: { type: 'boolean' },
          subject: { type: 'string' },
          docx: { type: 'string' },
          sessionId: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (args, value) => [{ type: 'text', text: value.message || '' }],
    },
    async execute(args) {
      if (!config.enabled) return { ok: false, message: '应用未启用（config.enabled=false）' }
      const input = args || {}
      const force = input.force === true
      let title = ''
      if (typeof input.title === 'string' && input.title.trim()) {
        title = cleanWindowTitle(input.title).title
        if (isListingTitle(title)) {
          return { ok: false, message: '这个标题看起来是列表页/非具体视频：' + title }
        }
      } else {
        const fg = await engine.pollForeground()
        if (!fg) return { ok: false, message: '无法读取前台窗口' }
        if (!isBrowserProc(fg.proc)) {
          return { ok: false, message: '前台窗口不是浏览器/视频客户端（进程 ' + (fg.proc || '未知') + '）：' + fg.title }
        }
        const info = cleanWindowTitle(fg.title)
        if (config.platform === 'bilibili' && !isBiliVideoPage(fg.title)) {
          return { ok: false, message: '前台不是 B 站视频页：' + info.title }
        }
        if (isListingTitle(info.title)) {
          return { ok: false, message: '当前是列表页，不是具体视频：' + info.title }
        }
        title = info.title
      }
      const result = await engine.scan(title, force)
      if (result.ok && result.silent) {
        return { ok: true, silent: true, message: '已静默跳过（' + result.reason + '）：' + title }
      }
      if (!result.ok) return { ok: false, message: '处理失败：' + (result.error || '未知错误') }
      return {
        ok: true,
        silent: false,
        subject: result.subject || '',
        docx: result.docx || '',
        sessionId: result.sessionId || '',
        message: '已处理「' + title + '」\n学科：' + result.subject
          + '\nWord：' + (result.docxOk ? result.docx : '（转换失败，仅保留 Markdown）')
          + '\n新会话：' + (result.deliveryOk ? result.sessionId : '（投递失败：' + (result.deliveryError || '未知') + '）'),
      }
    },
  }), 'dsh-course-notes: scan tool')

  // ---- 工具：重新投递最近一条笔记 ----
  ctx.effect(() => ctx.tools.register({
    name: 'course_notes_deliver',
    description: '把最近生成的单视频 Word 笔记重新投递到一个新会话，便于复看与演示。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '可选：要投递的笔记标题（缺省=最近一条）' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean' }, sessionId: { type: 'string' }, message: { type: 'string' } },
        required: ['ok'],
      },
      render: (args, value) => [{ type: 'text', text: value.message || '' }],
    },
    async execute(args) {
      const note = engine.state.lastNote
      if (!note || !note.docx) {
        const hint = note && note.md ? '（Word 转换失败，Markdown 仍在：' + note.md + '）' : ''
        return { ok: false, sessionId: '', message: '还没有可投递的 Word 笔记' + hint + '；先播放一个 B 站课程视频或调用 course_notes_scan' }
      }
      if (args && typeof args.title === 'string' && args.title.trim() && args.title.trim() !== note.title) {
        return { ok: false, sessionId: '', message: '当前只保留了最近一条笔记（' + note.title + '），请先重新扫描指定标题' }
      }
      const result = await engine.snapshot().config.newSession === false
        ? { ok: false, sessionId: '', error: 'newSession 已关闭' }
        : await rebuildDelivery(note)
      if (!result.ok) return { ok: false, sessionId: result.sessionId || '', message: '投递失败：' + (result.error || '未知') }
      return { ok: true, sessionId: result.sessionId, message: '已重新投递「' + note.title + '」到新会话 ' + result.sessionId }
    },
  }), 'dsh-course-notes: deliver tool')

  // 复投：直接复用同一套投递参数（与引擎 deliver 保持一致）
  async function rebuildDelivery(note) {
    const model = resolveModel(ctx, config)
    const text = buildDeliveryText({
      title: note.title,
      subject: note.subject,
      isNewSubject: note.isNewSubject,
      docxPath: note.docx,
      mdPath: note.md,
      intro: note.intro,
      points: note.points,
      memoryPrompt: config.memoryPrompt,
    })
    const result = await deliverToNewSession({
      ctx,
      docxPath: note.docx,
      text,
      title: note.title,
      cwd: config.newSessionCwd,
      preset: config.newSessionPreset,
      autoRun: config.newSessionAutoRun,
      provider: model.provider,
      model: model.model,
      log,
    })
    engine.state.lastDelivery = {
      ok: !!result.ok,
      sessionId: result.sessionId || '',
      docx: note.docx,
      at: Date.now(),
      error: result.error || '',
    }
    return result
  }

  ctx.effect(() => {
    // 启动时先对齐一次 state 与磁盘（独立端可能删/恢复过笔记），再补转 Word
    try { engine.reconcile() } catch (error) { console.log('[dsh-course-notes] reconcile 失败：' + (error && error.message ? error.message : String(error))) }
    engine.refreshArtifacts()
    if (config.enabled) engine.start()
    return () => engine.dispose()
  }, 'dsh-course-notes: engine timer')

  console.log('[dsh-course-notes] 已启动：每 ' + config.pollIntervalMs + 'ms 观察前台窗口（platform=' + config.platform + '），输出目录 ' + config.outputDir)
}
