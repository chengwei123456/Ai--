import { useMemo, useState, type DragEvent } from 'react'
import { FileCode2, History, LayoutTemplate, MoreHorizontal, Plus, Search, Settings2 } from 'lucide-react'
import { nodeMeta, paletteKinds } from '../lib/workflow'
import type { NodeKind } from '../types/workflow'

type NodePaletteProps = {
  onCreateNode: (kind: NodeKind) => void
  onRestoreExample: () => void
  onOpenRuns: () => void
  onOpenModels: () => void
  onOpenWorkflows: () => void
  onOpenProjectTasks: () => void
  activeWorkspace: 'workflow' | 'project'
}

export function NodePalette({ onCreateNode, onRestoreExample, onOpenRuns, onOpenModels, onOpenWorkflows, onOpenProjectTasks, activeWorkspace }: NodePaletteProps) {
  const [query, setQuery] = useState('')
  const filtered = useMemo(() => paletteKinds.filter((kind) =>
    `${nodeMeta[kind].label} ${nodeMeta[kind].category}`.toLowerCase().includes(query.trim().toLowerCase()),
  ), [query])

  const handleDragStart = (event: DragEvent<HTMLButtonElement>, kind: NodeKind) => {
    event.dataTransfer.setData('application/agent-canvas-node', kind)
    event.dataTransfer.effectAllowed = 'move'
  }

  return <aside className="left-sidebar">
    <div className="side-section-heading"><span>工作区</span><button className="icon-button tiny-icon" title="恢复示例" onClick={onRestoreExample}><Plus size={15} /></button></div>
    <button className={`nav-item ${activeWorkspace === 'workflow' ? 'is-current' : ''}`} onClick={onOpenWorkflows}><LayoutTemplate size={15} /><span>工作流</span></button>
    <button className={`nav-item ${activeWorkspace === 'project' ? 'is-current' : ''}`} onClick={onOpenProjectTasks}><FileCode2 size={15} /><span>项目任务</span></button>
    <button className="nav-item" onClick={onOpenRuns}><History size={15} /><span>运行历史</span></button>
    <button className="nav-item" onClick={onOpenModels}><Settings2 size={15} /><span>模型与密钥</span></button>
    <div className="sidebar-divider" />
    <div className="side-section-heading palette-heading"><span>节点库</span><span className="node-count">{String(paletteKinds.length).padStart(2, '0')}</span></div>
    <label className="palette-search"><Search size={14} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="查找节点" /></label>
    <div className="palette-list">{filtered.map((kind) => {
      const item = nodeMeta[kind]
      const Icon = item.icon
      return <button className="palette-item" key={kind} draggable onDragStart={(event) => handleDragStart(event, kind)} onClick={() => onCreateNode(kind)}>
        <span className={`palette-icon ${item.tone}`}><Icon size={15} /></span>
        <span className="palette-copy"><b>{item.label}</b><small>{item.category}</small></span>
        <Plus className="palette-add" size={14} />
      </button>
    })}{filtered.length === 0 && <div className="empty-search">没有匹配节点</div>}</div>
    <div className="sidebar-footer"><span className="avatar">L</span><span className="user-copy"><b>本地工作区</b><small>个人项目</small></span><MoreHorizontal size={16} /></div>
  </aside>
}
