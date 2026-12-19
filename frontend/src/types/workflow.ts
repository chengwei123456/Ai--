import type { Edge, Node } from '@xyflow/react'

export type NodeKind = 'start' | 'agent' | 'approval' | 'browser_test' | 'project_apply' | 'condition' | 'retry' | 'end'
export type NodeStatus = 'idle' | 'running' | 'success' | 'failed' | 'waiting'

export type NodeData = {
  kind: NodeKind
  title: string
  subtitle: string
  provider?: string
  model_id?: string
  prompt?: string
  temperature?: number
  max_retries?: number
  status?: NodeStatus
  onOpenOutput?: (nodeId: string) => void
  [key: string]: unknown
}

export type CanvasNode = Node<NodeData, NodeKind>

export type WorkflowDraft = {
  schema_version: 1
  nodes: {
    id: string
    kind: NodeKind
    position: { x: number; y: number }
    config: Record<string, unknown>
  }[]
  edges: { id: string; source: string; port: string; target: string }[]
}

export type WorkflowGraph = { nodes: CanvasNode[]; edges: Edge[] }
export type RunEvent = {
  id: string
  type?: string
  title: string
  detail: string
  time: string
  tone: 'neutral' | 'success' | 'warning'
  input?: unknown
  output?: unknown
  error?: unknown
}
