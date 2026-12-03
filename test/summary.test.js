import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildDeliveryText, buildMetaLine, extractSummary, stripLeadingHeadings,
} from '../lib/summary.js'

const NOTE = [
  '## 核心知识点',
  '- **监督学习与无监督学习**',
  '  - 有标签 vs 无标签',
  '  - 典型任务差异',
  '- **训练集/验证集/测试集**',
  '  - 划分比例',
  '',
  '## 弹幕与评论讨论焦点',
  '- 观众反复问「为什么要交叉验证」',
  '',
  '## 思维导图',
  '\u0060\u0060\u0060mermaid',
  'mindmap',
  '  root((机器学习入门))',
  '    监督学习',
  '\u0060\u0060\u0060',
].join('\n')

test('stripLeadingHeadings 只去掉开头重复的标题行', () => {
  assert.equal(stripLeadingHeadings('# 标题\n\n## 小标题\n\n正文'), '## 小标题\n\n正文')
  assert.equal(stripLeadingHeadings('## 机器学习入门\n\n### 核心知识点', '机器学习入门'), '### 核心知识点')
})

test('stripLeadingHeadings 不误删正文第一级小节', () => {
  const text = stripLeadingHeadings('## 核心知识点\n- 要点\n\n## 学习建议\n- 练习')
  assert.ok(text.startsWith('## 核心知识点'))
})

test('extractSummary 提取一句话简介与核心要点', () => {
  const markdown = '# 机器学习入门\n\n> 一句话讲清监督学习的基本框架\n\n' + NOTE
  const summary = extractSummary(markdown, { maxPoints: 2 })
  assert.equal(summary.intro, '一句话讲清监督学习的基本框架')
  assert.deepEqual(summary.points, ['监督学习与无监督学习', '训练集/验证集/测试集'])
})

test('extractSummary 跳过元信息引用行', () => {
  const markdown = '> 学科：机器学习 · 来源：B站 BV1xx\n\n> 这才是简介\n\n' + NOTE
  const summary = extractSummary(markdown)
  assert.equal(summary.intro, '这才是简介')
  assert.equal(summary.points.length, 2)
})

test('buildMetaLine 拼出引用行并标注降级', () => {
  const line = buildMetaLine({ subject: '机器学习', bvid: 'BV1xx', owner: '张三', stats: '抓取：弹幕 3 条', generatedAt: '2026-11-30 18:00:00', partial: true })
  assert.ok(line.startsWith('> '))
  assert.ok(line.includes('学科：机器学习'))
  assert.ok(line.includes('BV1xx'))
  assert.ok(line.includes('仅据标题与标签推断'))
})

test('buildDeliveryText 带记忆沉淀指令', () => {
  const text = buildDeliveryText({
    title: '机器学习入门', subject: '机器学习', isNewSubject: true,
    docxPath: 'C:/notes/a.docx', mdPath: 'C:/notes/a.md',
    intro: '一句话简介', points: ['要点一'], memoryPrompt: true,
  })
  assert.ok(text.includes('机器学习入门'))
  assert.ok(text.includes('本次新建学科'))
  assert.ok(text.includes('一句话简介'))
  assert.ok(text.includes('- 要点一'))
  assert.ok(text.includes('memory 工具'))
  assert.ok(text.includes('present 工具'))
})

test('buildDeliveryText 关闭记忆提示时不带指令', () => {
  const text = buildDeliveryText({ title: 't', subject: 's', memoryPrompt: false })
  assert.ok(!text.includes('memory 工具'))
})
