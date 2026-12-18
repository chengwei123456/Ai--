import { ChevronDown, FileJson2, FlaskConical, History, MousePointer2, Plus, Sparkles, SquareTerminal, ArrowLeft, ArrowRight, CheckCircle2, Settings2, X } from 'lucide-react'
import type { Dispatch, SetStateAction } from 'react'
import { nodeMeta, roles } from '../lib/workflow'
import type { CanvasNode, NodeData, RunEvent } from '../types/workflow'
import type { ApprovalRequest, RunStatus, RunSummary } from '../lib/api'
import { RunPanel } from './RunPanel'

type NodeInspectorProps = {
  selected: CanvasNode | null
  activeTab: 'config' | 'runs'
  running: boolean
  runId: string | null
  runStatus: RunStatus | null
  elapsedSeconds: number
  requirement: string
  approval: ApprovalRequest | null
  decisionBusy: boolean
  events: RunEvent[]
  runs: RunSummary[]
  showHistory: boolean
  setActiveTab: (tab: 'config' | 'runs') => void
  setShowHistory: Dispatch<SetStateAction<boolean>>
  onDeleteSelected: () => void
  updateSelected: (patch: Partial<NodeData>) => void
  onRun: () => void
  onCancel: () => void
  onDecision: (decision: 'approve' | 'reject', criteria: string[]) => void
  onRequirementChange: (value: string) => void
  onSelectRun: (run: RunSummary) => void
  onExportJson: () => void
  onNotify: (message: string) => void
}

export function NodeInspector({
  selected,
  activeTab,
  running,
  runId,
  runStatus,
  elapsedSeconds,
  requirement,
  approval,
  decisionBusy,
  events,
  runs,
  showHistory,
  setActiveTab,
  setShowHistory,
  onDeleteSelected,
  updateSelected,
  onRun,
  onCancel,
  onDecision,
  onRequirementChange,
  onSelectRun,
  onExportJson,
  onNotify,
}: NodeInspectorProps) {
  const deleteSelected = () => {
    if (!selected) return
    onDeleteSelected()
  }

  return <aside className="inspector">
    <div className="inspector-tabs">
      <button className={activeTab === 'config' ? 'selected' : ''} onClick={() => setActiveTab('config')}><Settings2 size={14} />配置</button>
      <button className={activeTab === 'runs' ? 'selected' : ''} onClick={() => setActiveTab('runs')}><SquareTerminal size={14} />运行日志{events.length > 0 && <span className="tab-count">{events.length}</span>}</button>
      <button className="icon-button inspector-collapse" title="收起侧栏" onClick={() => onNotify('桌面版侧栏收起功能将在后续阶段接入。')}><X size={15} /></button>
    </div>
    {activeTab === 'config' ? <div className="inspector-content">
      {selected ? <>
        <div className="inspector-node-heading">
          <span className={`inspector-node-icon ${nodeMeta[selected.data.kind].tone}`}>{(() => { const Icon = nodeMeta[selected.data.kind].icon; return <Icon size={17} /> })()}</span>
          <div><small>{nodeMeta[selected.data.kind].category}</small><h2>{selected.data.title}</h2></div>
          <button className="icon-button" title="删除节点" onClick={deleteSelected}><X size={16} /></button>
        </div>
        <div className="inspector-description">{nodeMeta[selected.data.kind].description}</div>
        <div className="field-group"><label>节点名称</label><input className="field-input" value={selected.data.title} onChange={(event) => updateSelected({ title: event.target.value })} /></div>
        {selected.data.kind === 'agent' && <>
          <div className="field-group"><label>角色</label><div className="select-wrap"><select className="field-input" value={String(selected.data.role ?? 'developer')} onChange={(event) => updateSelected({ role: event.target.value, title: `${roles.find((role) => role.value === event.target.value)?.label ?? 'AI'} Agent` })}>{roles.map((role) => <option key={role.value} value={role.value}>{role.label} Agent</option>)}</select><ChevronDown size={14} /></div></div>
          <div className="field-group"><div className="field-label-row"><label>模型</label><button className="text-action" onClick={() => onNotify('模型服务由后端环境变量 AGENTCANVAS_AGENT_MODE、OPENAI_MODEL 配置')}>服务端配置</button></div><div className="model-select"><span className="model-orb"><Sparkles size={13} /></span><span><b>{selected.data.model_id === 'mock' ? '默认模型' : String(selected.data.model_id)}</b><small>由后端模型服务执行</small></span><ChevronDown size={14} /></div></div>
          <div className="field-group"><label>系统提示词</label><textarea className="field-input prompt-input" value={String(selected.data.prompt ?? '')} onChange={(event) => updateSelected({ prompt: event.target.value })} rows={5} /><small className="field-hint"><Sparkles size={12} />提示词会与上游节点输出一起传入</small></div>
          <div className="field-group"><label>输入来源</label><div className="input-source"><ArrowLeft size={13} /><span>上游节点输出</span><span className="source-count">2 个</span></div></div>
        </>}
        {selected.data.kind === 'retry' && <div className="field-group"><label>最大重试次数</label><div className="stepper"><button onClick={() => updateSelected({ max_retries: Math.max(0, Number(selected.data.max_retries ?? 2) - 1) })}>−</button><span>{selected.data.max_retries ?? 2}</span><button onClick={() => updateSelected({ max_retries: Math.min(5, Number(selected.data.max_retries ?? 2) + 1) })}>+</button></div><small className="field-hint">达到上限后转入人工处理</small></div>}
        {selected.data.kind === 'browser_test' && <div className="field-group"><label>测试用例</label><div className="test-suite"><div><FlaskConical size={14} /><span>交互回归用例</span><b>5</b></div><div><CheckCircle2 size={14} /><span>无障碍检查</span><b>3</b></div><button onClick={() => onNotify('测试用例编辑器将在后续阶段接入')}><Plus size={13} />管理测试用例</button></div></div>}
        {selected.data.kind === 'approval' && <div className="field-group"><label>审批策略</label><div className="select-wrap"><select className="field-input" defaultValue="required"><option value="required">必须人工确认</option><option value="optional">可跳过审批</option></select><ChevronDown size={14} /></div></div>}
        <div className="inspector-divider" />
        <div className="node-meta"><span>节点 ID</span><code>{selected.id.slice(0, 18)}</code></div>
        <div className="node-meta"><span>坐标</span><code>{Math.round(selected.position.x)}, {Math.round(selected.position.y)}</code></div>
      </> : <div className="no-selection"><MousePointer2 size={20} /><b>未选择节点</b><span>选择画布上的节点以查看和编辑配置。</span></div>}
    </div> : <RunPanel
      runId={runId}
      status={runStatus}
      elapsedSeconds={elapsedSeconds}
      running={running}
      requirement={requirement}
      approval={approval}
      decisionBusy={decisionBusy}
      events={events}
      onRequirementChange={onRequirementChange}
      onRun={onRun}
      onCancel={onCancel}
      onDecision={onDecision}
    />}
    <div className="inspector-bottom">
      <button onClick={() => setShowHistory((value) => !value)}><History size={14} />最近运行<span>{runs.length}</span><ArrowRight size={13} /></button>
      {showHistory && <div className="history-popover"><b>最近运行</b>{runs.length === 0 ? <small>暂无后端运行记录</small> : runs.slice(0, 8).map((run) => <button className="history-run" key={run.id} onClick={() => { onSelectRun(run); setActiveTab('runs'); setShowHistory(false) }}><i className={run.status === 'completed' ? 'history-success' : run.status === 'failed' || run.status === 'rejected' ? 'history-fail' : ''} /><span>RUN {run.id.slice(0, 8).toUpperCase()}</span><small>{run.status} · {new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(new Date(run.created_at))}</small></button>)}</div>}
      <button onClick={onExportJson}><FileJson2 size={14} />查看工作流 JSON<ArrowRight size={13} /></button>
    </div>
  </aside>
}
