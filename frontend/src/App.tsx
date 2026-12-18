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
import { API_BASE, DRAFT_KEY, initialWorkflow, loadWorkflow, makeEdge, makeNode, nodeMeta, parseWorkflow, serializeWorkflow, validateWorkflowData } from './lib/workflow'
import type { CanvasNode, NodeData, NodeKind, RunEvent } from './types/workflow'

export default function App() {
  const [initial] = useState(loadWorkflow)
  const [nodes, setNodes, onNodesChange] = useNodesState<CanvasNode>(initial.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initial.edges)
  const [flow, setFlow] = useState<ReactFlowInstance<CanvasNode, Edge> | null>(null)
  const [selectedId, setSelectedId] = useState(initial.nodes.find((node) => node.data.role === 'developer')?.id ?? initial.nodes[0]?.id ?? '')
  const [activeTab, setActiveTab] = useState<'config' | 'runs'>('config')
  const [toast, setToast] = useState('')
  const [savedAt, setSavedAt] = useState(initial.restored ? '已恢复本地草稿' : '本地草稿已同步')
  const [running, setRunning] = useState(false)
  const [apiStatus, setApiStatus] = useState<'idle' | 'ok' | 'offline'>('idle')
  const [events, setEvents] = useState<RunEvent[]>([])
  const [runCount, setRunCount] = useState(12)
  const [showHistory, setShowHistory] = useState(false)
  const [activeEdgeId, setActiveEdgeId] = useState<string | null>(null)
  const timers = useRef<number[]>([])
  const selected = nodes.find((node) => node.id === selectedId) ?? null

  const notify = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast(''), 2800)
  }, [])

  useEffect(() => () => timers.current.forEach(window.clearTimeout), [])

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

  const persist = useCallback(() => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(serializeWorkflow(nodes, edges)))
    setSavedAt(`已保存 ${new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(new Date())}`)
  }, [edges, nodes])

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
      const response = await fetch(`${API_BASE}/workflows/validate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft),
      })
      if (!response.ok) throw new Error('接口拒绝了工作流数据')
      setApiStatus('ok')
      notify('后端结构校验通过')
    } catch {
      setApiStatus('offline')
      notify('前端基础检查通过；后端校验服务当前未连接')
    }
  }, [edges, nodes, notify])

  const addEvent = useCallback((title: string, detail: string, tone: RunEvent['tone'] = 'neutral') => {
    const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date())
    setEvents((current) => [{ id: crypto.randomUUID(), title, detail, time, tone }, ...current].slice(0, 30))
  }, [])

  const runDemo = useCallback(() => {
    if (running) return
    setActiveTab('runs')
    setRunCount((count) => count + 1)
    setEvents([])
    setRunning(true)
    setActiveEdgeId(null)
    setNodes((current) => current.map((node) => ({ ...node, data: { ...node.data, status: 'idle' } })))
    addEvent('前端演示已启动', '模拟数据，不调用真实 AI 或后端执行器。', 'warning')
    const path = ['start', 'product', 'approval', 'developer', 'browser-test', 'condition', 'retry', 'developer', 'browser-test', 'condition', 'end']
    path.forEach((id, index) => {
      const timer = window.setTimeout(() => {
        const previousId = path[index - 1]
        const nextId = path[index + 1]
        const flowEdge = edges.find((edge) =>
          index === 0
            ? edge.source === id && edge.target === nextId
            : edge.source === previousId && edge.target === id,
        )
        setActiveEdgeId(flowEdge?.id ?? null)
        const failedTest = index === 5
        setNodes((current) => current.map((node) => {
          if (node.id === id) return { ...node, data: { ...node.data, status: 'running' } }
          if (index > 0 && node.id === path[index - 1]) return { ...node, data: { ...node.data, status: failedTest ? 'failed' : 'success' } }
          return node
        }))
        const currentNode = nodes.find((node) => node.id === id)
        addEvent(nodeMeta[currentNode?.data.kind ?? 'start'].label,
          id === 'retry' ? '检测到失败证据，开始有限返工。' : id === 'end' ? '模拟流程已交付。' : '正在执行模拟步骤。',
          id === 'retry' ? 'warning' : 'neutral')
        if (index === path.length - 1) {
          const finish = window.setTimeout(() => {
            setNodes((current) => current.map((node) => path.includes(node.id) ? { ...node, data: { ...node.data, status: 'success' } } : node))
            setActiveEdgeId(null)
            setRunning(false)
            addEvent('演示完成', '第一次测试失败，返工后通过。', 'success')
            notify('模拟运行完成：失败 → 返工 → 通过')
          }, 450)
          timers.current.push(finish)
        }
      }, 900 * index)
      timers.current.push(timer)
    })
  }, [addEvent, edges, nodes, notify, running, setNodes])

  const resetWorkflow = useCallback(() => {
    const next = initialWorkflow()
    setNodes(next.nodes)
    setEdges(next.edges)
    setSelectedId(next.nodes.find((node) => node.data.role === 'developer')?.id ?? '')
    setActiveEdgeId(null)
    notify('已恢复示例工作流')
  }, [notify, setEdges, setNodes])

  const deleteSelected = useCallback(() => {
    if (!selected) return
    setNodes((current) => current.filter((node) => node.id !== selected.id))
    setEdges((current) => current.filter((edge) => edge.source !== selected.id && edge.target !== selected.id))
    setSelectedId('')
  }, [selected, setEdges, setNodes])

  return <main className="app-shell">
    <HeaderBar
      savedAt={savedAt}
      running={running}
      onImport={importJson}
      onExport={exportJson}
      onValidate={validate}
      onRun={runDemo}
      onToggleHistory={() => setShowHistory((value) => !value)}
    />
    <div className="workspace">
      <NodePalette
        onCreateNode={(kind) => createNode(kind)}
        onRestoreExample={resetWorkflow}
        onOpenRuns={() => setActiveTab('runs')}
        onOpenModels={() => notify('模型配置将在后端接入阶段启用')}
      />
      <WorkflowCanvas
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
        onClearSelection={() => setSelectedId('')}
        onCreateNode={(kind) => createNode(kind)}
        onDropNode={(kind, point) => createNode(kind, point)}
        onPersist={persist}
        onCopyJson={copyJson}
        onNotify={notify}
        onRestoreExample={resetWorkflow}
      />
      <NodeInspector
        selected={selected}
        activeTab={activeTab}
        running={running}
        runCount={runCount}
        events={events}
        showHistory={showHistory}
        setActiveTab={setActiveTab}
        setShowHistory={setShowHistory}
        onDeleteSelected={deleteSelected}
        updateSelected={updateSelected}
        onRun={runDemo}
        onClearRuns={() => setEvents([])}
        onExportJson={exportJson}
        onNotify={notify}
      />
    </div>
    <AnimatePresence>{toast && <motion.div className="toast" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}><CheckCircle2 size={15} />{toast}</motion.div>}</AnimatePresence>
  </main>
}
