import { AlertCircle, Check, CheckCircle2, Clock3, Play, SquareTerminal } from 'lucide-react'
import type { RunEvent } from '../types/workflow'

type RunPanelProps = {
  running: boolean
  runCount: number
  events: RunEvent[]
  onRun: () => void
  onClear: () => void
}

export function RunPanel({ running, runCount, events, onRun, onClear }: RunPanelProps) {
  return <div className="run-panel">
    <div className="run-summary">
      <div className="run-summary-top"><span className="run-number">RUN #{String(runCount).padStart(4, '0')}</span><span className={`run-state ${running ? 'is-running' : 'is-ready'}`}><i />{running ? '进行中' : events.length ? '已完成' : '等待运行'}</span></div>
      <h3>多 AI 研发工作流</h3>
      <p>失败后返工，并将浏览器证据传递给开发角色。</p>
      <div className="run-stats"><span><Clock3 size={13} />{events.length ? '4.8 秒' : '--'}</span><span><CheckCircle2 size={13} />{events.length ? '11 步' : '0 步'}</span></div>
    </div>
    <div className="run-log-heading"><span>执行事件</span><button onClick={onClear}>清空</button></div>
    {events.length === 0 ? <div className="empty-run"><SquareTerminal size={21} /><span>暂无运行记录</span><button className="button button-run" onClick={onRun}><Play size={13} fill="currentColor" />运行前端演示</button></div> : <div className="event-list">{events.map((event) => <div className={`run-event ${event.tone}`} key={event.id}>
      <span className="event-marker">{event.tone === 'success' ? <Check size={12} /> : event.tone === 'warning' ? <AlertCircle size={12} /> : <span />}</span>
      <div className="event-copy"><div><b>{event.title}</b><time>{event.time}</time></div><p>{event.detail}</p></div>
    </div>)}</div>}
    <div className="simulation-note"><AlertCircle size={13} /><span>前端演示数据，不代表真实模型调用或后端执行结果。</span></div>
  </div>
}
