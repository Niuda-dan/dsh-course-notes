import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { DEFAULTS, resolveConfig } from '../lib/index.js'

test('默认配置：输出目录落在用户目录下的课程知识地图', () => {
  const config = resolveConfig({}, {})
  assert.equal(config.enabled, true)
  assert.equal(config.platform, 'bilibili')
  assert.equal(config.newSession, true)
  assert.equal(config.outputDir, join(homedir(), '课程知识地图'))
  assert.equal(config.newSessionCwd, dirname(config.outputDir))
})

test('config.json 覆盖内置默认，内联配置再覆盖 config.json', () => {
  const config = resolveConfig({ pollIntervalMs: 5000 }, { outputDir: 'E:/out', pollIntervalMs: 30000 })
  assert.equal(config.pollIntervalMs, 5000)
  assert.equal(config.outputDir, 'E:/out')
  assert.equal(config.newSessionCwd, dirname('E:/out'))
})

test('未知配置项报错并列出允许项', () => {
  assert.throws(() => resolveConfig({ nope: 1 }, {}), /未知配置项 "nope"/)
})

test('类型校验：数值/布尔/platform', () => {
  assert.throws(() => resolveConfig({ pollIntervalMs: 0 }, {}), /必须是正数/)
  assert.throws(() => resolveConfig({ stablePolls: '2' }, {}), /必须是正数/)
  assert.throws(() => resolveConfig({ enabled: 'yes' }, {}), /必须是布尔值/)
  assert.throws(() => resolveConfig({ platform: 'douyin' }, {}), /platform 只能是/)
  assert.throws(() => resolveConfig({ provider: '  ' }, {}), /null 或非空字符串/)
  assert.throws(() => resolveConfig({ failureCooldownMs: -1 }, {}), /非负数字/)
})

test('DEFAULTS 与文档一致的关键项', () => {
  assert.equal(DEFAULTS.pollIntervalMs, 15000)
  assert.equal(DEFAULTS.stablePolls, 2)
  assert.equal(DEFAULTS.maxRunsPerHour, 6)
  assert.equal(DEFAULTS.newSessionAutoRun, true)
})
