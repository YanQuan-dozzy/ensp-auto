import type { TopologyRole } from '@shared/types'

/**
 * v2.33：拓扑角色标签（纯数据，零渲染依赖）。
 *
 * 为什么单独一个文件：`nodeSize.ts`（布局/走线共用的尺寸估算，被 eager 的 store
 * `dataActions` → `autoLayout` 链路引用）此前从 `TopoRender.tsx` 取 `ROLE_LABEL`，
 * 而 TopoRender 是 React Flow 渲染组件 —— 一条 `import` 把 @xyflow/react 整个拖进了
 * 首屏入口 chunk（约 1.7MB），即使拓扑页还没打开也要解析。
 * 标签是纯数据，放这里后渲染侧与纯函数侧都从这里取，互不牵连。
 */
export const ROLE_LABEL: Record<TopologyRole, string> = {
  router: '路由器',
  switch: '交换机',
  firewall: '防火墙',
  wlan: '无线局域网',
  server: '服务器',
  cloud: '云 / 其他设备',
  pc: '终端',
  unknown: '未知'
}
