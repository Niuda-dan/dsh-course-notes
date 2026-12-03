/**
 * summary.js — 从知识笔记 Markdown 提炼摘要，并拼装「新会话投递消息」文本。
 *
 * 纯函数模块（不读写文件、不依赖 DSH），便于单测。
 */

function looseText(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase()
}

/**
 * 去掉正文开头重复的「标题行」（标题由调用方自己加）。
 *
 * 只删两种开头标题：一级标题（# ），或文字里含本视频标题的标题行；
 * 绝不删「## 核心知识点」这类正文第一级小节，否则手册会丢小节标题。
 * @param {string} markdown 模型返回的正文。
 * @param {string} [title] 视频标题（用于判定重复标题行）。
 * @returns {string}
 */
export function stripLeadingHeadings(markdown, title) {
  const lines = String(markdown === null || markdown === undefined ? '' : markdown)
    .replace(/\r\n/g, '\n')
    .split('\n')
  const wanted = looseText(title)
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()
    if (/^\s*$/.test(trimmed)) {
      index += 1
      continue
    }
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/)
    if (!heading) break
    const level = heading[1].length
    const text = looseText(heading[2])
    const looksLikeTitle = level === 1 || (wanted !== '' && (text === wanted || text.includes(wanted) || wanted.includes(text)))
    if (!looksLikeTitle) break
    index += 1
  }
  return lines.slice(index).join('\n').trim()
}

/**
 * 从笔记 Markdown 里提取「一句话简介」与「核心知识点」顶层要点。
 * @param {string} markdown 笔记正文。
 * @param {{maxPoints?: number}} [options] 最多取几条要点（默认 5）。
 * @returns {{intro: string, points: string[]}}
 */
export function extractSummary(markdown, options) {
  const raw = String(markdown === null || markdown === undefined ? '' : markdown).replace(/\r\n/g, '\n')
  const lines = raw.split('\n')
  const maxPoints = options && Number.isFinite(options.maxPoints) && options.maxPoints > 0
    ? Math.floor(options.maxPoints)
    : 5

  let intro = ''
  for (const line of lines) {
    const text = line.trim()
    if (!text.startsWith('>')) continue
    const quoted = text.replace(/^>+\s*/, '').trim()
    if (!quoted) continue
    if (/^(学科|来源|抓取|生成于|视频|关键词)/.test(quoted)) continue
    intro = quoted
    break
  }

  const points = []
  let inCore = false
  for (const line of lines) {
    const text = line.trim()
    const heading = text.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      inCore = /核心知识点/.test(heading[2])
      continue
    }
    if (!inCore) continue
    // 只取顶层项目符号（缩进的子要点不当作摘要要点）
    const bullet = line.match(/^[-*]\s+(.*)$/)
    if (!bullet) continue
    const item = bullet[1].replace(/\*\*/g, '').trim()
    if (!item) continue
    points.push(item)
    if (points.length >= maxPoints) break
  }

  return { intro, points }
}

/**
 * 生成笔记的元信息引用行（Word 里渲染为斜体灰字）。
 * @param {{subject?: string, bvid?: string, owner?: string, stats?: string, generatedAt?: string, partial?: boolean}} facts
 * @returns {string} 以 '> ' 开头的 Markdown 引用行。
 */
export function buildMetaLine(facts) {
  const input = facts || {}
  const parts = []
  if (input.subject) parts.push('学科：' + input.subject)
  if (input.bvid) parts.push('来源：B站 ' + input.bvid)
  if (input.owner) parts.push('UP主：' + input.owner)
  if (input.stats) parts.push(input.stats)
  if (input.generatedAt) parts.push('生成于 ' + input.generatedAt)
  if (input.partial) parts.push('未抓到视频正文/弹幕/评论，本笔记仅据标题与标签推断')
  return '> ' + parts.join(' · ')
}

/**
 * 拼装投递到新会话的消息文本（文件卡单独作为 file 内容块随消息发送）。
 * @param {{
 *   title: string, subject: string, isNewSubject?: boolean,
 *   docxPath?: string, mdPath?: string, intro?: string, points?: string[],
 *   memoryPrompt?: boolean,
 * }} input
 * @returns {string}
 */
export function buildDeliveryText(input) {
  const lines = []
  lines.push('【自动知识笔记】刚检测到一条视频课程并完成总结：')
  lines.push('· 视频：' + input.title)
  lines.push('· 学科：' + input.subject + (input.isNewSubject ? '（本次新建学科）' : '（已更新该学科手册）'))
  if (input.docxPath) lines.push('· Word：' + input.docxPath)
  if (input.mdPath) lines.push('· Markdown 源：' + input.mdPath)
  if (input.intro) {
    lines.push('')
    lines.push('摘要：' + input.intro)
  }
  if (input.points && input.points.length) {
    lines.push('')
    for (const point of input.points) lines.push('- ' + point)
  }
  if (input.memoryPrompt) {
    lines.push('')
    lines.push('请按下面步骤处理（这是插件自动投递的笔记，不是用户提问）：')
    lines.push('1) 用 3~5 行中文概括这份笔记的核心要点，不要复述全文；')
    lines.push('2) 调用 memory 工具，把「学科 + 核心要点 + 视频标题」写入 target=project；若含可长期复用的方法或约定，再写入 target=key；')
    lines.push('3) 调用 present 工具展示 Word 文件；')
    lines.push('4) 不要重新生成或改写笔记文件。')
  }
  return lines.join('\n')
}
