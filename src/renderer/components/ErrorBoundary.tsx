import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/**
 * v2.33：最外层错误边界（项目级稳定性优化）。
 *
 * 之前渲染层没有任何 error boundary：任一组件 render/effect 抛错，React 会卸载整棵树，
 * 用户只看到一块白屏且没有任何提示（主进程与设备连接其实都还活着）。
 * 现在兜底展示错误信息，并提供「重试」（重新挂载子树）与「重新加载」（重载页面）两个出口；
 * 同时它也会接住 React.lazy 动态 import 失败（例如升级后旧 chunk 被替换）。
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // 保留到控制台便于排查；渲染层不再依赖 DevTools 才能看到错误
    console.error('[renderer] 未捕获的界面错误', error, info.componentStack)
  }

  private retry = (): void => {
    this.setState({ error: null })
  }

  private reload = (): void => {
    window.location.reload()
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className="startup-error" role="alert">
        <div className="startup-error-title">界面出现错误</div>
        <div className="startup-error-msg">{error.message || String(error)}</div>
        <div className="startup-error-hint">
          可以点击「重试」重新渲染当前界面；若反复出现（例如页面模块加载失败），点击「重新加载」重启界面。
          设备连接与后台任务不受界面错误影响。
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn primary" onClick={this.retry}>
            重试
          </button>
          <button className="btn" onClick={this.reload}>
            重新加载
          </button>
        </div>
      </div>
    )
  }
}
