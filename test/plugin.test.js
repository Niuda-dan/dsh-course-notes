import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { apply } from '../lib/index.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const FIXTURE = join(HERE, '.plugin-fixture')
const OUT = join(FIXTURE, 'out')
const TITLE = '第1讲 线性回归'

globalThis.fetch = async (url) => {
  const u = String(url)
  const json = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) })
  const text = (body) => ({ ok: true, status: 200, text: async () => body })
  if (u.includes('/x/frontend/finger/spi')) return json({ data: { b_3: 'buvid' } })
  if (u.includes('/x/web-interface/search/type')) {
    const keyword = decodeURIComponent(u.split('keyword=')[1] || '')
    return json({ code: 0, data: { result: [{ bvid: 'BV1PLUG', aid: 7, title: keyword, description: '讲线性回归', tag: '机器学习,数学' }] } })
  }
  if (u.includes('/x/web-interface/view')) return json({ code: 0, data: { aid: 7, cid: 8, desc: '最小二乘与梯度下降', owner: { name: 'UP' }, stat: {}, subtitle: { list: [] } } })
  if (u.includes('comment.bilibili.com')) return text('<i><d p="1">讲得好</d></i>')
  if (u.includes('/x/v2/reply')) return json({ code: 0, data: { replies: [{ content: { message: '求课件' } }] } })
  throw new Error('unexpected url ' + u)
}

function fakeStream(request) {
  return (async function* () {
    if (String(request.system).includes('分类')) {
      yield { type: 'text-delta', text: JSON.stringify({ isCourse: true, subject: '机器学习', title: TITLE, keywords: ['线性回归'] }) }
      return
    }
    yield { type: 'text-delta', text: '> 一句话：最小二乘到梯度下降\n\n## 核心知识点\n- **最小二乘**\n  - 损失函数\n' }
  })()
}

function makeCtx() {
  const registered = {}
  const disposers = []
  const delivered = []
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    attachments: { saveFile: async (input) => ({ attachmentId: 'sha256:plugin', name: input.name, bytes: input.data.length }) },
    agents: {
      create: async () => ({
        agent: {
          followup: (message) => delivered.push(message),
          session: { append: (type, message) => delivered.push(message) },
        },
        dispose: async () => {},
      }),
    },
    workspaceRegistry: { resolveByPath: async () => ({ attachSession: async () => {} }) },
    sessionTitle: { rename: async () => {} },
    agentPresets: { resolve: async () => ({ id: 'standard' }), mount: async () => {} },
  }
  const ctx = {
    get: (name) => services[name],
    llm: { stream: (request) => fakeStream(request), listProviders: () => [] },
    tools: { register: (definition) => { registered[definition.name] = definition; return () => {} } },
    effect: (fn) => { const disposer = fn(); disposers.push(typeof disposer === 'function' ? disposer : () => {}) },
  }
  return { ctx, registered, disposers, delivered }
}

test.beforeEach(() => {
  rmSync(FIXTURE, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
})

test.after(() => {
  rmSync(FIXTURE, { recursive: true, force: true })
})

test('apply 注册三个工具并把引擎跑起来', () => {
  const { ctx, registered, disposers } = makeCtx()
  apply(ctx, { outputDir: OUT, pollIntervalMs: 600000, maxRunsPerHour: 50 })
  try {
    assert.deepEqual(Object.keys(registered).sort(), ['course_notes_deliver', 'course_notes_scan', 'course_notes_status'])
    assert.equal(registered.course_notes_status.parameters.type, 'object')
  } finally {
    for (const dispose of disposers.reverse()) dispose()
  }
})

test('scan 工具：完整跑通并投递到新会话', async () => {
  const { ctx, registered, disposers, delivered } = makeCtx()
  apply(ctx, { outputDir: OUT, pollIntervalMs: 600000, maxRunsPerHour: 50, newSession: true, newSessionAutoRun: false, newSessionCwd: FIXTURE })
  try {
    const result = await registered.course_notes_scan.execute({ title: TITLE + '_哔哩哔哩_bilibili - Google Chrome', force: true })
    assert.equal(result.ok, true)
    assert.equal(result.subject, '机器学习')
    assert.ok(result.sessionId.startsWith('session-'))
    assert.equal(delivered.length, 1)
    const content = delivered[0].content
    assert.equal(content[0].type, 'text')
    // 沙箱里 python 可能被拦（spawn EPERM），此时 Word 没生成、消息里只有文本；
    // 只要 docx 真的落盘了，消息就必须带 file 块。
    if (result.docx && existsSync(result.docx)) {
      assert.equal(content[1].type, 'file')
      assert.ok(content[1].attachment.name.endsWith('.docx'))
    } else {
      assert.equal(content.length, 1)
      assert.ok(content[0].text.includes('自动知识笔记'))
    }

    const status = await registered.course_notes_status.execute()
    assert.equal(status.ok, true)
    assert.equal(status.subjectCount, 1)
    assert.equal(status.videoCount, 1)
    assert.ok(status.message.includes('机器学习'))

    const again = await registered.course_notes_scan.execute({ title: TITLE })
    assert.equal(again.ok, true)
    assert.equal(again.silent, true)

    const redeliver = await registered.course_notes_deliver.execute({})
    if (result.docx && existsSync(result.docx)) {
      assert.equal(redeliver.ok, true)
      assert.ok(redeliver.sessionId)
    } else {
      // 没有 Word 时不能假装成功，必须给可读原因
      assert.equal(redeliver.ok, false)
      assert.match(redeliver.message, /Word|Markdown/)
    }
    assert.ok(readFileSync(join(OUT, '.state', 'state.json'), 'utf8').includes('机器学习'))
  } finally {
    for (const dispose of disposers.reverse()) dispose()
  }
})
