import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TelnetClient } from '../.build/harness.mjs'

/**
 * 终端交互通道语义（2026-09-25）。
 *
 * 用户报的三个症状里有两个落在这里：
 * - 「用户不能在终端自行输入内容」：设备被代理占用时按键只落在主进程缓冲、不回显；
 * - 「回车键也不能正常发送出去」：直写分支把字符也累加进 interactiveLine，
 *   回车时整行又入队发一遍 → 设备收到 `disp` + `disp\r\n`。
 *
 * 修订后的语义：
 * - 空闲：逐字符直写，interactiveLine 保持为空（它只登记「设备还没收到的字符」）；
 * - 占用（[Y/N] 挂起 / 程序命令在跑 / 队列非空）：只缓冲，一个字节都不发；
 * - 回车：入队整行；若设备行缓冲已有用户直写的内容，只补一个回车，绝不重发整行。
 */

function fakeChannel() {
  const writtenBufs = []
  const subs = {}
  return {
    writtenBufs,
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
  chan.emit('<Huawei>')
  await p
  return { client, chan }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** 取第 base 条之后写出的全部字节（拼成字符串），避开握手/代理命令自身的写出 */
const sentSince = (chan, base) => chan.writtenBufs.slice(base).map((b) => b.toString()).join('')

test('空闲时逐字符直写，回车只补一个回车（不得把整行重复发一遍）', async () => {
  const { client, chan } = await connectFake()
  try {
    const base = chan.writtenBufs.length
    for (const ch of 'disp') {
      assert.equal(client.writeInteractive(ch).queued, false, '空闲时应直写而非入队')
    }
    assert.equal(sentSince(chan, base), 'disp')

    assert.equal(client.writeInteractive('\r').queued, false, '空闲时回车直接提交，界面不显示排队提示')
    await sleep(10)
    // 旧实现这里是 'disp' + 'disp\r\n'（命令被发两遍）
    assert.equal(sentSince(chan, base), 'disp\r\n', '已直写的整行不得再次下发')
  } finally {
    client.close()
  }
})

test('空闲回车也会走一次队列判定（writeCommand 写出回车，设备弹 [Y/N] 才能被挂起）', async () => {
  const { client, chan } = await connectFake()
  try {
    const base = chan.writtenBufs.length
    client.writeInteractive('\r')
    await sleep(10)
    assert.equal(sentSince(chan, base), '\r\n')
    assert.equal(client.queueLength <= 1, true, '回车作为一条队列项出现（已开始执行）')
  } finally {
    client.close()
  }
})

test('粘贴未以回车结束时，末行保留为可编辑输入，不提前执行', async () => {
  const { client, chan } = await connectFake()
  try {
    const base = chan.writtenBufs.length
    client.writeInteractive('display clock\r\nsysna')
    assert.equal(client.queue.length, 0)
    client.writeInteractive('me Demo')
    assert.equal(sentSince(chan, base), 'display clock\r\n')
    chan.emit('12:00\r\n<Huawei>')
    await sleep(10)
    assert.equal(sentSince(chan, base), 'display clock\r\nsysname Demo')
    assert.equal((await client.exec('display clock')).errorCode, 'BUSY')
    client.writeInteractive('\r')
    assert.equal(sentSince(chan, base), 'display clock\r\nsysname Demo\r\n')
  } finally { client.close() }
})

test('已有直写行后粘贴先回车的多行文本，不能将第二行拼接到第一行', async () => {
  const { client, chan } = await connectFake()
  try {
    const base = chan.writtenBufs.length
    client.writeInteractive('display clock')
    client.writeInteractive('\r\ndisplay version\r\n')
    assert.equal(sentSince(chan, base), 'display clock\r\n')
    assert.deepEqual(client.queue.map(i => i.command), ['display version'])
  } finally { client.close() }
})

test('长粘贴超过队列剩余容量时整批拒绝，原来的输入与挂起状态不变', async () => {
  const { client, chan } = await connectFake()
  try {
    const base = chan.writtenBufs.length
    client.confirmPaused = true
    client.writeInteractive('n')
    const rejected = client.writeInteractive('\r' + 'display clock\r'.repeat(100))
    assert.equal(rejected.accepted, false)
    assert.match(rejected.error, /队列/)
    assert.equal(client.queueLength, 0)
    assert.equal(client.isAwaitingConfirm, true)
    assert.equal(sentSince(chan, base), '')
    client.writeInteractive('\r')
    assert.equal(sentSince(chan, base), 'n\r\n')
  } finally { client.close() }
})

test('密码提示期间不要求渲染层本地回显，忙碌期退格按字符删除', async () => {
  const { client, chan } = await connectFake()
  try {
    client.confirmPaused = true
    client.confirmPromptText = 'Password:'
    const base = chan.writtenBufs.length
    assert.equal(client.writeInteractive('ab').suppressEcho, true)
    client.writeInteractive('\x7f')
    client.writeInteractive('c\r')
    assert.equal(sentSince(chan, base), 'ac\r\n')
  } finally { client.close() }
})

test('空闲粘贴多行：逐行入队且顺序保持（不得整段直写）', async () => {
  const { client, chan } = await connectFake()
  try {
    const r = client.writeInteractive('a\r\nb\r\n')
    assert.equal(r.queued, false)
    assert.equal(client.active?.item?.command, 'a')
    assert.deepEqual(
      client.queue.map((i) => i.command),
      ['b']
    )
  } finally {
    client.close()
  }
})

test('占用期按键只缓冲：不向设备直写任何字节，回车把整行作为一条命令入队', async () => {
  const { client, chan } = await connectFake()
  try {
    const p = client.exec('display current-configuration')
    p.catch(() => {})
    const base = chan.writtenBufs.length

    for (const ch of 'sys') {
      assert.equal(client.writeInteractive(ch).queued, true, '占用期按键应为「已暂存」')
    }
    assert.equal(sentSince(chan, base), '', '占用期不得向设备直写任何字节')

    assert.equal(client.writeInteractive('\r').queued, true)
    assert.equal(sentSince(chan, base), '', '整行应排队，而不是立即下发')
    assert.equal(client.queue.length, 1)
    assert.equal(client.queue[0].command, 'sys', '缓存内容应作为一条命令入队，且不得重复整行')
  } finally {
    client.close()
  }
})

test('占用结束、队列跑空后补发积压字符（不得压死在本地）', async () => {
  const { client, chan } = await connectFake()
  try {
    const p = client.exec('display clock')
    p.catch(() => {})
    const base = chan.writtenBufs.length

    client.writeInteractive('d')
    client.writeInteractive('i')
    assert.equal(sentSince(chan, base), '', '占用期不得直写')

    chan.emit('\r\n12:00:00\r\n<Huawei>') // 设备执行完，回到提示符
    await p
    assert.equal(sentSince(chan, base), 'di', '占用结束后应补发积压字符')
  } finally {
    client.close()
  }
})

test('积压字符在下次直写前先补发（顺序：缓冲内容 → 本次按键）', async () => {
  const { client, chan } = await connectFake()
  try {
    const p = client.exec('display clock')
    p.catch(() => {})
    client.writeInteractive('a') // 占用期 → 进缓冲
    const base = chan.writtenBufs.length

    // 模拟「占用已解除但没经过 resolveActive」的边界（挂起被 abort 解除、队列已清空）
    client.active = null
    client.queue = []
    client.writeInteractive('b')

    assert.equal(sentSince(chan, base), 'ab', '必须先补发 a 再写 b，否则设备上的顺序错乱')
  } finally {
    client.close()
  }
})

test('占用期空行回车放回缓冲，占用结束后补发', async () => {
  const { client, chan } = await connectFake()
  try {
    const p = client.exec('display clock')
    p.catch(() => {})
    const base = chan.writtenBufs.length

    assert.equal(client.writeInteractive('\r').queued, true)
    assert.equal(sentSince(chan, base), '', '占用期不得直写回车')

    chan.emit('12:00:00\r\n<Huawei>')
    await p
    assert.equal(sentSince(chan, base), '\r', '占用结束后补发这次回车')
  } finally {
    client.close()
  }
})

test('设备行缓冲已有直写内容时拒绝代理插入，手动补完只发送一次，回车后恢复调度', async () => {
  const { client, chan } = await connectFake()
  try {
    const base = chan.writtenBufs.length
    client.writeInteractive('disp')
    const busy = await client.exec('display clock')
    assert.equal(busy.errorCode, 'BUSY')
    assert.equal(sentSince(chan, base), 'disp')
    client.writeInteractive('lay ip int')
    client.writeInteractive('\r')
    assert.equal(sentSince(chan, base), 'display ip int\r\n')
    chan.emit('done\r\n<Huawei>')
    const next = client.exec('display clock')
    assert.equal(sentSince(chan, base), 'display ip int\r\ndisplay clock\r\n')
    chan.emit('12:00:00\r\n<Huawei>')
    assert.equal((await next).ok, true)
  } finally {
    client.close()
  }
})

test('停 [Y/N] 时空行回车仍走队列插队应答（D12 回归）', async () => {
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
