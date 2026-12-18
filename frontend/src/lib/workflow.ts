import {
  type Edge,
} from '@xyflow/react'
import {
  Bot,
  CheckCircle2,
  FileCheck2,
  FlaskConical,
  GitBranch,
  Play,
  RotateCcw,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react'
import type { CanvasNode, NodeData, NodeKind, WorkflowDraft, WorkflowGraph } from '../types/workflow'

export const DRAFT_KEY = 'agent-canvas:draft:v2'
export const API_BASE = '/api'

export type NodeMeta = {
  label: string
  category: string
  description: string
  icon: LucideIcon
  tone: string
  subtitle: string
}

export const nodeMeta: Record<NodeKind, NodeMeta> = {
  start: { label: '开始', category: '流程', description: '定义本次研发任务的输入。', icon: Play, tone: 'mint', subtitle: '任务入口' },
  agent: { label: 'AI Agent', category: 'AI 节点', description: '配置模型、提示词，并将上游节点输出映射为本节点输入。', icon: Bot, tone: 'blue', subtitle: '模型节点' },
  approval: { label: '人工审批', category: '流程', description: '暂停流程，等待人工确认后继续。', icon: ShieldCheck, tone: 'amber', subtitle: '等待确认' },
  browser_test: { label: '浏览器测试', category: '工具节点', description: '使用映射输入驱动内置 Playwright 回归测试。', icon: FlaskConical, tone: 'coral', subtitle: 'Playwright' },
  project_apply: { label: '项目文件写回', category: '项目节点', description: '确认后将上游 Agent 提出的文件改动写入已授权目录。', icon: FileCheck2, tone: 'green', subtitle: '确认后写回全部改动' },
  condition: { label: '结果判断', category: '流程', description: '根据测试结果从通过或失败出口继续。', icon: GitBranch, tone: 'violet', subtitle: '通过 / 失败' },
  retry: { label: '有限重试', category: '流程', description: '控制失败后的返工轮数，避免无限循环。', icon: RotateCcw, tone: 'slate', subtitle: '最多 2 轮' },
  end: { label: '交付', category: '流程', description: '流程完成后的交付出口。', icon: CheckCircle2, tone: 'green', subtitle: '完成' },
}

export const paletteKinds: NodeKind[] = ['agent', 'project_apply', 'approval', 'browser_test', 'condition', 'retry', 'start', 'end']

export function makeNode(id: string, kind: NodeKind, x: number, y: number, extra: Partial<NodeData> = {}): CanvasNode {
  const item = nodeMeta[kind]
  return {
    id,
    type: kind,
    position: { x, y },
    data: {
      kind,
      title: item.label,
      subtitle: item.subtitle,
      status: 'idle',
      ...(kind === 'agent' ? { provider: 'mock', model_provider_id: '', model_id: '', temperature: 0.2, prompt: '根据输入完成任务，并以 JSON 格式返回结果。', input_mapping: {} } : {}),
      ...(kind === 'project_apply' ? { input_mapping: { changes: '' } } : {}),
      ...(kind === 'retry' ? { max_retries: 2 } : {}),
      ...extra,
    },
  }
}

export function makeEdge(id: string, source: string, target: string, port = 'next'): Edge {
  return {
    id,
    source,
    target,
    sourceHandle: port,
    type: 'smoothstep',
    markerEnd: { type: 'arrowclosed', color: '#9ca49f', width: 15, height: 15 },
    style: { stroke: '#aab2ac', strokeWidth: 1.6 },
    label: port === 'next' ? undefined : port === 'true' ? '通过' : '失败',
    labelStyle: { fill: '#626c66', fontSize: 11, fontWeight: 600 },
    labelBgStyle: { fill: '#f7f8f5', fillOpacity: 0.96 },
    labelBgPadding: [6, 3],
    labelBgBorderRadius: 4,
  }
}

export function initialWorkflow(): WorkflowGraph {
  const nodes = [
    makeNode('start', 'start', 70, 300),
    makeNode('planner', 'agent', 330, 300, {
      title: '规划 Agent', subtitle: '拆解目标并形成方案',
      input_mapping: { task: '$run.requirement' },
      prompt: '分析任务目标，拆解关键步骤与风险，以 JSON 对象返回清晰的执行方案。',
    }),
    makeNode('builder', 'agent', 610, 300, {
      title: '执行 Agent', subtitle: '基于方案产出结果',
      input_mapping: { task: '$run.requirement', plan: '$nodes.planner.output.data' },
      prompt: '根据任务和规划执行工作，并以 JSON 对象返回可供后续 Agent 使用的结果。',
    }),
    makeNode('reviewer', 'agent', 890, 300, {
      title: '评审 Agent', subtitle: '检查结果并给出结论',
      input_mapping: {
        task: '$run.requirement',
        plan: '$nodes.planner.output.data',
        result: '$nodes.builder.output.data',
      },
      prompt: '评审输入结果的完整性和风险，以 JSON 对象返回结论与改进建议。',
    }),
    makeNode('end', 'end', 1170, 300),
  ]
  const edges = [
    makeEdge('e-start-planner', 'start', 'planner'),
    makeEdge('e-planner-builder', 'planner', 'builder'),
    makeEdge('e-builder-reviewer', 'builder', 'reviewer'),
    makeEdge('e-reviewer-end', 'reviewer', 'end'),
  ]
  return { nodes, edges }
}

export function serializeWorkflow(nodes: CanvasNode[], edges: Edge[]): WorkflowDraft {
  return {
    schema_version: 1,
    nodes: nodes.map(({ id, position, data }) => {
      const { kind, title, subtitle, status: _status, ...rest } = data
      return { id, kind, position: { x: position.x, y: position.y }, config: { ...rest, title, subtitle } }
    }),
    edges: edges.map(({ id, source, target, sourceHandle }) => ({ id, source, target, port: sourceHandle ?? 'next' })),
  }
}

export function parseWorkflow(value: unknown): WorkflowGraph {
  if (!isRecord(value)) throw new Error('JSON 顶层必须是对象')
  const raw = value as Partial<WorkflowDraft>
  if (raw.schema_version !== 1 || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    throw new Error('需要 schema_version: 1、nodes 和 edges')
  }

  const nodes: CanvasNode[] = raw.nodes.map((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.kind !== 'string' || !Object.hasOwn(nodeMeta, item.kind) ||
      !isRecord(item.position) || !Number.isFinite(item.position.x) || !Number.isFinite(item.position.y) ||
      (item.config !== undefined && !isRecord(item.config))) {
      throw new Error('节点字段不符合工作流协议')
    }
    const config = item.config ?? {}
    return makeNode(item.id, item.kind, item.position.x, item.position.y, {
      ...config,
      title: typeof config.title === 'string' ? config.title : nodeMeta[item.kind].label,
      subtitle: typeof config.subtitle === 'string' ? config.subtitle : nodeMeta[item.kind].subtitle,
      status: 'idle',
    })
  })

  const nodeIds = new Set(nodes.map((node) => node.id))
  const edges = raw.edges.map((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.source !== 'string' ||
      typeof item.target !== 'string' || (item.port !== undefined && typeof item.port !== 'string') ||
      !nodeIds.has(item.source) || !nodeIds.has(item.target)) {
      throw new Error('连线引用了不存在的节点')
    }
    return makeEdge(item.id, item.source, item.target, item.port || 'next')
  })
  return { nodes, edges }
}

export function validateWorkflowData(value: unknown): string[] {
  let graph: WorkflowGraph
  try { graph = parseWorkflow(value) } catch (error) { return [error instanceof Error ? error.message : '工作流数据格式无效'] }
  const errors: string[] = []
  const nodeIds = graph.nodes.map((node) => node.id)
  const edgeIds = graph.edges.map((edge) => edge.id)
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]))
  const starts = graph.nodes.filter((node) => node.data.kind === 'start')
  const ends = graph.nodes.filter((node) => node.data.kind === 'end')
  if (new Set(nodeIds).size !== nodeIds.length) errors.push('节点 ID 不能重复')
  if (new Set(edgeIds).size !== edgeIds.length) errors.push('连线 ID 不能重复')
  if (starts.length !== 1) errors.push('工作流需要且只能有一个开始节点')
  if (ends.length === 0) errors.push('工作流至少需要一个交付节点')
  const outgoing = new Map<string, string[]>()
  const incoming = new Map<string, string[]>()
  const edgeKeys = new Set<string>()
  for (const edge of graph.edges) {
    const source = nodesById.get(edge.source)
    const target = nodesById.get(edge.target)
    if (!source || !target) continue
    if (edge.source === edge.target) errors.push(`连线 ${edge.id} 不能连接节点自身`)
    const key = `${edge.source}:${edge.sourceHandle ?? 'next'}:${edge.target}`
    if (edgeKeys.has(key)) errors.push('不能重复创建相同连线')
    edgeKeys.add(key)
    const port = edge.sourceHandle ?? 'next'
    const validPort = source.data.kind === 'condition' ? port === 'true' || port === 'false' : source.data.kind !== 'end' && port === 'next'
    if (!validPort) errors.push(`节点「${source.data.title}」的出口「${port}」无效`)
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target])
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge.source])
  }
  if (starts[0] && incoming.has(starts[0].id)) errors.push('开始节点不能有输入连线')
  for (const node of graph.nodes) {
    if (node.data.kind !== 'start' && !incoming.has(node.id)) errors.push(`节点「${node.data.title}」没有上游输入`)
    if (node.data.kind === 'condition') {
      const ports = new Set(graph.edges.filter((edge) => edge.source === node.id).map((edge) => edge.sourceHandle))
      if (!ports.has('true') || !ports.has('false')) errors.push(`判断节点「${node.data.title}」需要通过和失败两个出口`)
    }
    const mapping = node.data.input_mapping
    if (node.data.kind === 'project_apply' && (!isRecord(mapping) || !Object.hasOwn(mapping, 'changes'))) errors.push(`项目文件写回节点「${node.data.title}」需要配置 changes 输入映射`)
    if (mapping !== undefined) {
      if (!isRecord(mapping)) errors.push(`节点「${node.data.title}」的输入映射必须是对象`)
      else {
        const ancestors = traverseMany(new Set(incoming.get(node.id) ?? []), incoming)
        for (const [inputName, source] of Object.entries(mapping)) {
          if (!inputName.trim() || typeof source !== 'string') {
            errors.push(`节点「${node.data.title}」的输入映射格式无效`)
            continue
          }
          const parts = (source.startsWith('$') ? source.slice(1) : source).split('.')
          const runSource = parts.length === 2 && parts[0] === 'run' && ['id', 'requirement', 'project_files'].includes(parts[1])
          const nodeSource = parts.length >= 4 && parts[0] === 'nodes' && ['input', 'output'].includes(parts[2])
          if (runSource) continue
          if (!nodeSource || !nodesById.has(parts[1])) errors.push(`节点「${node.data.title}」的来源路径无效：${source}`)
          else if (!ancestors.has(parts[1])) errors.push(`节点「${node.data.title}」只能读取上游节点的输出`)
        }
      }
    }
    if (node.data.kind !== 'end' && !outgoing.has(node.id)) errors.push(`节点「${node.data.title}」没有后续出口`)
  }
  if (starts.length === 1) {
    const reachable = traverse(starts[0].id, outgoing)
    for (const node of graph.nodes) if (!reachable.has(node.id)) errors.push(`节点「${node.data.title}」无法从开始节点到达`)
    const canReachEnd = traverseMany(new Set(ends.map((node) => node.id)), reverseGraph(outgoing))
    for (const node of graph.nodes) if (!canReachEnd.has(node.id)) errors.push(`节点「${node.data.title}」无法到达交付节点`)
  }
  return [...new Set(errors)]
}

function isRecord(value: unknown): value is Record<string, any> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function traverse(start: string, graph: Map<string, string[]>): Set<string> { return traverseMany(new Set([start]), graph) }
function traverseMany(initial: Set<string>, graph: Map<string, string[]>): Set<string> {
  const visited = new Set(initial)
  const queue = [...initial]
  while (queue.length) for (const next of graph.get(queue.shift()!) ?? []) if (!visited.has(next)) { visited.add(next); queue.push(next) }
  return visited
}
function reverseGraph(graph: Map<string, string[]>): Map<string, string[]> {
  const reverse = new Map<string, string[]>()
  for (const [source, targets] of graph) for (const target of targets) reverse.set(target, [...(reverse.get(target) ?? []), source])
  return reverse
}

export function loadWorkflow() {
  try {
    const saved = localStorage.getItem(DRAFT_KEY)
    if (saved) return { ...parseWorkflow(JSON.parse(saved)), restored: true }
  } catch {
    localStorage.removeItem(DRAFT_KEY)
  }
  return { ...initialWorkflow(), restored: false }
}
