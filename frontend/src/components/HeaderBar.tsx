import { useRef, type ChangeEvent } from 'react'
import { CheckCircle2, ChevronDown, Download, MoreHorizontal, Play, Square, Upload, Workflow } from 'lucide-react'

type HeaderBarProps = {
  workflowName: string
  savedAt: string
  running: boolean
  onImport: (file: File) => void
  onExport: () => void
  onValidate: () => void
  onRun: () => void
  onCancel: () => void
  onToggleHistory: () => void
  onManageWorkflow: () => void
  projectMode: boolean
}

export function HeaderBar({ workflowName, savedAt, running, onImport, onExport, onValidate, onRun, onCancel, onToggleHistory, onManageWorkflow, projectMode }: HeaderBarProps) {
  const fileInput = useRef<HTMLInputElement>(null)

  const handleImport = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (file) onImport(file)
    event.target.value = ''
  }

  return <header className="topbar">
    <div className="brand-lockup"><div className="brand-mark"><Workflow size={18} strokeWidth={2.3} /></div><span>agent<span className="brand-light">canvas</span></span><span className="build-tag">STUDIO</span></div>
    <button className="workspace-crumb" onClick={onManageWorkflow} title="打开工作流管理"><span>工作区</span><ChevronDown size={13} /><span className="crumb-divider">/</span><span className="crumb-current">{projectMode ? '项目任务' : workflowName}</span><span className="draft-pill"><i />{projectMode ? '本地项目' : '工作流'}</span></button>
    <div className="topbar-actions">
      <span className="save-status"><i className="save-dot" />{savedAt}</span>
      {!projectMode && <>
        <button className="icon-button top-icon" title="导入 JSON" onClick={() => fileInput.current?.click()}><Upload size={16} /></button>
        <button className="icon-button top-icon" title="导出 JSON" onClick={onExport}><Download size={16} /></button>
        <button className="button button-quiet" onClick={onValidate}><CheckCircle2 size={15} />校验</button>
        {running
          ? <button className="button button-stop" onClick={onCancel}><Square size={12} fill="currentColor" />取消运行</button>
          : <button className="button button-run" onClick={onRun}><Play size={14} fill="currentColor" />运行工作流</button>}
        <button className="icon-button top-icon more-top" title="更多操作" onClick={onToggleHistory}><MoreHorizontal size={18} /></button>
      </>}
    </div>
    <input ref={fileInput} type="file" accept="application/json,.json" hidden onChange={handleImport} />
  </header>
}
