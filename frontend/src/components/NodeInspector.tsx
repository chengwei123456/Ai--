import { ChevronDown, FileCode2, FileJson2, FolderOpen, History, MousePointer2, Sparkles, SquareTerminal, ArrowRight, Settings2, X, KeyRound } from 'lucide-react'
import type { Dispatch, SetStateAction } from 'react'
import { nodeMeta } from '../lib/workflow'
import type { CanvasNode, NodeData, RunEvent } from '../types/workflow'
import type { ApprovalRequest, ModelProvider, RunStatus, RunSummary } from '../lib/api'
import { RunPanel } from './RunPanel'
import { NodeInputMappingEditor, type MappingSource } from './NodeInputMappingEditor'
import type { Edge } from '@xyflow/react'

type NodeInspectorProps = {
  selected: CanvasNode | null
  modelProviders: ModelProvider[]
  nodes: CanvasNode[]
  edges: Edge[]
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
  onOpenModels: () => void
  projectDirectoryName: string
  onChooseProjectDirectory: () => void
}

const PROJECT_AGENT_PROMPT = [
  '你是用户授权项目中的代码实现 Agent。根据 requirement 和 project_files 完成需求。',
  '可修改或新增授权项目目录中的文件。文本文件使用 utf-8，二进制文件使用 base64。',
  '不要声称运行了测试。仅返回 JSON 对象，格式为 {"changes":[{"path":"src/file.ts","content":"完整文件内容","encoding":"utf-8"}]}。',
  'changes 只包含确实需要修改或新增的文件。二进制文件以 base64 返回并将 encoding 设为 base64，不要返回 Markdown。',
].join('\n')

export function NodeInspector({
  selected,
  modelProviders,
  nodes,
  edges,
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
  onOpenModels,
  projectDirectoryName,
  onChooseProjectDirectory,
}: NodeInspectorProps) {
  const deleteSelected = () => {
    if (!selected) return
    onDeleteSelected()
  }

  const mappingSources: MappingSource[] = selected ? (() => {
    const incoming = new Map<string, string[]>()
    for (const edge of edges) incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge.source])
    const ancestors = new Set<string>()
    const pending = [...(incoming.get(selected.id) ?? [])]
    while (pending.length > 0) {
      const id = pending.pop()!
      if (ancestors.has(id) || id === selected.id) continue
      ancestors.add(id)
      pending.push(...(incoming.get(id) ?? []))
    }
    return [
      { value: '$run.requirement', label: '本次运行的需求' },
      { value: '$run.project_files', label: '开始节点 · 项目文件上下文' },
      ...nodes.filter((node) => ancestors.has(node.id)).map((node) => ({
        value: `$nodes.${node.id}.output.data`,
        label: `${node.data.title} · 输出数据`,
      })),
    ]
  })() : []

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
        {selected.data.kind === 'start' && <div className="field-group project-start-folder">
          <label>项目目录</label>
          <button className="project-folder-button" type="button" onClick={onChooseProjectDirectory}><FolderOpen size={13} />{projectDirectoryName || '选择项目文件夹'}</button>
        </div>}
        {selected.data.kind === 'start' && <div className="field-group">
          <label htmlFor="start-task">本次任务</label>
          <textarea id="start-task" className="field-input prompt-input" value={requirement} onChange={(event) => onRequirementChange(event.target.value)} rows={4} placeholder="描述需要在所选项目文件夹中完成的任务" disabled={running} />
        </div>}
        {selected.data.kind === 'agent' && <>
          <div className="field-group"><label htmlFor="agent-provider">模型服务</label><div className="select-wrap"><select id="agent-provider" className="field-input" value={selected.data.provider === 'mock' ? 'mock' : String(selected.data.model_provider_id ?? '')} onChange={(event) => {
            const providerId = event.target.value
            if (providerId === 'mock') {
              updateSelected({ provider: 'mock', model_provider_id: '', model_id: '' })
              return
            }
            const provider = modelProviders.find((item) => item.id === providerId)
            updateSelected({ provider: 'openai_compatible', model_provider_id: providerId, model_id: provider?.models.includes(String(selected.data.model_id ?? '')) ? selected.data.model_id : '' })
          }}><option value="mock">模拟模型</option>{modelProviders.map((provider) => <option key={provider.id} value={provider.id}>{provider.name} · {provider.models.length} 个模型</option>)}</select><ChevronDown size={14} /></div>
            {modelProviders.length === 0 && selected.data.provider !== 'mock' ? <button className="agent-models-empty" onClick={onOpenModels}><KeyRound size={13} />先添加一个模型服务</button> : null}
          </div>
          {selected.data.provider !== 'mock' && <div className="field-group"><label htmlFor="agent-model">模型</label><div className="select-wrap"><select id="agent-model" className="field-input" value={String(selected.data.model_id ?? '')} onChange={(event) => updateSelected({ model_id: event.target.value })} disabled={!modelProviders.find((item) => item.id === selected.data.model_provider_id)?.models.length}><option value="">选择模型</option>{modelProviders.find((item) => item.id === selected.data.model_provider_id)?.models.map((model) => <option key={model} value={model}>{model}</option>)}</select><ChevronDown size={14} /></div></div>}
          <div className="field-group"><label htmlFor="agent-temperature">Temperature</label><input id="agent-temperature" className="field-input" type="number" min="0" max="2" step="0.1" value={Number(selected.data.temperature ?? 0.2)} onChange={(event) => updateSelected({ temperature: Math.max(0, Math.min(2, Number(event.target.value))) })} /></div>
          <div className="field-group"><label htmlFor="agent-prompt">系统提示词</label><textarea id="agent-prompt" className="field-input prompt-input" value={String(selected.data.prompt ?? '')} onChange={(event) => updateSelected({ prompt: event.target.value })} rows={5} /><small className="field-hint"><Sparkles size={12} />Agent 输出必须是 JSON 对象，供后续节点继续处理。</small></div>
          <button className="project-agent-preset" type="button" onClick={() => updateSelected({
            prompt: PROJECT_AGENT_PROMPT,
            input_mapping: {
              ...(selected.data.input_mapping && typeof selected.data.input_mapping === 'object' ? selected.data.input_mapping as Record<string, string> : {}),
              requirement: '$run.requirement',
              project_files: '$run.project_files',
            },
          })}><FileCode2 size={13} />配置为项目代码 Agent</button>
          <NodeInputMappingEditor
            mapping={selected.data.input_mapping && typeof selected.data.input_mapping === 'object' ? selected.data.input_mapping as Record<string, string> : {}}
            sources={mappingSources}
            onChange={(input_mapping) => updateSelected({ input_mapping })}
          />
        </>}
        {selected.data.kind !== 'agent' && selected.data.kind !== 'start' && selected.data.kind !== 'end' && <NodeInputMappingEditor
          mapping={selected.data.input_mapping && typeof selected.data.input_mapping === 'object' ? selected.data.input_mapping as Record<string, string> : {}}
          sources={mappingSources}
          onChange={(input_mapping) => updateSelected({ input_mapping })}
        />}
        {selected.data.kind === 'condition' && <div className="field-group">
          <label>判断规则</label>
          <input className="field-input" aria-label="条件输入字段" value={String(selected.data.condition_field ?? 'value')} placeholder="条件输入名" onChange={(event) => updateSelected({ condition_field: event.target.value })} />
          <div className="select-wrap"><select className="field-input" aria-label="条件运算符" value={String(selected.data.condition_operator ?? 'equals')} onChange={(event) => updateSelected({ condition_operator: event.target.value })}><option value="equals">等于</option><option value="not_equals">不等于</option><option value="truthy">为真</option><option value="contains">包含</option></select><ChevronDown size={14} /></div>
          <input className="field-input" aria-label="条件期望值" value={JSON.stringify(selected.data.condition_value ?? true)} onChange={(event) => {
            let value: unknown = event.target.value
            try { value = JSON.parse(event.target.value) } catch { /* Keep non-JSON input as a string. */ }
            updateSelected({ condition_value: value })
          }} />
        </div>}
        {selected.data.kind === 'retry' && <div className="field-group"><label>最大重试次数</label><div className="stepper"><button onClick={() => updateSelected({ max_retries: Math.max(0, Number(selected.data.max_retries ?? 2) - 1) })}>−</button><span>{selected.data.max_retries ?? 2}</span><button onClick={() => updateSelected({ max_retries: Math.min(5, Number(selected.data.max_retries ?? 2) + 1) })}>+</button></div><small className="field-hint">达到上限后转入人工处理</small></div>}
        {selected.data.kind === 'browser_test' && <div className="field-group"><label>测试输入</label><small className="field-hint">通过输入映射提供 proposal 对象，执行结果会进入该节点的标准输出。</small></div>}
        {selected.data.kind === 'project_apply' && <div className="field-group"><small className="field-hint">将 changes 映射到上游 Agent 输出的文件改动列表。每项格式为 {`{"path":"src/file.ts","content":"完整的新文件内容"}`}。运行时会自动写入开始节点授权的项目目录。</small></div>}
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
