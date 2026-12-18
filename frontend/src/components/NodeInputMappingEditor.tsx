import { Plus, Trash2 } from 'lucide-react'

export type MappingSource = { value: string; label: string }

type NodeInputMappingEditorProps = {
  mapping: Record<string, string>
  sources: MappingSource[]
  onChange: (mapping: Record<string, string>) => void
}

export function NodeInputMappingEditor({ mapping, sources, onChange }: NodeInputMappingEditorProps) {
  const entries = Object.entries(mapping)
  const sourceListId = 'agent-input-mapping-sources'

  function renameInput(previousName: string, nextName: string) {
    const next = { ...mapping }
    const value = next[previousName]
    delete next[previousName]
    if (nextName.trim()) next[nextName] = value
    onChange(next)
  }

  return <div className="field-group mapping-editor">
    <div className="field-label-row"><label>输入映射</label><span className="mapping-count">{entries.length}</span></div>
    <datalist id={sourceListId}>
      {sources.map((source) => <option key={source.value} value={source.value}>{source.label}</option>)}
    </datalist>
    {entries.map(([name, source], index) => <div className="mapping-row" key={index}>
      <input
        className="field-input mapping-name"
        aria-label={`输入名称 ${index + 1}`}
        value={name}
        placeholder="输入名"
        onChange={(event) => renameInput(name, event.target.value)}
      />
      <input
        className="field-input mapping-source"
        aria-label={`来源路径 ${index + 1}`}
        list={sourceListId}
        value={source}
        placeholder="$nodes.节点ID.output.data"
        onChange={(event) => onChange({ ...mapping, [name]: event.target.value })}
      />
      <button className="icon-button mapping-remove" type="button" title="删除映射" onClick={() => {
        const next = { ...mapping }
        delete next[name]
        onChange(next)
      }}><Trash2 size={13} /></button>
    </div>)}
    <button className="mapping-add" type="button" onClick={() => {
      let suffix = entries.length + 1
      while (Object.hasOwn(mapping, `input_${suffix}`)) suffix += 1
      const name = `input_${suffix}`
      onChange({ ...mapping, [name]: '$run.requirement' })
    }}><Plus size={13} />添加输入映射</button>
    <small className="field-hint">来源支持需求与上游节点输出路径，可用点号读取 JSON 字段。</small>
  </div>
}
