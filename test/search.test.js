import test from 'node:test'
import assert from 'node:assert/strict'

import { pickBestMatch } from '../lib/index.js'

// 真实 B 站搜索返回形状（目标视频常排在第 2~20 条，第一条是更热的相关视频）
const TITLE = '【全网最全】DeepSeek Harness超详细教程！50分钟吃透DSH，让SuperAgent给你干活！'
const RESULTS = [
  { bvid: 'BV1aa', aid: 1, title: '把 <em class="keyword">DeepSeek Harness</em> 装进手机有多爽？', description: 'x', tag: 'a,b' },
  { bvid: 'BV1bb', aid: 2, title: '最详细的新手教程 DeepSeek Harness 零基础全攻略', description: 'y', tag: 'c' },
  { bvid: 'BV1cc', aid: 3, title: TITLE, description: '目标简介', tag: 'DSH, Agent' },
  { bvid: 'BV1dd', aid: 4, title: 'DeepSeek Harness 源码解析', description: 'z', tag: '' },
]

test('pickBestMatch 不只看第一条，能挑出真正的目标视频', () => {
  const match = pickBestMatch(TITLE, RESULTS)
  assert.ok(match)
  assert.equal(match.bvid, 'BV1cc')
  assert.equal(match.aid, 3)
  assert.equal(match.desc, '目标简介')
  assert.deepEqual(match.tags, ['DSH', 'Agent'])
  assert.ok(!match.title.includes('<em'))
})

test('pickBestMatch 相似度不足时返回 null（宁可降级也不认错视频）', () => {
  assert.equal(pickBestMatch('完全无关的标题完全不同主题', RESULTS), null)
  assert.equal(pickBestMatch(TITLE, []), null)
  assert.equal(pickBestMatch(TITLE, [{ title: '没有 bvid' }]), null)
})
