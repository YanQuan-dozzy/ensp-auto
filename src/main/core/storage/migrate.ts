import fs from 'node:fs'
import path from 'node:path'
import { validateUserDataTarget } from './usage'

/**
 * 数据目录迁移（纯 Node，不依赖 Electron）。
 *
 * 从 bootstrap.ts 里单独拆出来，是为了能在测试里直接验证「不覆盖既有文件 +
 * 回传冲突清单」这条语义 —— bootstrap.ts 顶部 import 了 electron，
 * 一旦被测试 harness 引入就会把 Electron 拖进来。
 *
 * T4.4：改成异步 + 分片。用户数据目录可以是几百 MB，同步递归拷贝会把主进程
 * 冻住几十秒（窗口无响应、进度条不动），所以：
 * - 先异步枚举出待拷贝清单（拿到 total，进度才有分母）；
 * - 逐文件 `await` 拷贝，并且每 N 个让出一次事件循环（主进程还能响应 IPC）；
 * - 通过 onProgress 回报进度，由上层转成界面事件。
 */

/** 迁移时跳过的目录名：Chromium 的缓存/会话存储，迁过去只会白占空间 */
export const EXCLUDED_NAMES = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnWebGPUCache',
  'DawnGraphiteCache',
  'GrShaderCache',
  'ShaderCache',
  'blob_storage',
  'Session Storage',
  'Network',
  'storage-bootstrap.json'
])

export interface MigrateResult {
  files: number
  bytes: number
  /**
   * 目标目录里已存在同名文件而**跳过**的项（相对路径）。
   *
   * 决策 D4=B：迁移绝不覆盖目标目录里已有的文件（D4=A 的「直接终止」会把
   * 已经拷了一半的状态留给用户，更难收拾）。跳过项必须回传给界面，
   * 否则「迁完了但少了几个文件」是无声的。
   */
  conflicts: string[]
  /** 因权限 / 文件被占用等原因复制失败的项（相对路径） */
  failed: string[]
}

export interface MigrateProgress {
  /** 已处理（含跳过/失败）的文件数 */
  done: number
  /** 待处理总数（枚举阶段得出） */
  total: number
  /** 已拷贝字节数 */
  bytes: number
  /** 当前处理的相对路径 */
  current: string
}

export interface MigrateOptions {
  onProgress?: (p: MigrateProgress) => void
  /** 每处理多少个文件让出一次事件循环，默认 25 */
  yieldEvery?: number
}

/** 让出一次事件循环，让主进程继续处理 IPC / 界面事件 */
const yieldToLoop = (): Promise<void> => new Promise((r) => setImmediate(r))

/**
 * 异步枚举待拷贝文件（相对路径），只在根目录跳过 Chromium 缓存等排除项。
 *
 * `skipped` 收非常规项（符号链接 / FIFO / socket 等）：它们不会被复制，
 * 但必须回传给调用方 —— 见 MigrateResult 里「跳过项必须回传」的纪律（N43）。
 */
async function collectFiles(srcDir: string): Promise<{ rels: string[]; skipped: string[] }> {
  const rels: string[] = []
  const skipped: string[] = []

  const walk = async (current: string): Promise<void> => {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true })
    } catch {
      skipped.push(path.relative(srcDir, current) || '.')
      return
    }
    for (const ent of entries) {
      if (current === srcDir && EXCLUDED_NAMES.has(ent.name)) continue
      const full = path.join(current, ent.name)
      if (ent.isSymbolicLink()) {
        // N43：软链一律不跟随。旧实现只处理 isDirectory/isFile，软链被**静默**跳过
        //（既不复制也不回传）→ 用户看到「迁移完成但少了几个文件」。而且一旦跟随目录软链，
        // 成环时还会无限递归。这里计入 skipped → 由上层并入 failed。
        skipped.push(path.relative(srcDir, full))
      } else if (ent.isDirectory()) {
        await walk(full)
      } else if (ent.isFile()) {
        rels.push(path.relative(srcDir, full))
      } else {
        // FIFO / socket 等非常规项：同样不复制，但同样要回传
        skipped.push(path.relative(srcDir, full))
      }
    }
  }

  await walk(srcDir)
  return { rels, skipped }
}

/** 逐层检查目标子目录，避免通过已存在的 junction / 软链接把文件复制到目录外。 */
async function ensureParent(root: string, rel: string): Promise<void> {
  let current = root
  for (const part of rel.split(path.sep).slice(0, -1)) {
    current = path.join(current, part)
    try {
      const st = await fs.promises.lstat(current)
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('目标子目录无效')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      await fs.promises.mkdir(current)
    }
  }
}

export async function migrateDirectory(
  srcDir: string,
  destDir: string,
  opts: MigrateOptions = {}
): Promise<MigrateResult> {
  const conflicts: string[] = []
  const failed: string[] = []
  let files = 0
  let bytes = 0

  if (!path.relative(srcDir, destDir)) return { files: 0, bytes: 0, conflicts, failed }
  const target = validateUserDataTarget(destDir, srcDir)
  const resolvedSrc = await fs.promises.realpath(srcDir)
  await fs.promises.mkdir(target, { recursive: true })
  const resolvedDest = validateUserDataTarget(await fs.promises.realpath(target), resolvedSrc)
  const { rels, skipped } = await collectFiles(resolvedSrc)
  // N43：非常规项（软链等）不复制，但要出现在结果里，界面才能如实告诉用户「哪些没迁」
  for (const rel of skipped) failed.push(rel)
  const total = rels.length
  const yieldEvery = Math.max(1, opts.yieldEvery ?? 25)

  for (let i = 0; i < rels.length; i++) {
    const rel = rels[i]!
    const srcPath = path.join(resolvedSrc, rel)
    const destPath = path.join(resolvedDest, rel)
    try {
      await ensureParent(resolvedDest, rel)
      // 枚举后到复制前文件可能被替换，重新核对源文件类型和路径。
      const real = await fs.promises.realpath(srcPath)
      if (path.relative(srcPath, real) || !(await fs.promises.lstat(srcPath)).isFile()) {
        throw new Error('源文件已变化')
      }
      // COPYFILE_EXCL：目标已存在同名文件时抛 EEXIST，绝不覆盖（决策 D4=B）
      await fs.promises.copyFile(srcPath, destPath, fs.constants.COPYFILE_EXCL)
      const st = await fs.promises.stat(destPath)
      bytes += st.size
      files += 1
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') conflicts.push(rel)
      else failed.push(rel)
    }

    opts.onProgress?.({ done: i + 1, total, bytes, current: rel })
    // 分片：每 yieldEvery 个文件让出一次，避免长时间独占事件循环
    if ((i + 1) % yieldEvery === 0) await yieldToLoop()
  }

  await yieldToLoop()
  return { files, bytes, conflicts, failed }
}
