import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { resolveConfig } from '../lib/core.js'
import { createEngine } from '../lib/engine.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const FIXTURE = join(HERE, '.upsert-fixture')
const OUT = join(FIXTURE, 'out')
const MANUAL = join(OUT, '.state', 'manuals', '机器学习.md')

// 每个窗口标题脚本化成 { bvid, cleanTitle }：可以模拟「同一 bvid、标题措辞变了」
const SCRIPT = {
  '第1讲 线性回归': { bvid: 'BV1AAAAAAAAA', cleanTitle: '第1讲 线性回归' },
  '第1讲：线性回归（重制）': { bvid: 'BV1AAAAAAAAA', cleanTitle: '第一讲 线性回归' },
  '第2讲 梯度下降': { bvid: 'BV1BBBBBBBBB', cleanTitle: '第2讲 梯度下降' },
}

globalThis.fetch = async (url) => {
  const u = String(url)
  const json = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) })
  const text = (body) => ({ ok: true, status: 200, text: async () => body })
  if (u.includes('/x/frontend/finger/spi')) return json({ data: { b_3: 'buvid' } })
  if (u.includes('/x/web-interface/search/type')) {
    const keyword = decodeURIComponent(u.split('keyword=')[1] || '')
    const hit = SCRIPT[keyword] || { bvid: 'BV1ZZZZZZZZZ', cleanTitle: keyword }
    return json({ code: 0, data: { result: [{ bvid: hit.bvid, aid: 9, title: keyword, description: '讲线性回归', tag: '机器学习,数学' }] } })
  }
  if (u.includes('/x/web-interface/view')) return json({ code: 0, data: { aid: 9, cid: 10, desc: '最小二乘与梯度下降', owner: { name: 'UP' }, stat: {}, subtitle: { list: [] } } })
  if (u.includes('comment.bilibili.com')) return text('<i><d p="1">讲得好</d></i>')
  if (u.includes('/x/v2/reply')) return json({ code: 0, data: { replies: [{ content: { message: '求课件' } }] } })
  throw new Error('unexpected url ' + u)
}

function fakeLlm() {
  return {
    get: () => ({ currentSelection: () => ({ provider: 'test', model: 'test' }) }),
    llm: {
      stream: async function* (request) {
        if (String(request.system).includes('分类')) {
          const prompt = request.messages[0].content[0].text
          const match = prompt.match(/浏览器当前标题：(".*?")/)
          const rawTitle = match ? JSON.parse(match[1]) : ''
          const hit = SCRIPT[rawTitle] || { cleanTitle: rawTitle }
          yield { type: 'text-delta', text: JSON.stringify({ isCourse: true, subject: '机器学习', title: hit.cleanTitle, keywords: ['线性回归'] }) }
          return
        }
        yield { type: 'text-delta', text: '> 一句话\n\n## 核心知识点\n- **最小二乘**\n  - 损失函数\n' }
      },
    },
  }
}

function makeEngine(overrides = {}) {
  const config = resolveConfig({ outputDir: OUT, pollIntervalMs: 600000, stablePolls: 2, maxRunsPerHour: 99, ...overrides }, {})
  return createEngine({ config, owner: 'test', deps: { llm: fakeLlm(), deliver: async () => ({ ok: true, sessionId: 's' }) } })
}

function state() { return JSON.parse(readFileSync(join(OUT, '.state', 'state.json'), 'utf8')) }
function noteMdCount() { return readdirSync(join(OUT, '.state', 'notes')).length }
function manualText() { return readFileSync(MANUAL, 'utf8') }
function sectionCount(text) { return (text.match(/<!-- note:/g) || []).length }
function videoHeadings(text, title) { return (text.match(new RegExp('^## ' + title, 'gm')) || []).length }

test.beforeEach(() => {
  rmSync(FIXTURE, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
})
test.after(() => rmSync(FIXTURE, { recursive: true, force: true }))

test('force 重新生成两次：手册只有 1 段、带锚点、笔记不叠加', async () => {
  const engine = makeEngine()
  try {
    await engine.scan('第1讲 线性回归', true)
    const first = manualText()
    assert.equal(sectionCount(first), 1, '首次生成 = 1 条视频小节')

    await engine.scan('第1讲 线性回归', true)
    await engine.scan('第1讲 线性回归', true)
    const after = manualText()
    assert.equal(sectionCount(after), 1, '重复生成不能越积越多')
    assert.equal(videoHeadings(after, '第1讲 线性回归'), 1)
    assert.ok(/<!-- note:bv-BV1AAAAAAAAA -->/.test(after), '小节要带 bvid 锚点')
    assert.equal(noteMdCount(), 1, '只保留一份 Markdown')
  } finally {
    engine.dispose()
  }
})

test('同 bvid、标题措辞变化：静默跳过，不产生第二条', async () => {
  const engine = makeEngine()
  try {
    await engine.scan('第1讲 线性回归', true)
    const result = await engine.scan('第1讲：线性回归（重制）')
    assert.equal(result.ok, true)
    assert.equal(result.silent, true)
    assert.equal(result.reason, 'seen-bvid')
    assert.equal(noteMdCount(), 1)
    assert.equal(sectionCount(manualText()), 1)
    assert.deepEqual(state().subjects['机器学习'].videos, ['第1讲 线性回归'])
  } finally {
    engine.dispose()
  }
})

test('force + 标题变了：替换旧小节与旧文件，不出现两条', async () => {
  const engine = makeEngine()
  try {
    await engine.scan('第1讲 线性回归', true)
    const result = await engine.scan('第1讲：线性回归（重制）', true)
    assert.equal(result.ok, true)
    assert.equal(noteMdCount(), 1, '旧 Markdown 应被清掉')
    const manual = manualText()
    assert.equal(sectionCount(manual), 1)
    assert.equal(/## 第1讲 线性回归/.test(manual), false, '旧标题小节应被替换')
    assert.equal(/## 第一讲 线性回归/.test(manual), true)
    assert.deepEqual(state().subjects['机器学习'].videos, ['第一讲 线性回归'])
  } finally {
    engine.dispose()
  }
})

test('删除后同一 bvid 不再自动复活，force 才重建', async () => {
  const engine = makeEngine()
  try {
    await engine.scan('第1讲 线性回归', true)
    await engine.scan('第2讲 梯度下降', true)
    const removed = engine.removeNote({ subject: '机器学习', title: '第1讲 线性回归' })
    assert.equal(removed.ok, true)

    const passive = await engine.scan('第1讲 线性回归')
    assert.equal(passive.silent, true, '主动删过就保持静默')

    const forced = await engine.scan('第1讲 线性回归', true)
    assert.equal(forced.ok, true)
    assert.equal(noteMdCount(), 2)
    assert.ok(readFileSync(MANUAL, 'utf8').includes('第1讲 线性回归'))
  } finally {
    engine.dispose()
  }
})

test('reconcile：文件没了从 videos 移除、孤儿 docx 补回、bvid 回填', async () => {
  const engine = makeEngine()
  try {
    await engine.scan('第1讲 线性回归', true)
    await engine.scan('第2讲 梯度下降', true)
    // 手动删掉第 1 讲的产物
    const notesMd = join(OUT, '.state', 'notes')
    const victim = readdirSync(notesMd).find((name) => name.startsWith('第1讲'))
    rmSync(join(notesMd, victim), { force: true })

    // 造一条孤儿 docx
    mkdirSync(join(OUT, '机器学习', '笔记'), { recursive: true })
    writeFileSync(join(OUT, '机器学习', '笔记', '孤儿视频.docx'), 'x', 'utf8')

    // 清空 bvid 索引，验证回填
    const before = state()
    before.notes = {}
    writeFileSync(join(OUT, '.state', 'state.json'), JSON.stringify(before, null, 2), 'utf8')

    const changes = engine.reconcile()
    assert.ok(changes.removedVideos.length >= 1, '第 1 讲应被移除')
    assert.ok(changes.addedVideos.some((item) => item.includes('孤儿视频')), '孤儿 docx 应补回')
    assert.ok(changes.indexedBvids >= 1, 'bvid 索引应回填')
    const saved = state()
    assert.deepEqual(saved.subjects['机器学习'].videos.sort(), ['孤儿视频', '第2讲 梯度下降'].sort())
    assert.equal(Object.keys(saved.notes).length >= 1, true)
  } finally {
    engine.dispose()
  }
})

test('rebuildDocuments：没 Python 时记录失败并可读', async () => {
  const engine = makeEngine()
  try {
    await engine.scan('第1讲 线性回归', true)
    const result = engine.rebuildDocuments()
    assert.equal(result.ok, false, '沙箱里没有 Python，转换应失败')
    assert.ok(result.failed.length >= 1)
    const snapshot = engine.snapshot()
    const row = snapshot.subjects.find((item) => item.subject === '机器学习')
    assert.equal(row.docxOk, false)
    assert.match(row.docxError, /md2docx|EPERM|Python/i)
  } finally {
    engine.dispose()
  }
})

test('restoreAllTrash 全部找回，pruneTrash 按保留期清理', async () => {
  const engine = makeEngine()
  try {
    await engine.scan('第1讲 线性回归', true)
    await engine.scan('第2讲 梯度下降', true)
    assert.equal(engine.removeSubject('机器学习').ok, true)
    assert.equal(engine.listTrash().length, 1)

    const restored = engine.restoreAllTrash()
    assert.equal(restored.ok, true)
    assert.equal(restored.restored, 1)
    assert.deepEqual(state().subjects['机器学习'].videos.sort(), ['第1讲 线性回归', '第2讲 梯度下降'].sort())
    assert.equal(engine.listTrash().length, 0)

    // 造一条 40 天前的回收站记录
    engine.removeSubject('机器学习')
    const items = engine.listTrash()
    const metaPath = join(OUT, '.state', 'trash', items[0].id, 'meta.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    meta.createdAt = Date.now() - 40 * 86400000
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8')

    assert.equal(engine.pruneTrash(30).removed, 1)
    assert.equal(engine.listTrash().length, 0)
    assert.equal(engine.pruneTrash(30).removed, 0)
  } finally {
    engine.dispose()
  }
})

test('启动时按保留期清理回收站（回归：TDZ）', async () => {
  const engine = makeEngine()
  await engine.scan('第1讲 线性回归', true)
  await engine.scan('第2讲 梯度下降', true)
  assert.equal(engine.removeSubject('机器学习').ok, true)
  engine.dispose()

  const trashDir = join(OUT, '.state', 'trash')
  const id = readdirSync(trashDir)[0]
  const metaPath = join(trashDir, id, 'meta.json')
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
  meta.createdAt = Date.now() - 40 * 86400000
  writeFileSync(metaPath, JSON.stringify(meta), 'utf8')

  const fresh = makeEngine()
  try {
    assert.equal(fresh.listTrash().length, 0, '启动时就要清理过期条目')
  } finally {
    fresh.dispose()
  }
})

test('日志轮转：超过阈值滚出 .1', async () => {
  const engine = makeEngine({ logMaxBytes: 400 })
  try {
    for (let i = 0; i < 8; i += 1) await engine.scan('不是课程的内容' + i, true)
    const logPath = join(OUT, '.state', 'poll.log')
    assert.ok(existsSync(logPath + '.1'), '应该滚出 poll.log.1')
    assert.ok(readFileSync(logPath, 'utf8').length < 4000)
  } finally {
    engine.dispose()
  }
})
