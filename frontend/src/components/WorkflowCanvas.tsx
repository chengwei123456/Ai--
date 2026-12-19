import type { Dispatch, DragEvent, SetStateAction } from 'react'
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  Panel,
  ReactFlow,
  type Connection,
  type Edge,
  type OnEdgesChange,
  type OnNodesChange,
  type ReactFlowInstance,
} from '@xyflow/react'
import { Activity, ArrowDownToLine, CircleHelp, Copy, MousePointer2, Plus, Save, Trash2, Workflow } from 'lucide-react'
import { nodeMeta } from '../lib/workflow'
import type { CanvasNode, NodeData, NodeKind } from '../types/workflow'
import { workflowNodeTypes } from './workflowNodeTypes'

type WorkflowCanvasProps = {
  workflowName: string
  nodes: CanvasNode[]
  edges: Edge[]
  activeEdgeId: string | null
  apiStatus: 'idle' | 'ok' | 'offline'
  flow: ReactFlowInstance<CanvasNode, Edge> | null
  setFlow: (flow: ReactFlowInstance<CanvasNode, Edge>) => void
  onNodesChange: OnNodesChange<CanvasNode>
  onEdgesChange: OnEdgesChange<Edge>
  setEdges: Dispatch<SetStateAction<Edge[]>>
  onConnect: (connection: Connection) => void
  onSelectNode: (nodeId: string) => void
  onOpenNodeOutput?: (nodeId: string) => void
  onClearSelection: () => void
  onCreateNode: (kind: NodeKind) => void
  onDropNode: (kind: NodeKind, point: { x: number; y: number }) => void
  onPersist: () => void
  onCopyJson: () => void
  onNotify: (message: string) => void
  onRestoreExample: () => void
}

export function WorkflowCanvas({
  workflowName,
  nodes,
  edges,
  activeEdgeId,
  apiStatus,
  flow,
  setFlow,
  onNodesChange,
  onEdgesChange,
  setEdges,
  onConnect,
  onSelectNode,
  onOpenNodeOutput,
  onClearSelection,
  onCreateNode,
  onDropNode,
  onPersist,
  onCopyJson,
  onNotify,
  onRestoreExample,
}: WorkflowCanvasProps) {
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    const kind = event.dataTransfer.getData('application/agent-canvas-node') as NodeKind
    if (kind in nodeMeta && flow) {
      onDropNode(kind, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }))
    }
  }

  const renderedEdges: Edge[] = edges.map((edge): Edge => {
    const isFlowing = edge.id === activeEdgeId
    const isSelected = edge.selected === true
    return {
      ...edge,
      animated: isFlowing,
      className: [edge.className, isFlowing ? 'flow-edge-active' : '', isSelected ? 'edge-selected' : ''].filter(Boolean).join(' '),
      style: {
        ...edge.style,
        stroke: isSelected ? '#d96643' : isFlowing ? '#63b88e' : edge.style?.stroke,
        strokeWidth: isSelected ? 3.4 : isFlowing ? 2.4 : edge.style?.strokeWidth,
        filter: isSelected ? 'drop-shadow(0 0 3px #d9664366)' : edge.style?.filter,
      },
    }
  })
  const hasSelectedEdge = edges.some((edge) => edge.selected)
  const renderedNodes: CanvasNode[] = nodes.map((node): CanvasNode => ({
    ...node,
    data: { ...node.data, onOpenOutput: onOpenNodeOutput },
  }))

  const deleteSelectedEdges = () => {
    setEdges((current) => current.filter((edge) => !edge.selected))
  }

  return <section className="editor-area">
    <div className="editor-toolbar">
      <div className="flow-title"><span className="flow-title-icon"><Workflow size={16} /></span><div><b>{workflowName}</b><small>最后编辑于刚刚</small></div></div>
      <div className="canvas-tools">
        <span className="tool-divider" />
        <button className="tool-button active" title="选择工具"><MousePointer2 size={15} /></button>
        <button className="tool-button" title="添加 Agent" onClick={() => onCreateNode('agent')}><Plus size={16} /></button>
        <span className="tool-divider" />
        <button className="tool-button" title="适应画布" onClick={() => flow?.fitView({ padding: 0.18, duration: 400 })}><ArrowDownToLine size={15} /></button>
        {hasSelectedEdge && <button className="delete-edge-button" title="删除选中的连线" aria-label="删除选中的连线" onClick={deleteSelectedEdges}><Trash2 size={14} />删除连线</button>}
        <button className="tool-button" title="保存到服务端" onClick={onPersist}><Save size={15} /></button>
        <button className="tool-button" title="复制 JSON" onClick={onCopyJson}><Copy size={14} /></button>
        <span className="tool-divider" />
        <button className="tool-button" title="帮助" onClick={() => onNotify('可拖入节点、连接端口，选中节点后编辑配置。')}><CircleHelp size={15} /></button>
      </div>
    </div>
    <div className="canvas-wrap" onDrop={handleDrop} onDragOver={(event) => event.preventDefault()}>
      <div className="canvas-caption"><span className="caption-kicker">CANVAS</span><span className="caption-separator">/</span><span>{nodes.length} 个节点</span><span className="caption-separator">·</span><span>{edges.length} 条连接</span></div>
      <ReactFlow
        nodes={renderedNodes}
        edges={renderedEdges}
        nodeTypes={workflowNodeTypes}
        onInit={setFlow}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeClick={(_, node) => onSelectNode(node.id)}
        onPaneClick={onClearSelection}
        onNodesDelete={(deleted) => setEdges((current) => current.filter((edge) =>
          !deleted.some((node) => node.id === edge.source || node.id === edge.target),
        ))}
        isValidConnection={(connection) => Boolean(
          connection.source && connection.target && connection.source !== connection.target &&
          !edges.some((edge) => edge.source === connection.source && edge.target === connection.target &&
            edge.sourceHandle === connection.sourceHandle),
        )}
        fitView
        fitViewOptions={{ padding: 0.2, maxZoom: 1.2 }}
        minZoom={0.25}
        maxZoom={1.5}
        onlyRenderVisibleElements
        deleteKeyCode={['Backspace', 'Delete']}
        selectionOnDrag
        panOnDrag={[1, 2]}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#d8ddd7" />
        <Controls position="bottom-left" showInteractive={false} />
        <MiniMap position="bottom-right" pannable zoomable nodeColor={(node) => {
          const kind = (node.data as NodeData).kind
          return ({ mint: '#75bca5', blue: '#7fa7df', amber: '#e0b464', coral: '#e28c73', violet: '#9b89d0', slate: '#98a19a', green: '#76ac82' }[nodeMeta[kind]?.tone ?? 'slate'])
        }} />
        <Panel position="top-right"><button className="canvas-fit-button" onClick={() => flow?.fitView({ padding: 0.18, duration: 400 })}><ArrowDownToLine size={14} />适应画布</button></Panel>
      </ReactFlow>
      {nodes.length === 0 && <div className="canvas-empty"><Workflow size={25} /><b>从节点库拖入一个节点</b><span>或从模板开始搭建你的流程</span><button className="button button-quiet" onClick={onRestoreExample}>载入示例流程</button></div>}
      <div className="canvas-legend"><span><i className="legend-ai" />AI 角色</span><span><i className="legend-human" />人工节点</span><span><i className="legend-flow" />流程控制</span></div>
    </div>
    <div className="statusbar">
      <span className="status-left"><span className="connection-state"><i className={apiStatus === 'ok' ? 'connected' : apiStatus === 'offline' ? 'offline' : ''} />{apiStatus === 'ok' ? 'API 已连接' : apiStatus === 'offline' ? '仅本地模式' : '本地模式'}</span><span className="status-divider" /><span><Activity size={13} />流程结构正常</span></span>
      <span className="status-right"><span>schema v1</span><span className="status-divider" /><span>100%</span></span>
    </div>
  </section>
}
