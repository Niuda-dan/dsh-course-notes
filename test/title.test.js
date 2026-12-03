import test from 'node:test'
import assert from 'node:assert/strict'

import { looksLikeBiliWindow,
  cleanWindowTitle, detectPlatform, isBiliVideoPage, isBrowserProc, isListingTitle,
  mermaidSafe, normKey, pickUniqueName, safeFileBase, sanitizeSubject,
} from '../lib/title.js'

// 真实样本：本机 Edge 前台窗口标题（含零宽字符 U+200B 与多标签分组后缀）
const EDGE_MULTI_TAB = '【全网最全】DeepSeek Harness超详细教程！50分钟吃透DSH，让SuperAgent给你干活！_哔哩哔哩_bilibili 和另外 2 个页面 - 个人 - Microsoft\u200b Edge'

test('清洗 Edge 多标签标题：剥掉标签后缀与含零宽字符的浏览器名', () => {
  const info = cleanWindowTitle(EDGE_MULTI_TAB)
  assert.equal(info.title, '【全网最全】DeepSeek Harness超详细教程！50分钟吃透DSH，让SuperAgent给你干活！')
  assert.equal(info.platform, 'bilibili')
  assert.equal(info.tabGroup, true)
  assert.equal(isBiliVideoPage(EDGE_MULTI_TAB), true)
  assert.equal(isListingTitle(info.title), false)
})

test('清洗 Chrome 单标签 B 站视频标题', () => {
  const info = cleanWindowTitle('第1讲 线性回归_哔哩哔哩_bilibili - Google Chrome')
  assert.equal(info.title, '第1讲 线性回归')
  assert.equal(info.platform, 'bilibili')
  assert.equal(info.tabGroup, false)
})

test('清洗带工作档案后缀的 Edge 标题', () => {
  const info = cleanWindowTitle('第2讲 梯度下降_哔哩哔哩_bilibili 和另外 1 个页面 - Work - Microsoft\u200b Edge')
  assert.equal(info.title, '第2讲 梯度下降')
  assert.equal(info.tabGroup, true)
})

test('YouTube 标题识别为 youtube 平台', () => {
  const info = cleanWindowTitle('Machine Learning Full Course - YouTube - Google Chrome')
  assert.equal(info.title, 'Machine Learning Full Course')
  assert.equal(info.platform, 'youtube')
  assert.equal(isBiliVideoPage('Machine Learning Full Course - YouTube - Google Chrome'), false)
})

test('B 站首页/列表页即使带多标签后缀也判为列表页', () => {
  const raw = '哔哩哔哩 (゜-゜)つロ 干杯~_哔哩哔哩_bilibili 和另外 1 个页面 - 个人 - Microsoft\u200b Edge'
  const info = cleanWindowTitle(raw)
  assert.equal(info.platform, 'bilibili')
  assert.equal(isListingTitle(info.title), true)
})

test('普通窗口标题不产生 B 站视频页判定', () => {
  assert.equal(isBiliVideoPage('新建标签页 和另外 2 个页面 - 个人 - Microsoft\u200b Edge'), false)
  assert.equal(detectPlatform('WeGame'), 'other')
  assert.equal(cleanWindowTitle('douyin').title, 'douyin')
})

test('浏览器进程判定', () => {
  assert.equal(isBrowserProc('msedge'), true)
  assert.equal(isBrowserProc('MSEDGE.EXE'), true)
  assert.equal(isBrowserProc('chrome'), true)
  assert.equal(isBrowserProc('explorer'), false)
  assert.equal(isBrowserProc('DeepSeek Harness'), false)
})

test('去重键忽略空白与标点', () => {
  assert.equal(normKey('第1讲 线性回归'), normKey('第1讲：线性回归！'))
  assert.equal(normKey('A B'), 'ab')
  assert.notEqual(normKey('第1讲'), normKey('第2讲'))
})

test('文件名净化去掉 Windows 非法字符并限长', () => {
  const base = safeFileBase('a/b:c*d?"e<f>g|h  ' + 'x'.repeat(100), 20)
  assert.equal(base.length, 20)
  assert.ok(!/[\\/:*?"<>|]/.test(base))
  assert.equal(safeFileBase('   ...   '), 'note')
})

test('学科名净化', () => {
  assert.equal(sanitizeSubject('机器/学习'), '机器_学习')
  assert.equal(sanitizeSubject('   '), '未分类')
  assert.ok(sanitizeSubject('学'.repeat(100)).length <= 60)
})

test('同名文件自动加序号', () => {
  assert.equal(pickUniqueName([], 'a', '.docx'), 'a.docx')
  assert.equal(pickUniqueName(['a.docx'], 'a', '.docx'), 'a (2).docx')
  assert.equal(pickUniqueName(['a.docx', 'a (2).docx'], 'a', '.docx'), 'a (3).docx')
})

test('mermaid 节点清洗去掉括号与引号', () => {
  assert.equal(mermaidSafe('函数 f(x) "测试"'), '函数 f x 测试')
})

test('looksLikeBiliWindow：进程名拿不到时按标题判定', () => {
  assert.equal(looksLikeBiliWindow('msedge', '任意标题'), true)
  assert.equal(looksLikeBiliWindow('WINWORD', '合同.docx'), false)
  assert.equal(looksLikeBiliWindow('', '某课程_哔哩哔哩_bilibili'), true)
  assert.equal(looksLikeBiliWindow('', '哔哩哔哩 (゜-゜)つロ 干杯~-bilibili'), true)
  assert.equal(looksLikeBiliWindow('', '普通网页'), false)
})
