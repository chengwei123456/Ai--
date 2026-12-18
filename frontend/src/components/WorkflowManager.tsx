import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, Clock3, FilePlus2, History, LoaderCircle, Pencil, RotateCcw, Workflow, X } from 'lucide-react'
import { getWorkflow, listWorkflowVersions, listWorkflows, renameWorkflow, saveWorkflow, type SavedWorkflow, type WorkflowSummary } from '../lib/api'
import { makeEdge, makeNode, serializeWorkflow } from '../lib/workflow'

type WorkflowManagerProps = {
  open: boolean
  currentWorkflowId?: string
  currentVersion?: number
  onClose: () => void
  onLoad: (workflow: SavedWorkflow) => void
  onRename: (workflowId: string, name: string) => void
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

export function WorkflowManager({ open, currentWorkflowId, currentVersion, onClose, onLoad, onRename }: WorkflowManagerProps) {
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([])
  const [versions, setVersions] = useState<WorkflowSummary[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editingName, setEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [versionsForId, setVersionsForId] = useState('')

  useEffect(() => {
    if (!open) return
    let active = true
    void listWorkflows().then(({ items }) => {
      if (!active) return
      setWorkflows(items)
      setSelectedId((current) => items.some((item) => item.id === currentWorkflowId)
        ? currentWorkflowId!
        : items.some((item) => item.id === current) ? current : items[0]?.id ?? '')
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : '读取工作流失败')
    })
    return () => { active = false }
  }, [currentWorkflowId, open])

  useEffect(() => {
    if (!open) return
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [onClose, open])

  useEffect(() => {
    if (!open || !selectedId) {
      return
    }
    let active = true
    void listWorkflowVersions(selectedId).then(({ items }) => {
      if (active) {
        setVersions(items)
        setVersionsForId(selectedId)
      }
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : '读取版本失败')
    })
    return () => { active = false }
  }, [open, selectedId])

  const selected = workflows.find((item) => item.id === selectedId) ?? null

  const handleCreate = async () => {
    if (!window.confirm('新建工作流会替换当前画布内容，继续吗？')) return
    setBusy(true)
    setError('')
    try {
      const start = makeNode(crypto.randomUUID(), 'start', 100, 180)
      const end = makeNode(crypto.randomUUID(), 'end', 430, 180)
      const graph = serializeWorkflow([start, end], [makeEdge(crypto.randomUUID(), start.id, end.id)])
      const created = await saveWorkflow(graph, undefined, '未命名工作流')
      onLoad(created)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '新建工作流失败')
    } finally {
      setBusy(false)
    }
  }

  const handleLoad = async (version?: number) => {
    if (!selected) return
    if (!window.confirm(`加载「${selected.name}」${version ? ` v${version}` : ''} 将替换当前画布内容，继续吗？`)) return
    setBusy(true)
    setError('')
    try {
      onLoad(await getWorkflow(selected.id, version))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载工作流失败')
    } finally {
      setBusy(false)
    }
  }

  const handleRename = async () => {
    if (!selected) return
    const name = nameDraft.trim()
    if (!name) { setError('工作流名称不能为空'); return }
    setBusy(true)
    setError('')
    try {
      await renameWorkflow(selected.id, name)
      setWorkflows((items) => items.map((item) => item.id === selected.id ? { ...item, name } : item))
      setVersions((items) => items.map((item) => ({ ...item, name })))
      onRename(selected.id, name)
      setEditingName(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重命名失败')
    } finally {
      setBusy(false)
    }
  }

  return <AnimatePresence>
    {open && <motion.div className="workflow-manager-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <motion.section className="workflow-manager" role="dialog" aria-modal="true" aria-labelledby="workflow-manager-title" initial={{ opacity: 0, y: 12, scale: 0.99 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 8 }}>
        <header className="workflow-manager-header">
          <div className="workflow-manager-title"><span><Workflow size={17} /></span><div><h2 id="workflow-manager-title">工作流管理</h2><p>{workflows.length} 个已保存工作流</p></div></div>
          <button className="icon-button" title="关闭" onClick={onClose}><X size={17} /></button>
        </header>
        <div className="workflow-manager-body">
          <aside className="workflow-manager-list">
            <div className="workflow-manager-list-heading"><span>工作流</span><button className="button button-manager-new" onClick={() => void handleCreate()} disabled={busy}><FilePlus2 size={14} />新建</button></div>
            {workflows.length === 0 && <div className="workflow-manager-empty">还没有已保存的工作流</div>}
            {workflows.map((item) => <button className={`workflow-list-item ${item.id === selectedId ? 'is-selected' : ''}`} key={item.id} onClick={() => { setSelectedId(item.id); setEditingName(false); setError('') }}>
              <Workflow size={15} /><span><b>{item.name}</b><small>v{item.version} · {formatDate(item.created_at)}</small></span>
            </button>)}
          </aside>
          <section className="workflow-manager-detail">
            {!selected ? <div className="workflow-manager-empty detail-empty">选择一个工作流，或新建工作流</div> : <>
              <div className="workflow-detail-heading">
                <div className="workflow-detail-name">
                  {editingName
                    ? <input autoFocus value={nameDraft} maxLength={120} onChange={(event) => setNameDraft(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void handleRename(); if (event.key === 'Escape') setEditingName(false) }} />
                    : <h3>{selected.name}</h3>}
                  {editingName
                    ? <><button className="icon-button manager-action" title="确认名称" onClick={() => void handleRename()} disabled={busy}><Check size={15} /></button><button className="icon-button manager-action" title="取消编辑" onClick={() => setEditingName(false)}><X size={15} /></button></>
                    : <button className="icon-button manager-action" title="重命名" onClick={() => { setNameDraft(selected.name); setEditingName(true) }}><Pencil size={14} /></button>}
                </div>
                <button className="button button-manager-load" onClick={() => void handleLoad()} disabled={busy}><Workflow size={14} />加载最新版本</button>
              </div>
              <div className="workflow-version-heading"><span><History size={14} />版本历史</span><small>{versionsForId === selectedId ? versions.length : '…'} 个版本</small></div>
              <div className="workflow-version-list">
                {(versionsForId === selectedId ? versions : []).map((item) => <div className={`workflow-version-row ${item.version === currentVersion && item.id === currentWorkflowId ? 'is-current' : ''}`} key={`${item.id}-${item.version}`}>
                  <span className="version-marker"><i /></span><span className="version-copy"><b>版本 v{item.version}{item.version === selected.version ? <em>最新</em> : null}{item.version === currentVersion && item.id === currentWorkflowId ? <em className="version-open">当前画布</em> : null}</b><small><Clock3 size={12} />{formatDate(item.created_at)}</small></span>
                  <button className="icon-button manager-action" title={`加载版本 v${item.version}`} onClick={() => void handleLoad(item.version)} disabled={busy}><RotateCcw size={14} /></button>
                </div>)}
                {versionsForId === selectedId && versions.length === 0 && <div className="workflow-manager-empty">暂无版本记录</div>}
              </div>
              <p className="workflow-version-note">加载旧版本不会覆盖历史记录；保存后会创建一个新版本。</p>
            </>}
          </section>
        </div>
        {error && <div className="workflow-manager-error" role="alert">{error}<button onClick={() => setError('')}><X size={13} /></button></div>}
        {busy && <div className="workflow-manager-busy"><LoaderCircle size={14} className="spin" />正在处理</div>}
      </motion.section>
    </motion.div>}
  </AnimatePresence>
}
