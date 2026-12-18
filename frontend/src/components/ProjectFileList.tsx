import { FileCode2 } from 'lucide-react'

export type ProjectFileRow = { path: string; size: number }

function formatBytes(size: number) {
  return size > 0 && size < 1024 ? `${size} B` : `${(size / 1024).toFixed(0)} KB`
}

type Props = {
  files: ProjectFileRow[]
  selected: string[]
  selectedBytes: number
  onChange: (paths: string[] | ((current: string[]) => string[])) => void
}

export function ProjectFileList({ files, selected, selectedBytes, onChange }: Props) {
  return <>
    <div className="project-scan-toolbar">
      <button onClick={() => onChange(files.map((file) => file.path))} disabled={!files.length}>全选</button>
      <button onClick={() => onChange([])} disabled={!selected.length}>清空</button>
      <span>{selected.length} 已选 · {formatBytes(selectedBytes)}</span>
    </div>
    <div className="project-file-list">
      {files.map((file) => <label className="project-file-row" key={file.path}>
        <input type="checkbox" checked={selected.includes(file.path)} onChange={(event) => onChange((current) => event.target.checked ? [...current, file.path] : current.filter((path) => path !== file.path))} />
        <FileCode2 size={13} /><span title={file.path}>{file.path}</span><small>{formatBytes(file.size)}</small>
      </label>)}
      {!files.length && <div className="project-files-empty">没有找到可分析的文本文件</div>}
    </div>
  </>
}
