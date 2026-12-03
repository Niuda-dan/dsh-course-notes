import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { deliverToNewSession, makeUserMessage } from '../lib/deliver.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const FIXTURE_DIR = join(HERE, '.fixture')
const DOCX = join(FIXTURE_DIR, 'note.docx')

function ensureFixture() {
  mkdirSync(FIXTURE_DIR, { recursive: true })
  writeFileSync(DOCX, 'fake-docx-bytes', 'utf8')
  return DOCX
}

function cleanupFixture() {
  if (existsSync(FIXTURE_DIR)) rmSync(FIXTURE_DIR, { recursive: true, force: true })
}

function makeHarness(overrides) {
  const calls = { created: [], messages: [], attached: [], renamed: [], saved: [] }
  const options = overrides || {}
  const agents = options.agents === undefined
    ? {
      create: async (createOptions) => {
        calls.created.push(createOptions)
        return {
          agent: {
            followup: (message) => calls.messages.push({ mode: 'followup', message }),
            session: { append: (type, message) => calls.messages.push({ mode: 'append', type, message }) },
          },
          dispose: async () => {},
        }
      },
    }
    : options.agents
  const attachments = options.attachments === undefined
    ? {
      saveFile: async (input) => {
        calls.saved.push(input)
        return { attachmentId: 'sha256:abc', name: input.name, bytes: input.data.length }
      },
    }
    : options.attachments
  const workspaceRegistry = options.workspaceRegistry === undefined
    ? { resolveByPath: async () => ({ attachSession: async (id) => calls.attached.push(id) }) }
    : options.workspaceRegistry
  const sessionTitle = { rename: async (session, title) => calls.renamed.push(title) }
  const agentPresets = options.agentPresets === undefined
    ? { resolve: async () => ({ id: 'standard' }), mount: async () => {} }
    : options.agentPresets
  const services = { agents, attachments, workspaceRegistry, sessionTitle, agentPresets }
  return { ctx: { get: (name) => services[name] }, calls }
}

test('makeUserMessage 组装文本 + 文件块', () => {
  const message = makeUserMessage('hello', { attachmentId: 'sha256:abc', name: 'a.docx', bytes: 3 })
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, { kind: 'user' })
  assert.equal(message.content[0].type, 'text')
  assert.equal(message.content[1].type, 'file')
  assert.equal(message.content[1].attachment.attachmentId, 'sha256:abc')
})

test('autoRun=true：新建会话并以 followup 投递带附件的消息', async () => {
  const docx = ensureFixture()
  try {
    const { ctx, calls } = makeHarness()
    const result = await deliverToNewSession({
      ctx, docxPath: docx, text: '笔记正文', title: '机器学习入门',
      cwd: 'E:/work', preset: 'standard', autoRun: true,
      provider: 'deepseek-account', model: 'deepseek-flash',
    })
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'followup')
    assert.ok(result.sessionId.startsWith('session-'))
    assert.equal(calls.saved.length, 1)
    assert.equal(calls.saved[0].name, 'note.docx')
    assert.equal(calls.created.length, 1)
    const createOptions = calls.created[0]
    assert.equal(createOptions.meta.cwd, 'E:/work')
    assert.equal(createOptions.meta.agentPreset, 'standard')
    assert.equal(typeof createOptions.setup, 'function')
    // setup 必须返回 void，否则 DSH 会把它当 AgentSetupCommit 调 commit()
    assert.equal(await createOptions.setup({}), undefined)
    assert.deepEqual(createOptions.agentOptions, { provider: 'deepseek-account', model: 'deepseek-flash' })
    assert.equal(calls.attached.length, 1)
    assert.equal(calls.messages.length, 1)
    assert.equal(calls.messages[0].mode, 'followup')
    const content = calls.messages[0].message.content
    assert.equal(content[0].text, '笔记正文')
    assert.equal(content[1].type, 'file')
    assert.ok(calls.renamed[0].startsWith('知识笔记 · '))
  } finally {
    cleanupFixture()
  }
})

test('autoRun=false：只追加用户消息，不触发模型回合', async () => {
  const docx = ensureFixture()
  try {
    const { ctx, calls } = makeHarness()
    const result = await deliverToNewSession({ ctx, docxPath: docx, text: 'x', title: 't', cwd: 'E:/work', autoRun: false })
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'append')
    assert.equal(calls.messages[0].mode, 'append')
    assert.equal(calls.messages[0].type, 'user/message')
  } finally {
    cleanupFixture()
  }
})

test('attachments 缺失：降级为纯文本投递并给出告警', async () => {
  const docx = ensureFixture()
  try {
    const { ctx, calls } = makeHarness({ attachments: undefined })
    const services = { agents: ctx.get('agents'), attachments: undefined }
    const ctx2 = { get: (name) => services[name] }
    const result = await deliverToNewSession({ ctx: ctx2, docxPath: docx, text: 'x', title: 't', autoRun: true })
    assert.equal(result.ok, true)
    assert.equal(result.attachmentId, '')
    assert.ok(result.warnings.some((item) => item.includes('attachments')))
    assert.equal(calls.messages[0].message.content.length, 1)
  } finally {
    cleanupFixture()
  }
})

test('agents 缺失：返回失败而不是抛错', async () => {
  const ctx = { get: () => undefined }
  const result = await deliverToNewSession({ ctx, docxPath: null, text: 'x', title: 't', autoRun: true })
  assert.equal(result.ok, false)
  assert.match(result.error, /agents 服务不可用/)
})

test('没有 docx 时不调用附件服务', async () => {
  const { ctx, calls } = makeHarness()
  const result = await deliverToNewSession({ ctx, docxPath: null, text: 'x', title: 't', autoRun: false })
  assert.equal(result.ok, true)
  assert.equal(calls.saved.length, 0)
})
