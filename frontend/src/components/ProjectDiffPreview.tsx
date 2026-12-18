import { Check, FileCode2, LoaderCircle } from 'lucide-react'
import type { ProjectFileChange } from '../lib/api'

type Props = {
  changes: ProjectFileChange[]
  writing: boolean
  onApply: () => void
}

export function ProjectDiffPreview({ changes, writing, onApply }: Props) {
  return <section className="project-diff-column">
    <div className="project-section-heading"><span className="project-step">4</span><div><b>改动预览</b><small>{changes.length} 个文件待写回</small></div></div>
    {!changes.length ? <div className="project-diff-empty"><FileCode2 size={19} /><span>生成改动后在此查看 diff</span></div> : <>
      <div className="project-diff-list">{changes.map((change) => <details className="project-diff-item" key={change.path} open>
        <summary><FileCode2 size={13} /><span>{change.path}</span><small>{change.is_new ? '新建' : '修改'}</small></summary>
        <pre>{(change.diff || '(文件内容没有变化)').split(/(?<=\n)/).map((line, index) => <span className={line.startsWith('+') && !line.startsWith('+++') ? 'diff-added' : line.startsWith('-') && !line.startsWith('---') ? 'diff-removed' : line.startsWith('@@') ? 'diff-hunk' : ''} key={`${index}-${line.slice(0, 10)}`}>{line}</span>)}</pre>
      </details>)}</div>
      <div className="project-writeback-bar">
        <div><b>确认写回项目目录？</b><small>写入前会复核原文件；已变化的文件不会覆盖。</small></div>
        <button className="button button-run" onClick={onApply} disabled={writing}>{writing ? <><LoaderCircle className="project-spin" size={13} />写回中</> : <><Check size={13} />确认写回 {changes.length} 个文件</>}</button>
      </div>
    </>}
  </section>
}
