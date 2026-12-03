import test from 'node:test'
import assert from 'node:assert/strict'

import { buildExtractiveNote, firstSentence, guessSubject, splitSentences } from '../lib/extractive.js'

const CONTENT = {
  desc: '本讲从最小二乘讲到梯度下降。适合零基础同学。还会讲调参技巧。',
  tags: ['机器学习', '数学基础', '线性回归'],
  danmaku: ['讲得清楚', '求课件'],
  comments: ['第3分钟没听懂'],
}

test('firstSentence 取第一句', () => {
  assert.equal(firstSentence('第一句。第二句。'), '第一句。')
  assert.equal(firstSentence(''), '')
})

test('splitSentences 去掉短碎片并限量', () => {
  const list = splitSentences('好。这是一句完整的话。另一句也可以。', 2)
  assert.equal(list.length, 2)
  assert.ok(!list.includes('好'))
})

test('guessSubject 优先命中已有学科', () => {
  assert.equal(guessSubject('线性回归入门', CONTENT, ['机器学习', '英语']), '机器学习')
})

test('guessSubject 没有命中时用第一个标签', () => {
  assert.equal(guessSubject('某视频', { tags: ['概率论'] }, []), '概率论')
  assert.equal(guessSubject('某视频', null, []), '未分类')
})

test('buildExtractiveNote 带标注、摘录与思维导图', () => {
  const md = buildExtractiveNote({ title: '线性回归', subject: '机器学习', keywords: ['最小二乘'], content: CONTENT, reason: 'NO_LLM' })
  assert.ok(md.includes('基础整理'))
  assert.ok(md.includes('NO_LLM'))
  assert.ok(md.includes('## 核心知识点（原样摘录）'))
  assert.ok(md.includes('弹幕：讲得清楚'))
  assert.ok(md.includes('评论：第3分钟没听懂'))
  assert.ok(md.includes('mindmap'))
  assert.ok(md.includes('## 学习建议'))
})

test('buildExtractiveNote 无素材时也不报错', () => {
  const md = buildExtractiveNote({ title: '空视频', subject: '未分类', content: null })
  assert.ok(md.includes('（没有抓到简介与标签'))
  assert.ok(md.includes('（没有抓到弹幕与评论）'))
})
