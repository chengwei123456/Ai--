import { Handle, Position, type NodeProps } from '@xyflow/react'
import { Check, MoreHorizontal, RotateCcw } from 'lucide-react'
import { nodeMeta } from '../lib/workflow'
import type { CanvasNode } from '../types/workflow'

function WorkflowNode({ id, data, selected }: NodeProps<CanvasNode>) {
  const item = nodeMeta[data.kind]
  const Icon = item.icon
  const branching = data.kind === 'condition'
  const onOpenOutput = typeof data.onOpenOutput === 'function'
    ? data.onOpenOutput as (nodeId: string) => void
    : undefined

  return <div className={`workflow-node ${item.tone} ${selected ? 'is-selected' : ''} status-${data.status ?? 'idle'} ${branching ? 'is-condition' : ''}`}>
    {data.kind !== 'start' && <Handle type="target" position={Position.Left} id="in" />}
    <div className="node-topline">
      <span className="node-icon"><Icon size={15} /></span>
      <span className="node-kind">{item.category}</span>
      {data.status === 'running' && <span className="node-live"><i />运行中</span>}
      {data.status === 'success' && <Check size={14} className="node-check" />}
      <button
        className="node-more nodrag"
        aria-label="查看节点输出"
        title="查看节点输出"
        onClick={(event) => {
          event.stopPropagation()
          onOpenOutput?.(id)
        }}
      ><MoreHorizontal size={16} /></button>
    </div>
    <div className="node-name">{data.title}</div>
    <div className="node-subtitle">{data.subtitle}</div>
    {data.kind === 'agent' && <div className="node-model"><i />{data.provider === 'mock' ? '模拟模型' : String(data.model_id || '服务端默认模型')}</div>}
    {data.kind === 'retry' && <div className="retry-limit"><RotateCcw size={12} />最多重试 {data.max_retries ?? 2} 次</div>}
    {branching && <div className="condition-outputs"><span>通过</span><span>失败</span></div>}
    {data.kind !== 'end' && !branching && <Handle type="source" position={Position.Right} id="next" />}
    {branching && <><Handle type="source" position={Position.Right} id="true" style={{ top: '39%' }} /><Handle type="source" position={Position.Bottom} id="false" style={{ left: '50%' }} /></>}
  </div>
}

export default WorkflowNode
