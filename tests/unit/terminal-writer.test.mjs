import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTerminalWriter } from '../.build/harness.mjs'

function sink(limit) {
  const log = []
  const acks = []
  const writer = createTerminalWriter({
    write: (text, ack) => { log.push(text); acks.push(ack) },
    reset: () => log.push('reset')
  }, () => log.push('replay'), limit)
  return { writer, log, complete: () => acks.shift()() }
}

test('终端合并小片段，清屏在上一次写入结束后执行，旧片段不能晚到', () => {
  const { writer, log, complete } = sink()
  writer.write('a')
  writer.write('b')
  writer.write('c')
  assert.deepEqual(log, ['a'])
  complete()
  assert.deepEqual(log, ['a', 'bc'])
  writer.write('old')
  writer.reset()
  writer.write('new')
  complete()
  assert.deepEqual(log, ['a', 'bc', 'reset', 'new'])
  writer.write('late')
  writer.dispose()
  complete()
  assert.equal(log.at(-1), 'new')
})

test('终端解析滞后时只触发一次回放，手动清屏可撤销过期的自动回放', () => {
  const { writer, log, complete } = sink(4)
  writer.write('a')
  for (let i = 0; i < 1024; i++) writer.write('b')
  complete()
  assert.deepEqual(log, ['a', 'replay'])
  writer.write('z')
  writer.write('too long')
  writer.reset()
  complete()
  assert.deepEqual(log, ['a', 'replay', 'z', 'reset'])
})
