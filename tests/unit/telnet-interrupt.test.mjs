import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { TelnetClient } from '../.build/harness.mjs'

/**
 * D11 / D12 / D13（2026-09-23，B4）：TelnetClient 交互及时序缺陷。
 *
 * - D11（STILL-OPEN R13）：中止命令后从不发中断序列（全仓无 Ctrl+C），
 *   设备的迟到输出会污染下一条命令的缓冲区。修复：abort 时发 \x03 并留 draining 窗口。
 * - D12（STILL-OPEN R42）：程序命令执行中的空行回车仍直写 socket（且不解除 confirmPaused）。
 *   修复：按「程序执行中 / 停 [Y/N] / 平时」三种情况分流。
 * - D13：多行粘贴只有第一行插队，后续行排到队尾 → 顺序反转。
 *   修复：批量整体前插/追加。
 *
 * 全部用 fake ByteChannel 驱动（握手回 '<Huawei>'，无需真设备 / Mock）。
 */

function fakeChannel() {
  const writtenBufs = []
  const subs = {}
  return {
    writtenBufs,
    hex() {
      return writtenBufs.map((b) => Buffer.from(b).toString('hex')).join('|')
    },
    writable: true,
    write(b) {
      writtenBufs.push(Buffer.from(b))
      return true
    },
    destroy() {},
    onData(cb) {
      subs.data = cb
      return () => {
        subs.data = null
      }
    },
    onClose(cb) {
      subs.close = cb
      return () => {
        subs.close = null
      }
    },
    onError(cb) {
      subs.error = cb
      return () => {
        subs.error = null
      }
    },
    emit(chunk) {
      subs.data?.(Buffer.from(chunk))
    }
  }
}

async function connectFake(opts = {}) {
  const chan = fakeChannel()
  const client = new TelnetClient({
    disablePagingOnConnect: false,
    connectNudgeMs: 5,
    quietMs: 40,
    stallMs: 200,
    ...opts
  })
  const p = client.connectChannel(chan)
  // 与真实设备一致：提示符单独成帧（无尾随换行）—— MockVrp 也是直接 write 提示符
  chan.emit('<Huawei>')
  await p
  return { client, chan }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('同一任务的排队命令立即一起取消，不中断前面的其他任务，监听器不累积', async (t) => {
  const { client, chan } = await connectFake()
  t.after(() => client.close())
  const active = client.exec('display first')
  const ac = new AbortController()
  const queue = Array.from({ length: 50 }, () => client.exec('display queued', { signal: ac.signal }))
  assert.equal(getEventListeners(ac.signal, 'abort').length, 1)
  ac.abort()
  assert.equal(client.queueLength, 1)
  assert.ok((await Promise.all(queue)).every((r) => r.errorCode === 'ABORTED'))
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0)
  assert.equal(chan.writtenBufs.length, 1)
  chan.emit('result\r\n<Huawei>')
  assert.ok((await active).ok)
})

test('确认期间拒绝普通命令，取消排队项或预先取消的回答不会解除提示', async (t) => {
  const { client, chan } = await connectFake()
  t.after(() => client.close())
  const ac = new AbortController()
  const first = client.exec('save')
  const queued = client.exec('display version', { signal: ac.signal })
  chan.emit('Continue? [Y/N]:')
  assert.equal((await first).awaitingConfirm, true)
  ac.abort()
  assert.equal(client.queueLength, 0)
  assert.equal((await queued).errorCode, 'ABORTED')
  assert.equal((await client.exec('y', { signal: ac.signal })).errorCode, 'ABORTED')
  assert.equal((await client.exec('display clock')).errorCode, 'BUSY')
  assert.equal(client.isAwaitingConfirm, true)
  assert.equal(chan.writtenBufs.length, 1)
  const answer = client.exec('n')
  chan.emit('cancelled\r\n<Huawei>')
  assert.equal((await answer).ok, true)
})

test('硬超时发送中断，迟到回显重新计算静默期，不污染排队命令', async (t) => {
  const { client, chan } = await connectFake({ quietMs: 80, stallMs: 1000 })
  t.after(() => client.close())
  const active = client.exec('display first', { timeoutMs: 25 })
  const next = client.exec('display second')
  assert.equal((await active).errorCode, 'TIMEOUT')
  assert.equal(chan.writtenBufs.at(-1)[0], 3)
  await sleep(48)
  chan.emit('old tail\r\n<Huawei>')
  await sleep(48)
  assert.equal(chan.writtenBufs.length, 2)
  await sleep(60)
  assert.equal(chan.writtenBufs.at(-1).toString(), 'display second\r\n')
  chan.emit('new data\r\n<Huawei>')
  assert.equal((await next).clean, 'new data')
})

test('输出超限仍等待真实提示符，单个大分片和多次环绕都保留精确的头尾', async (t) => {
  const { client, chan } = await connectFake({ maxBytes: 8193 })
  t.after(() => client.close())
  const first = client.exec('display huge')
  const second = client.exec('display second')
  const chunks = ['start' + 'a'.repeat(50000), 'b'.repeat(3999), 'c'.repeat(303), 'z'.repeat(751)]
  for (const chunk of chunks) chan.emit(chunk)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(chan.writtenBufs.length, 1)
  const last = '\r\nend\r\n<Huawei>'
  chan.emit(last)
  const r = await first
  const all = chunks.join('') + last
  assert.equal(r.errorCode, 'TRUNCATED')
  assert.equal(r.settled, 'prompt')
  assert.equal(r.raw, all.slice(0, 4096) + all.slice(-4097))
  await new Promise((resolve) => setImmediate(resolve))
  chan.emit('fresh\r\n<Huawei>')
  assert.equal((await second).clean, 'fresh')
})

test('背压不当作失败，分页写入抛错会关闭连接并结算全部命令', async (t) => {
  const { client, chan } = await connectFake()
  t.after(() => client.close())
  chan.write = () => false
  const first = client.exec('display a')
  const second = client.exec('display b')
  assert.equal(client.queueLength, 2)
  chan.write = () => { throw new Error('通道断开') }
  chan.emit('page 1\r\n---- More ----')
  assert.deepEqual((await Promise.all([first, second])).map((r) => r.errorCode), ['CLOSED', 'CLOSED'])
  assert.match(client.reason, /通道断开/)
  assert.equal(client.queueLength, 0)
})

test('首个大分片中取样窗口从 UTF-8 续字节开始，不能误锁为 GBK', async (t) => {
  const { client, chan } = await connectFake()
  t.after(() => client.close())
  const p = client.exec('display long')
  const text = '设备'.repeat(15000)
  chan.emit(text)
  chan.emit('\r\n<Huawei>')
  const r = await p
  assert.equal(client.currentEncoding, 'utf8')
  assert.equal(r.clean, text)
})

test('长 ASCII 回显后首次中文跨包，按完整的 GBK 字节判定编码', async (t) => {
  const { client, chan } = await connectFake()
  t.after(() => client.close())
  const p = client.exec('display long')
  chan.emit('a'.repeat(70000))
  chan.emit([0xd6])
  chan.emit([0xd0, 0xce, 0xc4])
  chan.emit('\r\n<Huawei>')
  const r = await p
  assert.match(r.clean, /中文$/)
  assert.ok(!r.decodeIssues)
})

test('超出分页次数上限不会误报成功，设备会收到中断键', async (t) => {
  const { client, chan } = await connectFake({ maxPagingHops: 1 })
  t.after(() => client.close())
  const p = client.exec('display pages')
  chan.emit('page 1\r\n---- More ----')
  chan.emit('\r\npage 2\r\n---- More ----')
  const r = await p
  assert.equal(r.errorCode, 'UNSETTLED')
  assert.equal(r.ok, false)
  assert.equal(chan.writtenBufs.at(-1)[0], 3)
})

// ———————————————————————— D11：abort 发中断序列 ————————————————————————

test('D11：abort 向设备发 Ctrl+C（\\x03），并留排空窗口延迟后续命令', async () => {
  const { client, chan } = await connectFake()
  try {
    const ac = new AbortController()
    const p = client.exec('display long', { signal: ac.signal })
    const before = chan.writtenBufs.length
    assert.ok(before >= 1, '命令应已被写出')
    ac.abort()
    const r = await p
    assert.equal(r.errorCode, 'ABORTED')

    const last = chan.writtenBufs[chan.writtenBufs.length - 1]
    assert.equal(last[0], 3, '中止后应发出中断序列 \\x03（旧实现全仓任何地方都不发）')

    // 排空窗口（quietMs=40）内：下一条命令不得被写出
    const p2 = client.exec('second')
    p2.catch(() => {})
    await sleep(20)
    const sawSecond = chan.writtenBufs.some((b) => b.includes('second'))
    assert.equal(sawSecond, false, 'draining 窗口内不得推进队列')

    // 超过 quietMs 后：队列应继续推进
    await sleep(80)
    assert.ok(
      chan.writtenBufs.some((b) => b.includes('second')),
      '排空后应写出后续命令'
    )
  } finally {
    client.close()
  }
})

test('D11：abort 时应同时解除 confirmPaused（设备若停在 [Y/N] 不留死局）', async () => {
  const { client } = await connectFake()
  try {
    const ac = new AbortController()
    const p = client.exec('delete x', { signal: ac.signal })
    p.catch(() => {})
    client.confirmPaused = true // 模拟设备此刻弹出 [Y/N] 把队列挂起
    ac.abort()
    await p
    assert.equal(client.isAwaitingConfirm, false, 'abort 必须解除挂起')
  } finally {
    client.close()
  }
})

// ———————————————————————— D12：空行回车分流 ————————————————————————

test('D12：程序命令执行中的空行回车只缓冲不直写 socket', async () => {
  const { client, chan } = await connectFake()
  try {
    const p = client.exec('display running')
    p.catch(() => {})
    const before = chan.writtenBufs.length
    const r = client.writeInteractive('\r')
    assert.equal(r.queued, true)
    assert.equal(chan.writtenBufs.length, before, '空行回车不得直写 socket（旧实现会写）')
  } finally {
    client.close()
  }
})

test('D12：停在 [Y/N] 时的空行回车走队列插队应答（解除挂起、写入回车）', async () => {
  const { client, chan } = await connectFake()
  try {
    client.confirmPaused = true
    const r = client.writeInteractive('\r')
    assert.equal(r.accepted, true)
    assert.equal(client.isAwaitingConfirm, false, '回车应解除挂起')
    const last = chan.writtenBufs[chan.writtenBufs.length - 1].toString()
    assert.ok(last.includes('\r\n'), '应答项应经 writeCommand 写出回车（而不是绕过队列直写）')
  } finally {
    client.close()
  }
})

// ———————————————————————— D13：多行粘贴顺序 ————————————————————————

test('D13：confirm 场景多行粘贴整体前插，粘贴顺序与执行顺序一致', async () => {
  const { client } = await connectFake()
  try {
    // 制造「队列里有待执行命令、active 为空」的状态（confirmPaused 挂起泵）
    client.confirmPaused = true
    const mk = () => {
      let res, rej
      const p = new Promise((r, j) => {
        res = r
        rej = j
      })
      p.catch(() => {})
      return { p, res, rej }
    }
    const x = mk()
    const y = mk()
    client.queue.push({
      id: 'x',
      kind: 'program',
      command: 'x',
      enqueuedAt: 0,
      timeoutMs: 1000,
      resolve: x.res,
      reject: x.rej
    })
    client.queue.push({
      id: 'y',
      kind: 'program',
      command: 'y',
      enqueuedAt: 0,
      timeoutMs: 1000,
      resolve: y.res,
      reject: y.rej
    })

    const r = client.writeInteractive('a\nb\n')
    assert.equal(r.accepted, true)
    // 旧的逐行 enqueue：'a' unshift 后 pump 立即置 active，'b' 排到队尾 → a,x,y,b 错序。
    // 修复后整体前插：a,b,x,y，且 'a' 被 pump 拉起为 active。
    assert.equal(client.active?.item?.command, 'a', '第一行应最先执行')
    assert.deepEqual(
      client.queue.map((i) => i.command),
      ['b', 'x', 'y'],
      '其余行应按粘贴顺序跟在后面'
    )
  } finally {
    client.close()
  }
})

test('D13：平时粘贴（非 confirm）追加到队尾，行序保持', async () => {
  const { client } = await connectFake()
  try {
    client.queue = []
    client.writeInteractive('a\nb\n')
    assert.equal(client.active?.item?.command, 'a')
    assert.deepEqual(client.queue.map((i) => i.command), ['b'])
  } finally {
    client.close()
  }
})
