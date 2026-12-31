import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

const plugins = [remarkGfm]

/** 首次展示完整正文时再加载 Markdown 解析器及 GFM 插件。 */
export default function FormattedMarkdown({ text }: { text: string }) {
  return <ReactMarkdown remarkPlugins={plugins}>{text}</ReactMarkdown>
}
