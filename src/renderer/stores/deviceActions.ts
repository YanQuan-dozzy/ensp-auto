/**
 * 设备域 actions（T5.8 拆分 —— 自 app.ts 原样搬移，无行为变化）。
 */
import type { DeviceId } from '@shared/types'
import type { SshConnectInput, TerminalClosedPayload } from '@shared/api'
import type { AppState, SliceGet, SliceSet } from './appState'
import { nextId, sortDevices } from './storeUtil'

export function deviceActions(
  set: SliceSet,
  get: SliceGet
): Pick<
  AppState,
  | 'refreshDevices'
  | 'scan'
  | 'connect'
  | 'connectSsh'
  | 'connectAll'
  | 'clearScanError'
  | 'disconnect'
  | 'rename'
  | 'forgetDevice'
  | 'setActiveDevice'
  | 'setTab'
  | 'markTerminalClosed'
  | 'bumpTerminalQueue'
  | 'setConnectedIds'
> {
  let refreshSeq = 0
  // 连接成功仍要刷新设备，但只有用户最后选择的连接可以切换终端。
  let focusSeq = 0
  return {
    async refreshDevices() {
      const seq = ++refreshSeq
      const before = get().devices
      try {
        let devices = await window.api.device.list()
        if (seq !== refreshSeq) return
        // 拉取期间到达的连接、断开或型号探测事件优先，其余设备仍取完整列表。
        const current = get().devices
        if (current !== before) {
          const old = new Map(before.map((d) => [d.id, d]))
          const merged = new Map(devices.map((d) => [d.id, d]))
          for (const d of current) if (d !== old.get(d.id)) merged.set(d.id, d)
          devices = [...merged.values()]
        }
        const sorted = sortDevices(devices)
        set({ devices: sorted, connectedIds: sorted.filter((d) => d.connected).map((d) => d.id) })
      } catch (e) {
        if (seq === refreshSeq) {
          set({ scanError: `刷新设备列表失败：${e instanceof Error ? e.message : String(e)}` })
        }
      }
    },

    async scan() {
      if (get().scanning) return
      const { settings } = get()
      set({ scanning: true, scanError: null, scanProgress: { scanned: 0, total: 0, found: 0, done: false } })
      try {
        await window.api.device.scan(settings.scanStart, settings.scanEnd)
        await get().refreshDevices()
      } catch (e) {
        set({ scanError: e instanceof Error ? e.message : String(e), scanProgress: null })
      } finally {
        set({ scanning: false })
      }
    },

    async connect(port) {
      const focus = ++focusSeq
      try {
        const d = await window.api.device.connect(port)
        if (focus === focusSeq) set({ activeDeviceId: d.id, activeTab: 'terminal' })
        await get().refreshDevices()
      } catch (e) {
        set({ scanError: e instanceof Error ? e.message : String(e) })
      }
    },

    /**
     * v2.21：只清提示，不重试任何操作。
     * 扫描 / 连接的失败提示会一直挂在设备列表上方，看完即弃；用户点别处时收掉。
     */
    clearScanError() {
      set({ scanError: null })
    },

    /** v2.0：SSH 连接（已存凭据或直接填主机与认证）；成功后聚焦到终端。错误上抛由调用方展示 */
    async connectSsh(input: SshConnectInput) {
      const focus = ++focusSeq
      const d = await window.api.device.ssh.connect(input)
      if (focus === focusSeq) set({ activeDeviceId: d.id, activeTab: 'terminal' })
      await get().refreshDevices()
    },

    async connectAll() {
      // SSH 设备不能按端口批量连（凭据在用户保存的连接里），只批量 telnet
      const targets = get().devices.filter((d) => !d.connected && d.transport !== 'ssh')
      if (targets.length === 0 || get().connectAllProgress) return
      const focus = focusSeq
      const total = targets.length
      let cursor = 0
      set({ connectAllProgress: { total, done: 0, ok: 0 } })
      let done = 0
      let ok = 0
      const failures: string[] = []
      const worker = async (): Promise<void> => {
        for (;;) {
          const d = targets[cursor++]
          if (!d) return
          try {
            await window.api.device.connect(d.port, d.name)
            ok++
            // 有连接成功且当前没有激活设备时，自动聚焦到第一个成功的设备
            if (focus === focusSeq && get().activeDeviceId === null) set({ activeDeviceId: d.id })
          } catch (e) {
            failures.push(`:${d.port}（${e instanceof Error ? e.message : String(e)}）`)
          }
          done++
          set({ connectAllProgress: { total, done, ok } })
        }
      }
      // 小并发池，避免几十台设备同时握手；同一端口不会并发（targets 已按设备去重）
      try {
        await Promise.all(Array.from({ length: Math.min(4, total) }, worker))
        await get().refreshDevices()
      } finally {
        set({ connectAllProgress: null })
      }
      if (failures.length > 0) {
        set({ scanError: `一键连接完成：成功 ${ok}/${total}，失败 ${failures.length}${failures[0]}` })
      }
    },

    async disconnect(deviceId: DeviceId) {
      await window.api.device.disconnect(deviceId)
      const remaining = get().devices.filter((d) => d.id !== deviceId && d.connected)
      set((s) => ({
        activeDeviceId: s.activeDeviceId === deviceId ? (remaining[0]?.id ?? null) : s.activeDeviceId
      }))
      await get().refreshDevices()
    },

    async rename(deviceId: DeviceId, name: string) {
      await window.api.device.rename(deviceId, name)
      await get().refreshDevices()
    },

    async forgetDevice(deviceId: DeviceId) {
      await window.api.device.forget(deviceId)
      set((s) => ({
        activeDeviceId: s.activeDeviceId === deviceId ? null : s.activeDeviceId,
        connectedIds: s.connectedIds.filter((id) => id !== deviceId)
      }))
      await get().refreshDevices()
    },

    setActiveDevice(deviceId: DeviceId | null) {
      ++focusSeq
      set({ activeDeviceId: deviceId })
    },

    setTab(tab) {
      ++focusSeq
      set({ activeTab: tab })
    },

    markTerminalClosed({ deviceId, reason }: TerminalClosedPayload) {
      set((s) => {
        // v1.8：提示里用设备名而非 deviceId（形如 127.0.0.1:2000），更可读
        const dev = s.devices.find((d) => d.id === deviceId)
        const label = dev?.name ?? deviceId
        return {
          connectedIds: s.connectedIds.filter((id) => id !== deviceId),
          messages: [
            ...s.messages,
            { kind: 'system', id: nextId(), text: `设备 ${label} 连接已断开：${reason}`, tone: 'error' }
          ]
        }
      })
      void get().refreshDevices()
    },

    bumpTerminalQueue(n: number) {
      set({ terminalQueueHint: n })
    },

    setConnectedIds(ids: string[]) {
      set({ connectedIds: ids })
    }
  }
}
