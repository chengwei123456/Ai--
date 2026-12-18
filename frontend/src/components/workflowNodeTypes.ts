import type { NodeTypes } from '@xyflow/react'
import WorkflowNode from './WorkflowNode'

export const workflowNodeTypes: NodeTypes = {
  start: WorkflowNode,
  agent: WorkflowNode,
  approval: WorkflowNode,
  browser_test: WorkflowNode,
  condition: WorkflowNode,
  retry: WorkflowNode,
  end: WorkflowNode,
}
