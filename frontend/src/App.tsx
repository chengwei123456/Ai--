import { useCallback, useEffect, useRef, useState } from 'react'
import { addEdge, useEdgesState, useNodesState, type Connection, type Edge, type ReactFlowInstance } from '@xyflow/react'
import { AnimatePresence, motion } from 'motion/react'
import { CheckCircle2 } from 'lucide-react'
import '@xyflow/react/dist/style.css'
import './App.css'
import { HeaderBar } from './components/HeaderBar'
import { NodeInspector } from './components/NodeInspector'
import { NodePalette } from './components/NodePalette'
import { WorkflowCanvas } from './components/WorkflowCanvas'
import { WorkflowManager } from './components/WorkflowManager'
import { ModelProviderManager } from './components/ModelProviderManager'
import OutputModal from './components/OutputModal'
import { cancelRun, checkApiHealth, createRun, decideRun, getRun, listModelProviders, listRuns, saveWorkflow, subscribeToRun, validateWorkflow, type ApprovalRequest, type ModelProvider, type NodeRun, type RunStatus, type RunStreamEvent, type RunSummary, type SavedWorkflow } from './lib/api'
import { addProjectWritebackBeforeEnds, DRAFT_KEY, initialWorkflow, loadWorkflow, makeEdge, makeNode, nodeMeta, parseWorkflow, serializeWorkflow, validateWorkflowData } from './lib/workflow'
import { applyProjectChanges, chooseProjectDirectory as pickProjectDirectory, readProjectFiles, type ProjectDirectoryHandle, type ProjectFileChange } from './lib/projectFiles'
import type { CanvasNode, NodeData, NodeKind, RunEvent } from './types/workflow'

const WORKFLOW_ID_KEY = 'agent-canvas:workflow-id:v2'
const WORKFLOW_NAME_KEY = 'agent-canvas:workflow-name:v2'
const WORKFLOW_VERSION_KEY = 'agent-canvas:workflow-version:v2'
const DEFAULT_REQUIREMENT = '设计一个便于团队协作的知识库搜索方案，并列出核心实现步骤'
const ACTIVE_RUN_STATUSES = new Set<RunStatus>(['queued', 'running', 'waiting_approval'])

function isActiveRun(status: RunStatus) {
  return ACTIVE_RUN_STATUSES.has(status)
}

type NodeOutputSnapshot = {
  status: string
  input?: unknown
  output?: unknown
  error?: unknown
  attempt?: number
}

function snapshotsFromNodeRuns(nodeRuns: NodeRun[]) {
  return nodeRuns.reduce<Record<string, NodeOutputSnapshot>>((snapshots, nodeRun) => {
    snapshots[nodeRun.node_id] = {
      status: nodeRun.status,
      input: nodeRun.input,
      output: nodeRun.output ?? undefined,
      error: nodeRun.error ?? undefined,
      attempt: nodeRun.attempt,
    }
    return snapshots
  }, {})
}

function eventTone(type: string): RunEvent['tone'] {
  if (type === 'run.completed') return 'success'
  if (type === 'approval.required' || type === 'node.failed' || type === 'run.manual' || type === 'run.failed' || type === 'run.rejected') return 'warning'
  return 'neutral'
}

function matchesProjectChanges(nodeInput: Record<string, unknown>, changes: ProjectFileChange[]) {
  const upstream = nodeInput.upstream
  if (typeof upstream !== 'object' || upstream === null) return false
  const source = Object.values(upstream as Record<string, unknown>).flatMap((output) => {
    if (typeof output !== 'object' || output === null) return []
    const data = (output as Record<string, unknown>).data
    if (typeof data !== 'object' || data === null) return []
    const record = data as Record<string, unknown>
    if (Array.isArray(record.changes)) return record.changes
    return typeof record.filename === 'string' && typeof record.content === 'string'
      ? [{ path: record.filename, content: record.content, encoding: record.encoding }]
      : []
  })
  return source.length === changes.length && source.every((item, index) => {
    if (typeof item !== 'object' || item === null) return false
    const record = item as Record<string, unknown>
    return record.path === changes[index].path
      && (record.content ?? record.proposed_content) === changes[index].proposed_content
      && (record.encoding ?? changes[index].original_encoding ?? 'utf-8') === changes[index].encoding
  })
}

export default function App() {
  const [initial] = useState(loadWorkflow)
  const [nodes, setNodes, onNodesChange] = useNodesState<CanvasNode>(initial.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initial.edges)
  const [flow, setFlow] = useState<ReactFlowInstance<CanvasNode, Edge> | null>(null)
  const [selectedId, setSelectedId] = useState(initial.nodes.find((node) => node.data.kind === 'start')?.id ?? initial.nodes[0]?.id ?? '')
  const [activeTab, setActiveTab] = useState<'config' | 'runs'>('config')
  const [toast, setToast] = useState('')
  const [savedAt, setSavedAt] = useState(initial.restored ? '已恢复本地草稿' : '本地草稿已同步')
  const [workflowName, setWorkflowName] = useState(localStorage.getItem(WORKFLOW_NAME_KEY) ?? '多 AI 协作工作流')
  const [workflowVersion, setWorkflowVersion] = useState(Number(localStorage.getItem(WORKFLOW_VERSION_KEY)) || undefined)
  const [currentWorkflowId, setCurrentWorkflowId] = useState(localStorage.getItem(WORKFLOW_ID_KEY) ?? undefined)
  const [apiStatus, setApiStatus] = useState<'idle' | 'ok' | 'offline'>('idle')
  const [events, setEvents] = useState<RunEvent[]>([])
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [runId, setRunId] = useState<string | null>(null)
  const [runStatus, setRunStatus] = useState<RunStatus | null>(null)
  const [nodeOutputSnapshots, setNodeOutputSnapshots] = useState<Record<string, NodeOutputSnapshot>>({})
  const [outputNodeId, setOutputNodeId] = useState<string | null>(null)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [requirement, setRequirement] = useState(DEFAULT_REQUIREMENT)
  const [approval, setApproval] = useState<ApprovalRequest | null>(null)
  const [decisionBusy, setDecisionBusy] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [activeEdgeId, setActiveEdgeId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [showWorkflowManager, setShowWorkflowManager] = useState(false)
  const [showModelManager, setShowModelManager] = useState(false)
  const [projectDirectory, setProjectDirectory] = useState<ProjectDirectoryHandle | null>(null)
  const [projectDirectoryName, setProjectDirectoryName] = useState('')
  const [projectDirectoryError, setProjectDirectoryError] = useState(false)
  const [modelProviders, setModelProviders] = useState<ModelProvider[]>([])
  const closeModelManager = useCallback(() => setShowModelManager(false), [])
  const eventSourceClose = useRef<(() => void) | null>(null)
  const streamGeneration = useRef(0)
  const runIdRef = useRef<string | null>(null)
  const projectDirectoryRef = useRef<ProjectDirectoryHandle | null>(null)
  const workflowId = useRef(localStorage.getItem(WORKFLOW_ID_KEY) ?? undefined)
  const nodesRef = useRef(nodes)
  const edgesRef = useRef(edges)
  const running = runStatus !== null && isActiveRun(runStatus)
  const selected = nodes.find((node) => node.id === selectedId) ?? null

  const refreshModelProviders = useCallback(async () => {
    try {
      const result = await listModelProviders()
      setModelProviders(result.items)
    } catch {
      // 允许画布在后端离线时继续编辑；服务恢复后再加载模型列表。
    }
  }, [])

  useEffect(() => {
    let active = true
    void listModelProviders().then(({ items }) => {
      if (active) setModelProviders(items)
    }).catch(() => {
      // 允许画布在后端离线时继续编辑；服务恢复后再加载模型列表。
    })
    return () => { active = false }
  }, [])

  const notify = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast(''), 2800)
  }, [])

  const chooseProjectFolder = useCallback(async () => {
    try {
      const directory = await pickProjectDirectory()
      projectDirectoryRef.current = directory
      setProjectDirectory(directory)
      setProjectDirectoryName(directory.name)
      setProjectDirectoryError(false)
      const result = addProjectWritebackBeforeEnds({ nodes, edges })
      if (result.inserted) {
        setNodes(result.graph.nodes)
        setEdges(result.graph.edges)
        notify('已授权项目目录读写权限，并在流程末尾添加了文件写回节点')
      } else {
        notify('已授权项目目录完整读写权限')
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      notify(error instanceof Error ? error.message : '读取项目目录失败')
    }
  }, [edges, nodes, notify, setEdges, setNodes])

  const refreshRuns = useCallback(async () => {
    try {
      const result = await listRuns()
      setRuns(result.items)
      setApiStatus('ok')
      return result.items
    } catch {
      setApiStatus('offline')
      return []
    }
  }, [])

  const handleRunEvent = useCallback((event: RunStreamEvent) => {
    const { type, payload } = event
    const nodeId = typeof payload.node_id === 'string' ? payload.node_id : null
    const currentNode = nodesRef.current.find((node) => node.id === nodeId)
    const nodeTitle = currentNode?.data.title ?? (typeof payload.kind === 'string' && payload.kind in nodeMeta ? nodeMeta[payload.kind as NodeKind].label : '工作流节点')
    if (nodeId && type === 'node.started') {
      setNodeOutputSnapshots((current) => ({
        ...current,
        [nodeId]: {
          ...current[nodeId],
          status: 'running',
          input: payload.input,
          output: undefined,
          error: undefined,
          attempt: typeof payload.attempt === 'number' ? payload.attempt : current[nodeId]?.attempt,
        },
      }))
    } else if (nodeId && type === 'node.completed') {
      setNodeOutputSnapshots((current) => ({
        ...current,
        [nodeId]: {
          ...current[nodeId],
          status: payload.status === 'rejected' ? 'rejected' : 'success',
          output: payload.output,
          error: undefined,
          attempt: typeof payload.attempt === 'number' ? payload.attempt : current[nodeId]?.attempt,
        },
      }))
    } else if (nodeId && type === 'node.failed') {
      setNodeOutputSnapshots((current) => ({
        ...current,
        [nodeId]: {
          ...current[nodeId],
          status: 'failed',
          error: payload.error,
          attempt: typeof payload.attempt === 'number' ? payload.attempt : current[nodeId]?.attempt,
        },
      }))
    }
    let title = type
    let detail = ''

    if (type === 'run.started') {
      title = '运行已提交'
      detail = '后端已接收工作流快照，正在启动执行。'
    } else if (type === 'node.started') {
      const attempt = typeof payload.attempt === 'number' ? payload.attempt : 1
      title = `${nodeTitle}开始`
      detail = `第 ${attempt} 轮执行中。`
      if (nodeId) setNodes((current) => current.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, status: 'running' } } : node))
    } else if (type === 'node.completed') {
      const resultStatus = payload.status === 'rejected' ? 'failed' : 'success'
      const output = typeof payload.output === 'object' && payload.output !== null ? payload.output as Record<string, unknown> : {}
      const data = typeof output.data === 'object' && output.data !== null ? output.data as Record<string, unknown> : {}
      title = `${nodeTitle}${resultStatus === 'failed' ? '已驳回' : '完成'}`
      detail = typeof data.message === 'string'
        ? data.message
        : currentNode?.data.kind === 'condition'
          ? `判断结果：${data.passed === true ? '通过' : '未通过'}。`
          : `节点输出已保存，执行器：${String((output.meta as Record<string, unknown> | undefined)?.executor ?? 'agent')}。`
      if (nodeId) setNodes((current) => current.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, status: resultStatus } } : node))
      if (resultStatus === 'failed') {
        setRunStatus('rejected')
        setApproval(null)
        window.setTimeout(() => { void refreshRuns() }, 0)
      }
    } else if (type === 'node.failed') {
      const error = typeof payload.error === 'object' && payload.error !== null ? payload.error as Record<string, unknown> : {}
      title = `${nodeTitle}失败`
      detail = typeof error.message === 'string' ? error.message : '节点执行失败。'
      if (nodeId) setNodes((current) => current.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, status: 'failed' } } : node))
    } else if (type === 'edge.traversed') {
      const source = typeof payload.source === 'string' ? payload.source : ''
      const target = typeof payload.target === 'string' ? payload.target : ''
      const port = typeof payload.port === 'string' ? payload.port : 'next'
      const edge = edgesRef.current.find((item) => item.source === source && item.target === target && (item.sourceHandle ?? 'next') === port)
      setActiveEdgeId(edge?.id ?? null)
      title = `流转至 ${nodesRef.current.find((node) => node.id === target)?.data.title ?? '下一个节点'}`
      detail = port === 'true' ? '判断结果：通过。' : port === 'false' ? '判断结果：失败，沿返工出口继续。' : '后端已沿此连线推进流程。'
    } else if (type === 'approval.required') {
      const spec = typeof payload.spec === 'object' && payload.spec !== null ? payload.spec as ApprovalRequest['spec'] : null
      setRunStatus('waiting_approval')
      const changes = Array.isArray(spec?.project_changes) ? spec.project_changes : []
      const folder = projectDirectoryRef.current
      if (changes.length > 0 && folder) {
        setApproval(null)
        setDecisionBusy(true)
        title = '正在写回项目文件'
        detail = `目录读写权限已授权，正在写入 ${changes.length} 个文件。`
        void (async () => {
          try {
            const activeRunId = runIdRef.current
            if (!activeRunId) throw new Error('当前工作流运行已结束')
            const currentRun = await getRun(activeRunId)
            const currentNode = [...currentRun.node_runs].reverse().find((item) => item.node_id === payload.node_id && item.status === 'running')
            if (currentRun.status !== 'waiting_approval' || currentRun.current_node_id !== payload.node_id || !currentNode || !matchesProjectChanges(currentNode.input, changes)) {
              setRunStatus(currentRun.status)
              return
            }
            const paths = await applyProjectChanges(folder, changes)
            const result = await decideRun(activeRunId, 'approve', [])
            setRunStatus(result.status)
            setApproval(null)
            notify(`已将 ${paths.length} 个文件写入授权目录`)
          } catch (error) {
            setApproval({ node_id: typeof payload.node_id === 'string' ? payload.node_id : '', spec })
            notify(error instanceof Error ? `自动写回失败，请检查改动后重试：${error.message}` : '自动写回失败，请检查改动后重试')
          } finally {
            setDecisionBusy(false)
          }
        })()
      } else {
        setApproval({ node_id: typeof payload.node_id === 'string' ? payload.node_id : '', spec })
        title = '等待人工审批'
        detail = spec?.summary ?? '检查该节点收到的输入并决定是否继续。'
      }
    } else if (type === 'approval.decided') {
      const approved = payload.decision === 'approve'
      setRunStatus(approved ? 'running' : 'rejected')
      setApproval(null)
      title = approved ? '审批已通过' : '审批已驳回'
      detail = Array.isArray(payload.acceptance_criteria)
        ? `确认了 ${payload.acceptance_criteria.length} 项验收标准。`
        : approved ? '后端已恢复工作流执行。' : '后端已停止后续执行。'
    } else {
      const terminalStatus: Partial<Record<string, RunStatus>> = {
        'run.completed': 'completed', 'run.manual': 'manual', 'run.rejected': 'rejected',
        'run.cancelled': 'cancelled', 'run.failed': 'failed', 'run.interrupted': 'interrupted', 'run.timeout': 'manual',
      }
      const mappedStatus = terminalStatus[type]
      if (mappedStatus) {
        setRunStatus(mappedStatus)
        setApproval(null)
        setActiveEdgeId(null)
        if (mappedStatus === 'failed') setNodes((current) => current.map((node) => node.data.status === 'running' ? { ...node, data: { ...node.data, status: 'failed' } } : node))
        title = mappedStatus === 'completed' ? '运行完成' : mappedStatus === 'cancelled' ? '运行已取消' : mappedStatus === 'rejected' ? '审批已驳回' : mappedStatus === 'manual' ? '需要人工处理' : mappedStatus === 'interrupted' ? '运行已中断' : '运行失败'
        const runError = typeof payload.error === 'object' && payload.error !== null
          ? payload.error as Record<string, unknown>
          : null
        const errorMessage = typeof runError?.message === 'string'
          ? runError.message
          : typeof payload.error === 'string' ? payload.error : null
        detail = typeof payload.reason === 'string'
          ? payload.reason
          : errorMessage ?? (mappedStatus === 'completed' ? '工作流已到达交付节点。' : '后端已结束本次运行。')
        window.setTimeout(() => { void refreshRuns() }, 0)
      } else {
        title = '工作流事件'
        detail = JSON.stringify(payload)
      }
    }

    setEvents((current) => {
      if (current.some((item) => item.id === event.id)) return current
      const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(event.receivedAt)
      return [{
        id: event.id,
        type,
        title,
        detail,
        time,
        tone: eventTone(type),
        input: payload.input,
        output: payload.output,
        error: payload.error,
      }, ...current].slice(0, 100)
    })
  }, [notify, refreshRuns, setNodes])

  useEffect(() => {
    nodesRef.current = nodes
    edgesRef.current = edges
  }, [edges, nodes])

  const openRun = useCallback(async (id: string, knownRun?: RunSummary) => {
    const generation = ++streamGeneration.current
    eventSourceClose.current?.()
    eventSourceClose.current = null
    runIdRef.current = id
    setRunId(id)
    setRunStatus(knownRun?.status ?? 'queued')
    setElapsedSeconds(0)
    setEvents([])
    setNodeOutputSnapshots({})
    setApproval(null)
    setActiveEdgeId(null)
    setNodes((current) => current.map((node) => ({ ...node, data: { ...node.data, status: 'idle' } })))
    try {
      const detail = await getRun(id)
      if (generation !== streamGeneration.current) return
      setRunStatus(detail.status)
      setNodeOutputSnapshots(snapshotsFromNodeRuns(detail.node_runs))
      const startedAt = Date.parse(detail.created_at)
      const endedAt = isActiveRun(detail.status) ? Date.now() : Date.parse(detail.updated_at)
      setElapsedSeconds(Math.max(0, Math.floor((endedAt - startedAt) / 1000)))
      const latestNodeStatus = new Map<string, string>()
      detail.node_runs.forEach((nodeRun) => latestNodeStatus.set(nodeRun.node_id, nodeRun.status))
      setNodes((current) => current.map((node) => {
        const status = latestNodeStatus.get(node.id)
        const normalized = status === 'running' ? 'running' : status === 'success' || status === 'completed' ? 'success' : status === 'failed' || status === 'rejected' ? 'failed' : 'idle'
        return { ...node, data: { ...node.data, status: normalized } }
      }))
      if (isActiveRun(detail.status)) setActiveTab('runs')
      eventSourceClose.current = subscribeToRun(id, {
        onOpen: () => setApiStatus('ok'),
        onError: (closed) => { if (closed) setApiStatus('offline') },
        onEvent: handleRunEvent,
      })
      setApiStatus('ok')
    } catch (error) {
      if (generation === streamGeneration.current) {
        setApiStatus('offline')
        notify(error instanceof Error ? error.message : '无法读取运行记录')
      }
    }
  }, [handleRunEvent, notify, setNodes])

  useEffect(() => {
    void checkApiHealth().then(() => setApiStatus('ok')).catch(() => setApiStatus('offline'))
    void listRuns().then((result) => {
      setRuns(result.items)
      setApiStatus('ok')
      const activeRun = result.items.find((run) => isActiveRun(run.status))
      if (activeRun) void openRun(activeRun.id, activeRun)
    }).catch(() => setApiStatus('offline'))
    return () => {
      streamGeneration.current += 1
      eventSourceClose.current?.()
    }
  }, [openRun])

  useEffect(() => {
    if (!running) return
    const interval = window.setInterval(() => setElapsedSeconds((seconds) => seconds + 1), 1000)
    return () => window.clearInterval(interval)
  }, [running])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(serializeWorkflow(nodes, edges)))
        setSavedAt('本地草稿已同步')
      } catch {
        setSavedAt('本地空间不足')
      }
    }, 700)
    return () => window.clearTimeout(timer)
  }, [nodes, edges])

  const persist = useCallback(async () => {
    const draft = serializeWorkflow(nodes, edges)
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft))
    setSaving(true)
    try {
      const saved = await saveWorkflow(draft, workflowId.current, workflowName)
      workflowId.current = saved.id
      setCurrentWorkflowId(saved.id)
      setWorkflowVersion(saved.version)
      localStorage.setItem(WORKFLOW_ID_KEY, saved.id)
      localStorage.setItem(WORKFLOW_NAME_KEY, workflowName)
      localStorage.setItem(WORKFLOW_VERSION_KEY, String(saved.version))
      setSavedAt(`服务端版本 v${saved.version}`)
      setApiStatus('ok')
      notify(`工作流已保存到服务端（v${saved.version}）`)
    } catch (error) {
      setApiStatus('offline')
      notify(error instanceof Error ? error.message : '服务端保存失败，本地草稿仍已保存')
    } finally {
      setSaving(false)
    }
  }, [edges, nodes, notify, workflowName])

  const loadManagedWorkflow = useCallback((workflow: SavedWorkflow) => {
    const graph = parseWorkflow(workflow.graph)
    setNodes(graph.nodes)
    setEdges(graph.edges)
    setSelectedId(graph.nodes[0]?.id ?? '')
    setActiveEdgeId(null)
    workflowId.current = workflow.id
    setCurrentWorkflowId(workflow.id)
    setWorkflowName(workflow.name)
    setWorkflowVersion(workflow.version)
    localStorage.setItem(WORKFLOW_ID_KEY, workflow.id)
    localStorage.setItem(WORKFLOW_NAME_KEY, workflow.name)
    localStorage.setItem(WORKFLOW_VERSION_KEY, String(workflow.version))
    setSavedAt(`已加载版本 v${workflow.version}`)
    setShowWorkflowManager(false)
  }, [setEdges, setNodes])

  const renameManagedWorkflow = useCallback((id: string, name: string) => {
    if (workflowId.current !== id) return
    setWorkflowName(name)
    localStorage.setItem(WORKFLOW_NAME_KEY, name)
  }, [])

  const connect = useCallback((connection: Connection) => {
    if (!connection.source || !connection.target || connection.source === connection.target) return
    setEdges((current) => addEdge(makeEdge(crypto.randomUUID(), connection.source!, connection.target!, connection.sourceHandle ?? 'next'), current))
  }, [setEdges])

  const createNode = useCallback((kind: NodeKind, point?: { x: number; y: number }) => {
    const position = point ?? flow?.screenToFlowPosition({ x: window.innerWidth * 0.48, y: window.innerHeight * 0.48 }) ?? { x: 600, y: 400 }
    const node = makeNode(crypto.randomUUID(), kind, position.x, position.y)
    setNodes((current) => [...current, node])
    setSelectedId(node.id)
    setActiveTab('config')
  }, [flow, setNodes])

  const updateSelected = useCallback((patch: Partial<NodeData>) => {
    if (selectedId) setNodes((current) => current.map((node) => node.id === selectedId ? { ...node, data: { ...node.data, ...patch } } : node))
  }, [selectedId, setNodes])

  const exportJson = useCallback(() => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(serializeWorkflow(nodes, edges), null, 2)], { type: 'application/json' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'agent-canvas-workflow.json'
    anchor.click()
    URL.revokeObjectURL(url)
    notify('工作流 JSON 已导出')
  }, [edges, nodes, notify])

  const copyJson = useCallback(() => {
    void navigator.clipboard.writeText(JSON.stringify(serializeWorkflow(nodes, edges), null, 2))
    notify('JSON 已复制')
  }, [edges, nodes, notify])

  const importJson = useCallback(async (file: File) => {
    try {
      const restored = parseWorkflow(JSON.parse(await file.text()))
      setNodes(restored.nodes)
      setEdges(restored.edges)
      setSelectedId(restored.nodes[0]?.id ?? '')
      notify(`已导入 ${restored.nodes.length} 个节点`)
    } catch (error) {
      notify(error instanceof Error ? error.message : '文件读取失败')
    }
  }, [notify, setEdges, setNodes])

  const validate = useCallback(async () => {
    const draft = serializeWorkflow(nodes, edges)
    const errors = validateWorkflowData(draft)
    if (errors.length) { notify(errors[0]); return }
    try {
      const result = await validateWorkflow(draft)
      setApiStatus('ok')
      if (!result.valid) throw new Error(result.errors?.[0] ?? '后端结构校验未通过')
      notify('后端结构校验通过')
    } catch (error) {
      setApiStatus('offline')
      notify(error instanceof Error ? error.message : '后端校验服务当前未连接')
    }
  }, [edges, nodes, notify])

  const startRun = useCallback(async () => {
    if (running) return
    if (!projectDirectory) {
      setProjectDirectoryError(true)
      const startNode = nodes.find((node) => node.data.kind === 'start')
      if (startNode) setSelectedId(startNode.id)
      setActiveTab('config')
      notify('请先在开始节点选择项目文件夹，再运行工作流')
      return
    }
    const prepared = addProjectWritebackBeforeEnds({ nodes, edges })
    if (prepared.inserted) {
      setNodes(prepared.graph.nodes)
      setEdges(prepared.graph.edges)
    }
    const draft = serializeWorkflow(prepared.graph.nodes, prepared.graph.edges)
    const errors = validateWorkflowData(draft)
    if (errors.length) { notify(errors[0]); return }
    if (!requirement.trim()) { notify('请填写本次需求'); return }
    setActiveTab('runs')
    setRunStatus('queued')
    runIdRef.current = null
    setRunId(null)
    setElapsedSeconds(0)
    setEvents([])
    setNodeOutputSnapshots({})
    setApproval(null)
    setActiveEdgeId(null)
    setNodes((current) => current.map((node) => ({ ...node, data: { ...node.data, status: 'idle' } })))
    try {
      const writebackNodes = draft.nodes.filter((node) => node.kind === 'project_apply')
      for (const writeback of writebackNodes) {
        for (const edge of draft.edges.filter((item) => item.target === writeback.id)) {
          const source = draft.nodes.find((node) => node.id === edge.source && node.kind === 'agent')
          if (!source) continue
          const prompt = typeof source.config.prompt === 'string' ? source.config.prompt.trim() : ''
          source.config.prompt = [
            prompt,
            '本次运行已授权读写用户选择的项目目录。请根据任务和 project_files 直接完成实现，并返回所有需新建或修改文件的完整内容。',
            '输出 JSON 对象，格式为 {"changes":[{"path":"index.html","content":"完整文件内容","encoding":"utf-8"}]}。path 必须是项目目录内的相对路径。HTML 文件必须将完整源码放在 changes[].content 中，不要只返回 html、filename/content/status，不要声称缺少文件系统工具，也不要省略完整文件内容。',
          ].filter(Boolean).join('\n\n')
        }
      }
      const projectContext = projectDirectory
        ? await readProjectFiles(projectDirectory)
        : []
      const created = await createRun(draft, requirement.trim(), workflowName, projectContext)
      setApiStatus('ok')
      await refreshRuns()
      void openRun(created.id)
      notify('后端已开始执行工作流')
    } catch (error) {
      setRunStatus(null)
      setApiStatus('offline')
      notify(error instanceof Error ? error.message : '无法启动后端运行')
    }
  }, [edges, nodes, notify, openRun, projectDirectory, refreshRuns, requirement, running, setEdges, setNodes, workflowName])

  const stopRun = useCallback(async () => {
    if (!runId) return
    try {
      await cancelRun(runId)
      setRunStatus('cancelled')
      setApproval(null)
      setApiStatus('ok')
      notify('已向后端发送取消请求')
    } catch (error) {
      notify(error instanceof Error ? error.message : '取消运行失败')
    }
  }, [notify, runId])

  const submitDecision = useCallback(async (decision: 'approve' | 'reject', criteria: string[]) => {
    if (!runId) return
    setDecisionBusy(true)
    try {
      if (decision === 'approve' && approval?.spec?.project_changes) {
        if (!projectDirectory) throw new Error('请重新在开始节点选择项目文件夹后再确认写回')
        await applyProjectChanges(projectDirectory, approval.spec.project_changes)
      }
      const result = await decideRun(runId, decision, criteria)
      setRunStatus(result.status)
      setApproval(null)
      notify(decision === 'approve' ? '审批已通过，后端继续执行' : '已驳回本次运行')
    } catch (error) {
      notify(error instanceof Error ? error.message : '审批提交失败')
    } finally {
      setDecisionBusy(false)
    }
  }, [approval, notify, projectDirectory, runId])

  const resetWorkflow = useCallback(() => {
    const next = initialWorkflow()
    setNodes(next.nodes)
    setEdges(next.edges)
    setSelectedId(next.nodes.find((node) => node.data.kind === 'start')?.id ?? '')
    setActiveEdgeId(null)
    notify('已恢复示例工作流')
  }, [notify, setEdges, setNodes])

  const deleteSelected = useCallback(() => {
    if (!selected) return
    setNodes((current) => current.filter((node) => node.id !== selected.id))
    setEdges((current) => current.filter((edge) => edge.source !== selected.id && edge.target !== selected.id))
    setSelectedId('')
  }, [selected, setEdges, setNodes])

  const openNodeOutput = useCallback((nodeId: string) => {
    setOutputNodeId(nodeId)
  }, [])
  const outputNode = outputNodeId ? nodes.find((node) => node.id === outputNodeId) : null
  const outputSnapshot = outputNodeId ? nodeOutputSnapshots[outputNodeId] : undefined

  return <main className="app-shell">
    <HeaderBar
      workflowName={workflowName}
      savedAt={saving ? '正在保存到服务端…' : savedAt}
      running={running}
      onImport={importJson}
      onExport={exportJson}
      onValidate={validate}
      onRun={startRun}
      onCancel={stopRun}
      onToggleHistory={() => setShowHistory((value) => !value)}
      onManageWorkflow={() => setShowWorkflowManager(true)}
    />
    <div className="workspace">
      <NodePalette
        onCreateNode={(kind) => createNode(kind)}
        onRestoreExample={resetWorkflow}
        onOpenRuns={() => setActiveTab('runs')}
        onOpenModels={() => setShowModelManager(true)}
        onOpenWorkflows={() => setShowWorkflowManager(true)}
      />
      <WorkflowCanvas
        workflowName={workflowName}
        nodes={nodes}
        edges={edges}
        activeEdgeId={activeEdgeId}
        apiStatus={apiStatus}
        flow={flow}
        setFlow={setFlow}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        setEdges={setEdges}
        onConnect={connect}
        onSelectNode={(nodeId) => { setSelectedId(nodeId); setActiveTab('config') }}
        onOpenNodeOutput={openNodeOutput}
        onClearSelection={() => setSelectedId('')}
        onCreateNode={(kind) => createNode(kind)}
        onDropNode={(kind, point) => createNode(kind, point)}
        onPersist={() => { void persist() }}
        onCopyJson={copyJson}
        onNotify={notify}
        onRestoreExample={resetWorkflow}
      />
      <NodeInspector
        selected={selected}
        modelProviders={modelProviders}
        activeTab={activeTab}
        running={running}
        runId={runId}
        runStatus={runStatus}
        elapsedSeconds={elapsedSeconds}
        requirement={requirement}
        approval={approval}
        decisionBusy={decisionBusy}
        events={events}
        runs={runs}
        showHistory={showHistory}
        setActiveTab={setActiveTab}
        setShowHistory={setShowHistory}
        onDeleteSelected={deleteSelected}
        updateSelected={updateSelected}
        onRun={startRun}
        onCancel={stopRun}
        onDecision={submitDecision}
        onRequirementChange={setRequirement}
        onSelectRun={(run) => { void openRun(run.id, run) }}
        onExportJson={exportJson}
        onNotify={notify}
        onOpenModels={() => setShowModelManager(true)}
        projectDirectoryName={projectDirectoryName}
        onChooseProjectDirectory={() => void chooseProjectFolder()}
        projectDirectoryError={projectDirectoryError}
      />
    </div>
    <WorkflowManager
      open={showWorkflowManager}
      currentWorkflowId={currentWorkflowId}
      currentVersion={workflowVersion}
      onClose={() => setShowWorkflowManager(false)}
      onLoad={loadManagedWorkflow}
      onRename={renameManagedWorkflow}
    />
    <ModelProviderManager
      open={showModelManager}
      onClose={closeModelManager}
      onChanged={() => { void refreshModelProviders() }}
    />
    <OutputModal
      open={outputNodeId !== null}
      nodeTitle={outputNode?.data.title ?? '节点输出'}
      status={outputSnapshot?.status}
      input={outputSnapshot?.input}
      output={outputSnapshot?.output}
      error={outputSnapshot?.error}
      onClose={() => setOutputNodeId(null)}
    />
    <AnimatePresence>{toast && <motion.div className="toast" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}><CheckCircle2 size={15} />{toast}</motion.div>}</AnimatePresence>
  </main>
}
