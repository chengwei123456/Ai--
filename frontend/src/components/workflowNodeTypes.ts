import type { NodeTypes } from '@xyflow/react'
import WorkflowNode from './WorkflowNode'

export const workflowNodeTypes: NodeTypes = {
  start: WorkflowNode,
  agent: WorkflowNode,
  approval: WorkflowNode,
  browser_test: WorkflowNode,
  project_apply: WorkflowNode,
  condition: WorkflowNode,
  retry: WorkflowNode,
  end: WorkflowNode,
}
