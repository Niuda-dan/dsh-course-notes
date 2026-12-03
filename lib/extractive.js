/**
 * extractive.js — 无模型降级（本地 Web 端没配 API Key 时的兜底）
 *
 * 只做「信息摘录」，不做提炼：把简介、标签、弹幕、评论整理成受控 Markdown，
 * 仍走同一套 md→docx 与学科归档。纯函数，可单测。
 */

import { FENCE } from './core.js'
import { mermaidSafe } from './title.js'

/** 取一句话摘要（按中英文句号切）。 */
export function firstSentence(text) {
  const value = String(text === null || text === undefined ? '' : text).trim().replace(/\s+/g, ' ')
  if (!value) return ''
  const match = value.match(/[^。！？.!?\n]+[。！？.!?]?/)
  return match ? match[0].trim() : value.slice(0, 80)
}

/** 把简介切成句子（最多 limit 句），去掉过短的碎片。 */
export function splitSentences(text, limit) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 8
  return String(text === null || text === undefined ? '' : text)
    .replace(/\r/g, '')
    .split(/[。！？.!?\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 4)
    .slice(0, max)
}

/**
 * 规则判学科：已有学科名命中 → 复用；否则拿第一个标签；再否则「未分类」。
 * @param {string} title 视频标题。
 * @param {object|null} content B 站抓取结果。
 * @param {readonly string[]} existing 已有学科名。
 * @returns {string}
 */
export function guessSubject(title, content, existing) {
  const tags = ((content && content.tags) || []).map((tag) => String(tag).trim()).filter(Boolean)
  const haystack = [String(title || ''), (content && content.desc) || '', tags.join(' ')].join(' ')
  for (const subject of existing || []) {
    const name = String(subject || '').trim()
    if (name && haystack.includes(name)) return name
  }
  if (tags.length) {
    const first = tags[0].slice(0, 8)
    if (first) return first
  }
  return '未分类'
}

/**
 * 生成基础版笔记 Markdown（模型不可用时的兜底，透明标注）。
 * @param {{title: string, subject: string, keywords?: string[], content?: object|null, reason?: string}} facts
 * @returns {string}
 */
export function buildExtractiveNote(facts) {
  const input = facts || {}
  const title = String(input.title || '未命名视频')
  const content = input.content || null
  const tags = ((content && content.tags) || []).map((tag) => String(tag).trim()).filter(Boolean)
  const desc = String((content && content.desc) || '').trim()
  const danmaku = ((content && content.danmaku) || []).slice(0, 15)
  const comments = ((content && content.comments) || []).slice(0, 3)
  const keywords = (input.keywords || []).map(String).filter(Boolean)
  const reason = String(input.reason || '').slice(0, 80)

  const lines = []
  lines.push('> 未配置可用模型，本条为「基础整理」：只做信息摘录，不做提炼。' + (reason ? '（原因：' + reason + '）' : ''))
  lines.push('')
  lines.push('## 视频信息')
  const intro = firstSentence(desc)
  if (intro) lines.push('- ' + intro)
  if (tags.length) lines.push('- 标签：' + tags.join('、'))
  if (!intro && !tags.length) lines.push('- （没有抓到简介与标签，只能按标题整理）')
  lines.push('')
  lines.push('## 核心知识点（原样摘录）')
  const bullets = []
  for (const keyword of keywords) bullets.push(keyword)
  for (const tag of tags) if (!bullets.includes(tag)) bullets.push(tag)
  for (const sentence of splitSentences(desc, 8)) bullets.push(sentence)
  if (!bullets.length) bullets.push('（无可用素材，建议直接观看视频并手动补充）')
  for (const bullet of bullets.slice(0, 14)) lines.push('- ' + bullet)
  lines.push('')
  lines.push('## 弹幕与评论（原样节选）')
  if (!danmaku.length && !comments.length) lines.push('- （没有抓到弹幕与评论）')
  for (const item of danmaku) lines.push('- 弹幕：' + item.replace(/\s+/g, ' ').slice(0, 80))
  for (const item of comments) lines.push('- 评论：' + item.replace(/\s+/g, ' ').slice(0, 120))
  lines.push('')
  lines.push('## 思维导图')
  lines.push(FENCE + 'mermaid')
  lines.push('mindmap')
  lines.push('  root((' + mermaidSafe(title) + '))')
  const branches = tags.length ? tags.slice(0, 6) : bullets.slice(0, 6)
  for (const branch of branches) lines.push('    ' + mermaidSafe(branch))
  lines.push(FENCE)
  lines.push('')
  lines.push('## 学习建议')
  lines.push('- 先看完视频，把上面的摘录改写成自己的话，再回填到「核心知识点」。')
  lines.push('- 配置模型后会生成提炼版笔记（学科分类、要点层次、弹幕焦点都会有）。')
  return lines.join('\n')
}
