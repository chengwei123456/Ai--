import { useState } from 'react'
import { AlertCircle, Check, CheckCircle2, Clock3, FileCode2, Play, ShieldCheck, Square, SquareTerminal } from 'lucide-react'
import type { ApprovalRequest, RunStatus } from '../lib/api'
import type { RunEvent } from '../types/workflow'

type RunPanelProps = {
  runId: string | null
  status: RunStatus | null
  elapsedSeconds: number
  running: boolean
  requirement: string
  approval: ApprovalRequest | null
  decisionBusy: boolean
  events: RunEvent[]
  onRequirementChange: (value: string) => void
  onRun: () => void
  onCancel: () => void
  onDecision: (decision: 'approve' | 'reject', criteria: string[]) => void
}

const statusLabels: Record<RunStatus, string> = {
  queued: '排队中', running: '进行中', waiting_approval: '等待审批', completed: '已完成',
  manual: '需要人工处理', rejected: '已驳回', cancelled: '已取消', failed: '执行失败', interrupted: '已中断',
}

export function RunPanel({
  runId,
  status,
  elapsedSeconds,
  running,
  requirement,
  approval,
  decisionBusy,
  events,
  onRequirementChange,
  onRun,
  onCancel,
  onDecision,
}: RunPanelProps) {
  const [criteriaEdit, setCriteriaEdit] = useState<{ nodeId: string; value: string } | null>(null)
  const projectChanges = approval?.spec?.project_changes ?? []
  const criteriaText = approval && criteriaEdit?.nodeId === approval.node_id
    ? criteriaEdit.value
    : approval?.spec?.acceptance_criteria?.join('\n') ?? ''
  const completedSteps = events.filter((event) => event.type === 'node.completed').length
  const criteria = criteriaText.split('\n').map((item) => item.trim()).filter(Boolean)
  const stateLabel = status ? statusLabels[status] : '等待运行'

  return <div className="run-panel">
    <div className="run-summary">
      <div className="run-summary-top">
        <span className="run-number">{runId ? `RUN ${runId.slice(0, 8).toUpperCase()}` : '尚无运行记录'}</span>
        <span className={`run-state ${running ? 'is-running' : status === 'completed' ? 'is-ready' : ''}`}><i />{stateLabel}</span>
      </div>
      <h3>多 AI 协作工作流</h3>
      <p>后端执行工作流；Agent 使用服务端配置的模型模式，默认是模拟模型。</p>
      <div className="run-stats"><span><Clock3 size={13} />{runId ? `${elapsedSeconds} 秒` : '--'}</span><span><CheckCircle2 size={13} />{completedSteps} 步</span></div>
    </div>

    {!running && <div className="run-requirement">
      <label htmlFor="run-requirement">本次需求</label>
      <textarea id="run-requirement" value={requirement} onChange={(event) => onRequirementChange(event.target.value)} rows={3} />
      <button className="button button-run" onClick={onRun} disabled={!requirement.trim()}><Play size={13} fill="currentColor" />运行工作流</button>
    </div>}

    {running && <div className="run-active-actions"><span><i />后端任务正在运行</span><button className="button button-stop" onClick={onCancel}><Square size={11} fill="currentColor" />取消</button></div>}

    {approval && <section className="approval-box">
      <div className="approval-title"><ShieldCheck size={15} /><b>等待人工审批</b></div>
      {approval.spec?.summary && <p>{approval.spec.summary}</p>}
      {projectChanges.length > 0 && <div className="approval-project-changes">
        {projectChanges.map((change) => <details className="approval-project-change" key={change.path}>
          <summary><FileCode2 size={13} /><span>{change.path}</span><small>{change.is_new ? '新建' : '修改'}</small></summary>
          <pre>{(change.diff || '(文件内容没有变化)').split(/(?<=\n)/).map((line, index) => <span className={line.startsWith('+') && !line.startsWith('+++') ? 'diff-added' : line.startsWith('-') && !line.startsWith('---') ? 'diff-removed' : line.startsWith('@@') ? 'diff-hunk' : ''} key={`${index}-${line.slice(0, 12)}`}>{line}</span>)}</pre>
        </details>)}
      </div>}
      {approval.spec && !approval.spec.summary && projectChanges.length === 0 && <pre className="approval-input">{JSON.stringify(approval.spec, null, 2)}</pre>}
      <label htmlFor="approval-criteria">补充信息（每行一项，可留空）</label>
      <textarea id="approval-criteria" rows={5} value={criteriaText} onChange={(event) => setCriteriaEdit({ nodeId: approval.node_id, value: event.target.value })} />
      <div className="approval-actions">
        <button className="button button-quiet-light" onClick={() => onDecision('reject', criteria)} disabled={decisionBusy}>驳回</button>
        <button className="button button-run" onClick={() => onDecision('approve', criteria)} disabled={decisionBusy || Boolean(approval.spec?.acceptance_criteria && criteria.length === 0)}><Check size={13} />{decisionBusy ? '处理中' : projectChanges.length ? `写回全部 ${projectChanges.length} 个文件并继续` : '通过并继续'}</button>
      </div>
    </section>}

    <div className="run-log-heading"><span>执行事件</span><span>{events.length} 条</span></div>
    {events.length === 0
      ? <div className="empty-run"><SquareTerminal size={21} /><span>{runId ? '等待后端事件…' : '暂无运行记录'}</span>{!running && !runId && <button className="button button-run" onClick={onRun} disabled={!requirement.trim()}><Play size={13} fill="currentColor" />开始运行</button>}</div>
      : <div className="event-list">{events.map((event) => <div className={`run-event ${event.tone}`} key={event.id}>
        <span className="event-marker">{event.tone === 'success' ? <Check size={12} /> : event.tone === 'warning' ? <AlertCircle size={12} /> : <span />}</span>
        <div className="event-copy"><div><b>{event.title}</b><time>{event.time}</time></div><p>{event.detail}</p>
          {(event.input !== undefined || event.output !== undefined || event.error !== undefined) && <details className="event-inspect">
            <summary>查看节点数据</summary>
            {event.input !== undefined && <section><b>输入</b><pre>{JSON.stringify(event.input, null, 2)}</pre></section>}
            {event.output !== undefined && <section><b>输出</b><pre>{JSON.stringify(event.output, null, 2)}</pre></section>}
            {event.error !== undefined && <section><b>错误</b><pre>{JSON.stringify(event.error, null, 2)}</pre></section>}
          </details>}
        </div>
      </div>)}</div>}
  </div>
}
