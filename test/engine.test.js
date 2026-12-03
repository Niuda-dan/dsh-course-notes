import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { resolveConfig } from '../lib/core.js'
import { createEngine } from '../lib/engine.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const FIXTURE = join(HERE, '.engine-fixture')
const OUT = join(FIXTURE, 'out')

const TITLE = '第1讲 线性回归与梯度下降'
const COURSE_TITLE = '黑马程序员Python零基础全套教程'
let fetchMode = 'ok'

// 假 B 站接口
globalThis.fetch = async (url) => {
  const u = String(url)
  const json = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) })
  const text = (body) => ({ ok: true, status: 200, text: async () => body })
  if (fetchMode === 'fail') throw new Error('network down')
  if (u.includes('/x/frontend/finger/spi')) return json({ data: { b_3: 'buvid' } })
  if (u.includes('/x/web-interface/search/type')) {
    const keyword = decodeURIComponent(u.split('keyword=')[1] || '')
    return json({ code: 0, data: { result: [{ bvid: 'BV1TEST', aid: 42, title: keyword, description: '这门课讲线性回归', tag: '机器学习,数学' }] } })
  }
  if (u.includes('/x/web-interface/view')) {
    return json({ code: 0, data: { aid: 42, cid: 99, desc: '本讲从最小二乘讲到梯度下降', owner: { name: '测试UP' }, stat: { view: 1000 }, subtitle: { list: [] } } })
  }
  if (u.includes('comment.bilibili.com')) return text('<i><d p="1">讲得清楚</d><d p="2">求课件</d></i>')
  if (u.includes('/x/v2/reply')) return json({ code: 0, data: { replies: [{ content: { message: '第3分钟没听懂' } }] } })
  throw new Error('unexpected url ' + u)
}

function fakeLlm(options) {
  const mode = (options && options.mode) || 'course'
  const calls = { count: 0 }
  return {
    calls,
    ctx: {
      get: (name) => (name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'test', model: 'test-model' }) } : undefined),
      llm: {
        stream: async function* (request) {
          calls.count += 1
          if (String(request.system).includes('分类')) {
            if (mode === 'non-course') {
              yield { type: 'text-delta', text: JSON.stringify({ isCourse: false, subject: '', title: '', keywords: [] }) }
              return
            }
            const prompt = request.messages[0].content[0].text
            const match = prompt.match(/浏览器当前标题：(".*?")/)
            const title = match ? JSON.parse(match[1]) : '未知'
            yield { type: 'text-delta', text: JSON.stringify({ isCourse: true, subject: '机器学习', title, keywords: ['线性回归', '梯度下降'] }) }
            return
          }
          yield { type: 'text-delta', text: '> 一句话：讲清线性回归与梯度下降的关系\n\n## 核心知识点\n- **最小二乘**\n  - 损失函数\n\n## 弹幕与评论讨论焦点\n- 观众关心课件\n\n## 思维导图\n\u0060\u0060\u0060mermaid\nmindmap\n  root((线性回归))\n    最小二乘\n\u0060\u0060\u0060\n\n## 学习建议\n- 手推一遍梯度\n' }
        },
      },
    },
  }
}

function makeEngine(options) {
  const settings = options || {}
  const llm = fakeLlm(settings.llm)
  const config = resolveConfig({
    outputDir: OUT,
    pollIntervalMs: 15000,
    stablePolls: 2,
    maxRunsPerHour: 50,
    newSessionCwd: FIXTURE,
    ...(settings.config || {}),
  }, {})
  const deliveries = []
  const events = []
  const engine = createEngine({
    config,
    owner: settings.owner || 'test',
    deps: {
      llm: llm.ctx,
      deliver: async (note) => {
        deliveries.push(note)
        return { ok: true, sessionId: 'session-test-' + deliveries.length }
      },
      onEvent: (event) => events.push(event),
    },
  })
  return { engine, deliveries, events, llm }
}

function readState() {
  return JSON.parse(readFileSync(join(OUT, '.state', 'state.json'), 'utf8'))
}

test.beforeEach(() => {
  fetchMode = 'ok'
  rmSync(FIXTURE, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
})

test.after(() => {
  rmSync(FIXTURE, { recursive: true, force: true })
})

test('新视频：建学科、写笔记 Markdown、投递一次、记录状态', async () => {
  const { engine, deliveries, events } = makeEngine()
  try {
    const result = await engine.scan(TITLE, true)
    assert.equal(result.ok, true)
    assert.equal(result.silent, false)
    assert.equal(result.subject, '机器学习')
    assert.equal(result.isNewSubject, true)
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0].title, TITLE)
    assert.ok(deliveries[0].points.length > 0)

    const state = readState()
    assert.deepEqual(Object.keys(state.subjects), ['机器学习'])
    assert.deepEqual(state.subjects['机器学习'].videos, [TITLE])
    assert.equal(state.lastTitle, TITLE)
    assert.ok(state.seenBvid.BV1TEST)

    const notesDir = join(OUT, '.state', 'notes')
    assert.equal(readdirSync(notesDir).length, 1)
    const noteMd = readFileSync(join(notesDir, readdirSync(notesDir)[0]), 'utf8')
    assert.ok(noteMd.includes('学科：机器学习'))
    assert.ok(noteMd.includes('弹幕 2 条'))
    assert.ok(readFileSync(join(OUT, '.state', 'manuals', '机器学习.md'), 'utf8').includes(TITLE))

    const eventTypes = events.map((event) => event.type)
    assert.ok(eventTypes.includes('start'))
    assert.ok(eventTypes.includes('fetched'))
    assert.ok(eventTypes.includes('classified'))
    assert.ok(eventTypes.includes('noted'))
    assert.ok(eventTypes.includes('done'))
    assert.equal(readFileSync(join(OUT, '.state', 'runs.jsonl'), 'utf8').trim().split('\n').length, 1)
  } finally {
    engine.dispose()
  }
})

test('同一视频第二次：静默，不重复投递', async () => {
  const { engine, deliveries } = makeEngine()
  try {
    await engine.scan(TITLE, true)
    const again = await engine.scan(TITLE, false)
    assert.equal(again.ok, true)
    assert.equal(again.silent, true)
    assert.equal(again.reason, 'seen')
    assert.equal(deliveries.length, 1)
  } finally {
    engine.dispose()
  }
})

test('非课程内容：静默并记入 seen', async () => {
  const { engine, deliveries } = makeEngine({ llm: { mode: 'non-course' } })
  try {
    const result = await engine.scan(TITLE, true)
    assert.equal(result.silent, true)
    assert.equal(result.reason, 'not-course')
    assert.equal(deliveries.length, 0)
    const state = readState()
    assert.equal(Object.keys(state.seen).length, 1)
    assert.deepEqual(state.subjects, {})
  } finally {
    engine.dispose()
  }
})

test('抓取失败：降级为标题推断，笔记仍生成并标注', async () => {
  fetchMode = 'fail'
  const { engine, deliveries } = makeEngine()
  try {
    const result = await engine.scan(TITLE, true)
    assert.equal(result.ok, true)
    assert.equal(result.silent, false)
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0].hasContent, false)
    const notesDir = join(OUT, '.state', 'notes')
    const noteMd = readFileSync(join(notesDir, readdirSync(notesDir)[0]), 'utf8')
    assert.ok(noteMd.includes('抓取：失败'))
  } finally {
    engine.dispose()
  }
})

test('运行锁：别的实例持锁时让位且不抓取', async () => {
  const { engine, events, llm } = makeEngine({ owner: 'web' })
  try {
    mkdirSync(join(OUT, '.state'), { recursive: true })
    writeFileSync(join(OUT, '.state', 'runner.lock'), JSON.stringify({ owner: 'dsh', pid: 1, at: Date.now() }), 'utf8')
    const yielded = engine.snapshot().yielded
    assert.equal(yielded, true)
    const before = llm.calls.count
    const result = await engine.observeOnce()
    assert.equal(result, null)
    assert.equal(llm.calls.count, before)
    assert.ok(events.some((event) => event.type === 'yield'))
  } finally {
    engine.dispose()
  }
})

test('运行锁过期后自动接管', async () => {
  const { engine } = makeEngine({ owner: 'web' })
  try {
    mkdirSync(join(OUT, '.state'), { recursive: true })
    writeFileSync(join(OUT, '.state', 'runner.lock'), JSON.stringify({ owner: 'dsh', pid: 1, at: Date.now() - 3600000 }), 'utf8')
    assert.equal(engine.snapshot().yielded, false)
  } finally {
    engine.dispose()
  }
})

test('间隔调整：即时反映到快照，非法值报错', () => {
  const { engine } = makeEngine()
  try {
    engine.setPollInterval(5000)
    assert.equal(engine.snapshot().config.pollIntervalMs, 5000)
    assert.throws(() => engine.setPollInterval(0), /正数/)
  } finally {
    engine.dispose()
  }
})

test('启停开关：enabled 与 polling 同步', () => {
  const { engine } = makeEngine()
  try {
    assert.equal(engine.setEnabled(true).enabled, true)
    assert.equal(engine.snapshot().polling, true)
    assert.equal(engine.setEnabled(false).enabled, false)
    assert.equal(engine.snapshot().polling, false)
  } finally {
    engine.dispose()
  }
})

test('连续失败达上限后转为静默', async () => {
  const { engine } = makeEngine({ config: { maxFailures: 1, failureCooldownMs: 60000 } })
  try {
    // 让 LLM 抛错（分类阶段）
    const broken = createEngine({
      config: engine.config,
      owner: 'test2',
      deps: {
        llm: {
          get: () => ({ currentSelection: () => ({ provider: 't', model: 't' }) }),
          llm: { stream: async function* () { throw new Error('模型不可用') } },
        },
        deliver: async () => ({ ok: true }),
      },
    })
    const first = await broken.scan(TITLE + ' 变体A', true)
    assert.equal(first.ok, false)
    const state = readState()
    const keys = Object.keys(state.failures)
    assert.equal(keys.length, 1)
    assert.equal(state.failures[keys[0]].count, 1)
    assert.ok(state.seen[keys[0]], '达到上限应转入 seen 静默')
    broken.dispose()
  } finally {
    engine.dispose()
  }
})
