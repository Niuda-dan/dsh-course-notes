/**
 * deliver.js — 把单视频 Word 知识笔记投递进一个**新会话**的对话框。
 *
 * 依赖全部从 ctx 取（agents / attachments / agentPresets / workspaceRegistry /
 * sessionTitle），没有则降级，因此可以用 stub ctx 单测。
 *
 * 关键约定（照 dsh-memory-evolve 的实测踩坑）：
 *  - 新会话的官方工具（bash/read/edit/present…）挂在 **agent 预设平面**，
 *    必须在 create 的 setup 回调里 presets.mount，否则新会话只有宿主级工具；
 *  - 句柄**不要 dispose**：dispose 会把会话从 store 移除，投递就白做了。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

function describeError(error) {
  if (error instanceof Error && error.message) return error.message
  return String(error === undefined || error === null ? '未知错误' : error)
}

function serviceOf(ctx, name) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch { /* 忽略：可选服务 */ }
  return ctx[name]
}

/**
 * 组装一条带附件的用户消息。
 * @param {string} text 文本内容。
 * @param {object|null} fileRef 附件服务的 FileAttachmentRef。
 * @returns {{role: string, id: string, content: object[], source: {kind: string}}}
 */
export function makeUserMessage(text, fileRef) {
  const content = [{ type: 'text', text: String(text === null || text === undefined ? '' : text) }]
  if (fileRef) content.push({ type: 'file', attachment: fileRef })
  return { role: 'user', id: randomUUID(), content, source: { kind: 'user' } }
}

/**
 * 创建一个新会话并把笔记投递进去。
 * @param {{
 *   ctx: object, docxPath?: string, text: string, title: string,
 *   cwd?: string|null, preset?: string|null, autoRun?: boolean,
 *   provider?: string|null, model?: string|null,
 *   log?: ((message: string) => void)|null,
 * }} options
 * @returns {Promise<{ok: boolean, sessionId?: string, mode?: string, attachmentId?: string, warnings?: string[], error?: string}>}
 */
export async function deliverToNewSession(options) {
  const input = options || {}
  const ctx = input.ctx
  const warnings = []
  const log = typeof input.log === 'function' ? input.log : () => {}

  const agents = serviceOf(ctx, 'agents')
  if (!agents || typeof agents.create !== 'function') {
    return { ok: false, error: 'agents 服务不可用（未加载 agent-loop 插件？）', warnings }
  }

  // 1) 把 docx 存为持久附件（失败则降级为纯文本消息）
  let fileRef = null
  const docxPath = input.docxPath ? String(input.docxPath) : ''
  if (docxPath) {
    const attachments = serviceOf(ctx, 'attachments')
    if (attachments && typeof attachments.saveFile === 'function') {
      try {
        const data = new Uint8Array(readFileSync(docxPath))
        fileRef = await attachments.saveFile({ data, name: basename(docxPath) })
      } catch (error) {
        warnings.push('附件保存失败：' + describeError(error))
      }
    } else {
      warnings.push('attachments 服务不可用，改投纯文本消息')
    }
  }

  // 2) 解析 Agent 预设并在 setup 里挂载（决定新会话有没有官方工具）
  const presets = serviceOf(ctx, 'agentPresets')
  let presetId = input.preset ? String(input.preset) : ''
  let setup = null
  if (presets && typeof presets.resolve === 'function' && typeof presets.mount === 'function') {
    try {
      const resolved = await presets.resolve(presetId || undefined)
      const id = String((resolved && resolved.id) || presetId || '').trim()
      if (id) {
        presetId = id
        // 必须返回 void：DSH 把 setup 的返回值当作 AgentSetupCommit 并调用其 commit()，
        // 直接返回 mount 的结果会让 create 失败（实测 setupCommit?.commit is not a function）。
        setup = async (agentCtx) => {
          // 挂载失败只降级（会话少一批预设工具），不能让创建整体失败。
          try {
            await presets.mount(agentCtx, id)
          } catch (error) {
            warnings.push('Agent 预设挂载失败（新会话缺预设工具）：' + describeError(error))
          }
        }
      }
    } catch (error) {
      warnings.push('Agent 预设解析失败（新会话将缺预设工具）：' + describeError(error))
    }
  }

  // 3) 创建会话
  const sessionId = 'session-' + randomUUID()
  const createOptions = { sessionId }
  const provider = input.provider ? String(input.provider) : ''
  const model = input.model ? String(input.model) : ''
  if (provider && model) createOptions.agentOptions = { provider, model }
  const meta = {}
  const cwd = input.cwd ? String(input.cwd) : ''
  if (cwd) meta.cwd = cwd
  if (presetId) meta.agentPreset = presetId
  if (Object.keys(meta).length) createOptions.meta = meta
  if (setup) createOptions.setup = setup

  let handle
  try {
    handle = await agents.create(createOptions)
  } catch (error) {
    return { ok: false, error: '创建新会话失败：' + describeError(error), warnings }
  }

  // 4) 挂到工作区分组（只影响左侧分组显示，失败仅告警）
  if (cwd) {
    try {
      const registry = serviceOf(ctx, 'workspaceRegistry')
      if (registry && typeof registry.resolveByPath === 'function') {
        let workspace = await registry.resolveByPath(cwd)
        if (!workspace && typeof registry.create === 'function') workspace = await registry.create(cwd)
        if (workspace && typeof workspace.attachSession === 'function') await workspace.attachSession(sessionId)
      }
    } catch (error) {
      warnings.push('挂接工作区失败（仅影响分组显示）：' + describeError(error))
    }
  }

  // 5) 会话标题
  try {
    const sessionTitle = serviceOf(ctx, 'sessionTitle')
    const agent = handle && handle.agent
    if (sessionTitle && typeof sessionTitle.rename === 'function' && agent && agent.session) {
      const label = ('知识笔记 · ' + String(input.title || '')).slice(0, 40)
      await sessionTitle.rename(agent.session, label)
    }
  } catch (error) {
    warnings.push('设置会话标题失败：' + describeError(error))
  }

  // 6) 投递消息
  const message = makeUserMessage(input.text, fileRef)
  const agent = handle && handle.agent
  let mode = 'none'
  try {
    if (input.autoRun && agent && typeof agent.followup === 'function') {
      agent.followup(message)
      mode = 'followup'
    } else if (agent && agent.session && typeof agent.session.append === 'function') {
      agent.session.append('user/message', message)
      mode = 'append'
    } else if (agent && typeof agent.followup === 'function') {
      agent.followup(message)
      mode = 'followup'
    } else {
      throw new Error('agent 缺少 session.append 与 followup')
    }
  } catch (error) {
    return { ok: false, sessionId, error: '投递消息失败：' + describeError(error), warnings }
  }

  log('已投递新会话 ' + sessionId + '（mode=' + mode + (fileRef ? '，含附件' : '，无附件') + '）')
  return {
    ok: true,
    sessionId,
    mode,
    attachmentId: fileRef && fileRef.attachmentId ? String(fileRef.attachmentId) : '',
    warnings,
  }
}
