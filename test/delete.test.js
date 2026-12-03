import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { resolveConfig } from '../lib/core.js'
import { createEngine } from '../lib/engine.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const FIXTURE = join(HERE, '.delete-fixture')
const OUT = join(FIXTURE, 'out')
const TITLE_A = '第1讲 线性回归'
const TITLE_B = '第2讲 梯度下降'

globalThis.fetch = async (url) => {
  const u = String(url)
  const json = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) })
  const text = (body) => ({ ok: true, status: 200, text: async () => body })
  if (u.includes('/x/frontend/finger/spi')) return json({ data: { b_3: 'buvid' } })
  if (u.includes('/x/web-interface/search/type')) {
    const keyword = decodeURIComponent(u.split('keyword=')[1] || '')
    // 每个标题一个稳定且唯一的 bvid：新的 bvid 去重会把它当同一个视频
    const bvid = 'BV' + Buffer.from(keyword).toString('hex').replace(/[^0-9a-zA-Z]/g, '').slice(0, 10).padEnd(10, '0')
    return json({ code: 0, data: { result: [{ bvid, aid: 9, title: keyword, description: '讲线性回归', tag: '机器学习,数学' }] } })
  }
  if (u.includes('/x/web-interface/view')) {
    return json({ code: 0, data: { aid: 9, cid: 10, desc: '最小二乘与梯度下降', owner: { name: 'UP' }, stat: {}, subtitle: { list: [] } } })
  }
  if (u.includes('comment.bilibili.com')) return text('<i><d p="1">讲得好</d></i>')
  if (u.includes('/x/v2/reply')) return json({ code: 0, data: { replies: [{ content: { message: '求课件' } }] } })
  throw new Error('unexpected url ' + u)
}

let gate = null

function fakeLlm() {
  return {
    get: () => ({ currentSelection: () => ({ provider: 'test', model: 'test' }) }),
    llm: {
      stream: async function* (request) {
        if (gate) await gate
        if (String(request.system).includes('分类')) {
          const prompt = request.messages[0].content[0].text
          const match = prompt.match(/浏览器当前标题：(".*?")/)
          const title = match ? JSON.parse(match[1]) : '未知'
          yield { type: 'text-delta', text: JSON.stringify({ isCourse: true, subject: '机器学习', title, keywords: ['线性回归'] }) }
          return
        }
        yield { type: 'text-delta', text: '> 一句话\n\n## 核心知识点\n- **最小二乘**\n  - 损失函数\n' }
      },
    },
  }
}

function makeEngine() {
  const config = resolveConfig({ outputDir: OUT, pollIntervalMs: 600000, stablePolls: 2, maxRunsPerHour: 50 }, {})
  return createEngine({
    config,
    owner: 'test',
    deps: { llm: fakeLlm(), deliver: async () => ({ ok: true, sessionId: 's' }) },
  })
}

function state() {
  return JSON.parse(readFileSync(join(OUT, '.state', 'state.json'), 'utf8'))
}

function noteMdName(title) {
  const dir = join(OUT, '.state', 'notes')
  return readdirSync(dir).find((name) => name.startsWith(title.slice(0, 8)) || name.includes(title)) || ''
}

async function seedTwoNotes(engine) {
  await engine.scan(TITLE_A, true)
  await engine.scan(TITLE_B, true)
}

test.beforeEach(() => {
  gate = null
  rmSync(FIXTURE, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
})

test.after(() => {
  rmSync(FIXTURE, { recursive: true, force: true })
})

test('删除单条笔记：文件进回收站、手册小节消失、state 减一', async () => {
  const engine = makeEngine()
  try {
    await seedTwoNotes(engine)
    const mdName = noteMdName(TITLE_A)
    assert.ok(mdName, '笔记 Markdown 应已生成')
    const manualPath = join(OUT, '.state', 'manuals', '机器学习.md')
    assert.ok(readFileSync(manualPath, 'utf8').includes(TITLE_A))

    const result = engine.removeNote({ subject: '机器学习', title: TITLE_A, mdPath: join(OUT, '.state', 'notes', mdName) })
    assert.equal(result.ok, true)
    assert.equal(result.cascaded, undefined)
    assert.ok(result.trashId)

    const manual = readFileSync(manualPath, 'utf8')
    assert.equal(manual.includes(TITLE_A), false, '手册里应摘掉这条视频')
    assert.ok(manual.includes(TITLE_B), '别的视频要保留')
    assert.equal(existsSync(join(OUT, '.state', 'notes', mdName)), false, 'md 应被移走')

    const saved = state()
    assert.deepEqual(saved.subjects['机器学习'].videos, [TITLE_B])
    assert.equal(Object.keys(saved.delivered).includes(TITLE_A), false)

    const trash = engine.listTrash()
    assert.equal(trash.length, 1)
    assert.equal(trash[0].kind, 'note')
    assert.equal(trash[0].subject, '机器学习')
    assert.equal(trash[0].title, TITLE_A)
    assert.ok(trash[0].fileCount >= 1)
    assert.equal(engine.snapshot().trashCount, 1)
  } finally {
    engine.dispose()
  }
})

test('恢复笔记：文件回原位、state 加回、手册小节回来', async () => {
  const engine = makeEngine()
  try {
    await seedTwoNotes(engine)
    const mdName = noteMdName(TITLE_A)
    const mdPath = join(OUT, '.state', 'notes', mdName)
    const result = engine.removeNote({ subject: '机器学习', title: TITLE_A, mdPath })
    assert.equal(result.ok, true)

    const restored = engine.restoreTrash(result.trashId)
    assert.equal(restored.ok, true)
    assert.equal(restored.kind, 'note')
    assert.equal(existsSync(mdPath), true, 'md 应回到原位')
    assert.ok(readFileSync(join(OUT, '.state', 'manuals', '机器学习.md'), 'utf8').includes(TITLE_A))
    assert.deepEqual(state().subjects['机器学习'].videos.slice().sort(), [TITLE_A, TITLE_B].sort())
    assert.equal(engine.listTrash().length, 0)
  } finally {
    engine.dispose()
  }
})

test('删最后一条：整门学科一起进回收站，恢复后原样回来', async () => {
  const engine = makeEngine()
  try {
    await engine.scan(TITLE_A, true)
    const result = engine.removeNote({ subject: '机器学习', title: TITLE_A, mdPath: join(OUT, '.state', 'notes', noteMdName(TITLE_A)) })
    assert.equal(result.ok, true)
    assert.equal(result.cascaded, true)

    assert.deepEqual(state().subjects, {})
    assert.equal(existsSync(join(OUT, '机器学习')), false, '学科目录应被移除')
    assert.equal(existsSync(join(OUT, '.state', 'manuals', '机器学习.md')), false)
    const trash = engine.listTrash()
    assert.equal(trash.length, 1)
    assert.equal(trash[0].kind, 'subject')

    const restored = engine.restoreTrash(result.trashId)
    assert.equal(restored.ok, true)
    assert.equal(restored.kind, 'subject')
    assert.deepEqual(state().subjects['机器学习'].videos, [TITLE_A])
    assert.ok(existsSync(join(OUT, '.state', 'manuals', '机器学习.md')))
    assert.equal(engine.listTrash().length, 0)
  } finally {
    engine.dispose()
  }
})

test('删除整个学科：带走全部笔记与手册', async () => {
  const engine = makeEngine()
  try {
    await seedTwoNotes(engine)
    const beforeNotes = readdirSync(join(OUT, '.state', 'notes')).length
    assert.equal(beforeNotes, 2)

    const result = engine.removeSubject('机器学习')
    assert.equal(result.ok, true)
    assert.equal(result.removedNotes, 2)
    assert.deepEqual(state().subjects, {})
    assert.equal(existsSync(join(OUT, '机器学习')), false)
    assert.equal(readdirSync(join(OUT, '.state', 'notes')).length, 0)
    assert.equal(readFileSync(join(OUT, '.state', 'manuals', 'index.md'), 'utf8').includes('机器学习'), false)

    const trash = engine.listTrash()
    assert.equal(trash[0].kind, 'subject')
    assert.ok(trash[0].fileCount >= 3)

    const restored = engine.restoreTrash(trash[0].id)
    assert.equal(restored.ok, true)
    assert.deepEqual(state().subjects['机器学习'].videos.slice().sort(), [TITLE_A, TITLE_B].sort())
    assert.equal(readdirSync(join(OUT, '.state', 'notes')).length, 2)
    assert.ok(readFileSync(join(OUT, '.state', 'manuals', '机器学习.md'), 'utf8').includes(TITLE_A))
  } finally {
    engine.dispose()
  }
})

test('输出目录写成前斜杠时，恢复仍能找回文件（回归：路径归一化）', async () => {
  const forwardOut = OUT.replace(/\\/g, '/')
  const config = resolveConfig({ outputDir: forwardOut, pollIntervalMs: 600000, stablePolls: 2, maxRunsPerHour: 50 }, {})
  const engine = createEngine({
    config,
    owner: 'test',
    deps: { llm: fakeLlm(), deliver: async () => ({ ok: true, sessionId: 's' }) },
  })
  try {
    await engine.scan(TITLE_A, true)
    const mdName = noteMdName(TITLE_A)
    const mdPath = join(OUT, '.state', 'notes', mdName)
    const removed = engine.removeNote({ subject: '机器学习', title: TITLE_A, mdPath })
    assert.equal(removed.ok, true)

    const restored = engine.restoreTrash(removed.trashId)
    assert.equal(restored.ok, true)
    assert.deepEqual(restored.warnings.filter((item) => /非法路径/.test(item)), [], '不应有路径越界误判')
    assert.equal(existsSync(mdPath), true, '前斜杠配置下 md 也要能恢复回来')
    assert.ok(readFileSync(join(OUT, '.state', 'manuals', '机器学习.md'), 'utf8').includes(TITLE_A))
  } finally {
    engine.dispose()
  }
})

test('彻底删除单条与清空回收站', async () => {
  const engine = makeEngine()
  try {
    await seedTwoNotes(engine)
    const first = engine.removeNote({ subject: '机器学习', title: TITLE_A, mdPath: join(OUT, '.state', 'notes', noteMdName(TITLE_A)) })
    assert.equal(first.ok, true)
    assert.equal(engine.purgeTrash(first.trashId).ok, true)
    assert.equal(engine.listTrash().length, 0)
    assert.equal(existsSync(join(OUT, '.state', 'trash', first.trashId)), false)

    engine.removeNote({ subject: '机器学习', title: TITLE_B, mdPath: join(OUT, '.state', 'notes', noteMdName(TITLE_B)) })
    assert.equal(engine.purgeTrash(null).ok, true)
    assert.equal(engine.listTrash().length, 0)
    assert.equal(readdirSync(join(OUT, '.state', 'trash')).length, 0)
  } finally {
    engine.dispose()
  }
})

test('不存在的 id / 学科给出明确错误', () => {
  const engine = makeEngine()
  try {
    assert.equal(engine.restoreTrash('nope').ok, false)
    assert.match(engine.restoreTrash('nope').error, /回收站/)
    assert.equal(engine.purgeTrash('nope').ok, false)
    assert.equal(engine.removeSubject('不存在的学科').ok, false)
    assert.equal(engine.removeNote({ subject: '机器学习', title: 'x' }).ok, false)
  } finally {
    engine.dispose()
  }
})

test('正在处理视频时拒绝删除', async () => {
  const engine = makeEngine()
  try {
    let release = null
    gate = new Promise((resolve) => { release = resolve })
    const pending = engine.scan(TITLE_A, true)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(engine.snapshot().busy, true, 'scan 应处于处理中')

    const blocked = engine.removeNote({ subject: '机器学习', title: TITLE_A })
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /正在处理/)

    release()
    await pending
    gate = null
    assert.equal(engine.snapshot().busy, false)
  } finally {
    engine.dispose()
  }
})

test('设置项：稳定次数 / 每小时上限 / 抓取开关', () => {
  const engine = makeEngine()
  try {
    assert.equal(engine.setStablePolls(3).config.stablePolls, 3)
    assert.throws(() => engine.setStablePolls(99), /stablePolls/)
    assert.equal(engine.setMaxRunsPerHour(12).config.maxRunsPerHour, 12)
    assert.throws(() => engine.setMaxRunsPerHour(0), /maxRunsPerHour/)
    assert.equal(engine.setFetchContent(false).config.fetchContent, false)
  } finally {
    engine.dispose()
  }
})
