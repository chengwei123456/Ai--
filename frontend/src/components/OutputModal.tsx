import { useEffect, useMemo, useState } from 'react'
import { Check, Clipboard, X } from 'lucide-react'

type OutputModalProps = {
  open: boolean
  nodeTitle: string
  status: string | null | undefined
  input?: unknown
  output?: unknown
  error?: unknown
  onClose: () => void
}

const statusLabels: Record<string, string> = {
  idle: '未运行',
  running: '运行中',
  waiting: '等待中',
  success: '已完成',
  completed: '已完成',
  failed: '执行失败',
  rejected: '已驳回',
}

function formatJson(value: unknown) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export default function OutputModal({ open, nodeTitle, status, input, output, error, onClose }: OutputModalProps) {
  const [copied, setCopied] = useState(false)
  const outputText = useMemo(() => formatJson(output), [output])
  const inputText = useMemo(() => formatJson(input), [input])
  const errorText = useMemo(() => formatJson(error), [error])
  const normalizedStatus = status || 'idle'

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose, open])

  if (!open) return null

  const copyOutput = async () => {
    if (!outputText) return
    try {
      await navigator.clipboard.writeText(outputText)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }

  return <div className="node-output-backdrop" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose()
  }}>
    <section className="node-output-modal" role="dialog" aria-modal="true" aria-labelledby="node-output-title">
      <header className="node-output-header">
        <div className="node-output-heading">
          <span className="node-output-kicker">节点输出</span>
          <h2 id="node-output-title">{nodeTitle}</h2>
        </div>
        <div className="node-output-actions">
          <button className="icon-button" type="button" title="复制输出" aria-label="复制输出" onClick={() => void copyOutput()} disabled={!outputText}>
            {copied ? <Check size={15} /> : <Clipboard size={15} />}
          </button>
          <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={onClose}><X size={16} /></button>
        </div>
      </header>
      <div className="node-output-meta">
        <span className={`node-output-status is-${normalizedStatus}`}><i />{statusLabels[normalizedStatus] ?? normalizedStatus}</span>
      </div>
      <div className="node-output-body">
        <section className="node-output-section">
          <div className="node-output-section-heading"><b>模型输出</b>{normalizedStatus === 'running' && <small>模型返回后会自动更新</small>}</div>
          {outputText
            ? <pre className="node-output-code">{outputText}</pre>
            : <div className="node-output-empty">{normalizedStatus === 'running' ? '正在等待模型输出…' : '该节点还没有输出结果'}</div>}
        </section>
        <section className="node-output-section">
          <div className="node-output-section-heading"><b>节点输入</b></div>
          {inputText ? <details className="node-output-details"><summary>查看本次输入</summary><pre className="node-output-code">{inputText}</pre></details> : <div className="node-output-empty compact">暂无输入数据</div>}
        </section>
        {errorText && <section className="node-output-section is-error">
          <div className="node-output-section-heading"><b>错误信息</b></div>
          <pre className="node-output-code">{errorText}</pre>
        </section>}
      </div>
    </section>
  </div>
}
