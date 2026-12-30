/**
 * v2.33：渲染层启动性能护栏（项目级优化）。
 *
 * 守两条会直接让首屏体积回涨到 MB 级的不变量：
 *  1. 重面板（拓扑 / 终端 / 轨迹 / 变更 / 技能 / 设置）必须走动态 import，
 *     不能在 App.tsx 里静态 import（静态 import 会把依赖全部并入入口 chunk，
 *     并且启动时就把隐藏面板挂载起来发 IPC）；
 *  2. 纯布局模块（被 eager 的 store 链路引用）不得依赖 React Flow / React 渲染模块，
 *     否则 @xyflow/react 会被拖进入口 chunk（v2.33 修复前正是这条路径）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

test('App.tsx：重面板必须是 lazy 动态 import，不得静态引入', () => {
  const app = read('src/renderer/App.tsx')
  const heavy = [
    'features/topology/TopologyCanvas',
    'features/terminal/TerminalPane',
    'features/trace/TracePanel',
    'features/changes/ChangeTimeline',
    'features/skills/SkillsPanel',
    'features/settings/SettingsDialog'
  ]
  for (const mod of heavy) {
    const staticImport = new RegExp(`^import\\s+[^\\n]*from\\s+['"]@/${mod.replace('/', '\\/')}['"]`, 'm')
    assert.equal(staticImport.test(app), false, `${mod} 不应被静态 import（会拖进入口 chunk）`)
    assert.ok(
      app.includes(`import('@/${mod}')`),
      `${mod} 应通过 import('@/${mod}') 动态加载`
    )
  }
})

test('纯布局模块不依赖 React / React Flow（防止 @xyflow/react 被拖进入口 chunk）', () => {
  const pure = [
    'src/renderer/features/topology/nodeSize.ts',
    'src/renderer/features/topology/layoutGrid.ts',
    'src/renderer/features/topology/autoLayout.ts',
    'src/renderer/features/topology/autoLayoutModule.ts',
    'src/renderer/features/topology/topologyLabels.ts'
  ]
  for (const rel of pure) {
    const src = read(rel)
    assert.equal(/from\s+['"]@xyflow\/react['"]/.test(src), false, `${rel} 不应 import @xyflow/react`)
    assert.equal(/from\s+['"]react['"]/.test(src), false, `${rel} 不应 import react`)
    assert.equal(/from\s+['"]\.\/TopoRender['"]/.test(src), false, `${rel} 不应 import TopoRender`)
  }
  // ROLE_LABEL 单一事实源在纯模块里；TopoRender 只做再出口
  assert.ok(read('src/renderer/features/topology/topologyLabels.ts').includes('export const ROLE_LABEL'))
  assert.ok(read('src/renderer/features/topology/nodeSize.ts').includes("from './topologyLabels'"))
})

test('渲染入口包裹 ErrorBoundary（白屏兜底）', () => {
  const main = read('src/renderer/main.tsx')
  assert.ok(main.includes("import { ErrorBoundary } from './components/ErrorBoundary'"))
  assert.ok(main.includes('<ErrorBoundary>'))
  assert.ok(main.includes('</ErrorBoundary>'))
})
