import { useMemo, useState } from 'react'
import { Background, BackgroundVariant, Controls, MiniMap, ReactFlow, type Edge, type Node, type NodeTypes } from '@xyflow/react'
import { ArrowLeft, Check, CheckCircle2, FileCode2, FolderOpen, LoaderCircle, Play, Settings2, ShieldAlert, Sparkles, X } from 'lucide-react'
import {
  createProjectPlan, implementProjectTask, reviewProjectChanges,
  type ModelProvider, type ProjectContextFile, type ProjectFileChange,
  type ProjectPlan, type ProjectReview,
} from '../lib/api'

type DirectoryEntry = { path: string; handle: FileSystemFileHandle; size: number }
type FileHandleLike = FileSystemFileHandle & { createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }> }
type DirectoryHandleLike = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>
  queryPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>
  requestPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>
  removeEntry(name: string): Promise<void>
}
type PickerWindow = Window & { showDirectoryPicker?: () => Promise<DirectoryHandleLike> }
type StageKey = 'plan' | 'implement' | 'review'
type StageStatus = 'idle' | 'running' | 'success' | 'failed' | 'waiting'
type ModelSelection = { provider_id: string; model_id: string }
type Props = { providers: ModelProvider[]; onBack: () => void; onOpenModels: () => void }

const MAX_FILES = 1000
const MAX_FILE_BYTES = 180 * 1024
const MAX_CONTEXT_BYTES = 80 * 1024
const MAX_CONTEXT_FILES = 50
const MAX_CHANGE_BYTES = 200 * 1024
const MAX_CHANGE_FILES = 50
const SKIP_DIRS = new Set(['.git', '.svn', '.hg', '.ssh', '.aws', '.azure', '.kube', '.config', 'node_modules', 'bower_components', 'dist', 'build', 'coverage', '.next', '.nuxt', '.output', '.venv', 'venv', '__pycache__', '.idea', '.vscode', 'target', 'vendor'])
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.html', '.css', '.scss', '.less', '.json', '.md', '.mdx', '.txt', '.py', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.rb', '.sh', '.ps1', '.sql', '.yaml', '.yml', '.toml', '.ini', '.xml', '.svg', '.graphql', '.proto', '.gitignore', '.editorconfig'])
const SECRET_NAMES = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', '.npmrc', '.pypirc', '.netrc', '.git-credentials', 'token.json', 'auth.json', '.htpasswd'])
const SAFE_ENV = new Set(['.env.example', '.env.sample', '.env.template'])
const TITLES = ['需求与项目', '需求拆解', '生成改动', '独立复核', '用户决策']

function safePath(value: string): string {
  const path = value.trim().replaceAll('\\', '/')
  const parts = path.split('/')
  const name = parts.at(-1)?.toLowerCase() ?? ''
  if (!path || path.startsWith('/') || path.length > 500 || path.includes(':') || Array.from(path).some((c) => c.charCodeAt(0) < 32) || parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`无效的项目相对路径：${value}`)
  if (parts.some((p) => SKIP_DIRS.has(p.toLowerCase()))) throw new Error(`路径属于排除目录：${path}`)
  if ((name.startsWith('.env') && !SAFE_ENV.has(name)) || name.includes('credential') || name.includes('secret') || name.includes('service-account') || name.includes('firebase-adminsdk') || SECRET_NAMES.has(name) || /\.(pem|p12|pfx|key|keystore)$/i.test(name)) throw new Error(`不会处理凭证文件：${path}`)
  return path
}

function isTextCandidate(path: string) {
  const name = path.split('/').at(-1)?.toLowerCase() ?? ''
  const dot = name.lastIndexOf('.')
  return EXTENSIONS.has(dot >= 0 ? name.slice(dot) : name) || ['dockerfile', 'makefile', 'procfile'].includes(name)
}

async function ensurePermission(root: DirectoryHandleLike, mode: 'read' | 'readwrite') {
  const descriptor = { mode }
  if (await root.queryPermission?.(descriptor) === 'granted') return
  if (await root.requestPermission?.(descriptor) !== 'granted') throw new Error(mode === 'read' ? '未获得项目目录读取权限' : '未获得项目目录写入权限')
}

async function scanDirectory(root: DirectoryHandleLike): Promise<DirectoryEntry[]> {
  const result: DirectoryEntry[] = []
  const pending: Array<{ directory: DirectoryHandleLike; prefix: string }> = [{ directory: root, prefix: '' }]
  while (pending.length) {
    const current = pending.pop()!
    for await (const [name, child] of current.directory.entries()) {
      if (child.kind === 'directory') {
        if (!SKIP_DIRS.has(name.toLowerCase())) pending.push({ directory: child as DirectoryHandleLike, prefix: current.prefix ? `${current.prefix}/${name}` : name })
        continue
      }
      const path = current.prefix ? `${current.prefix}/${name}` : name
      try { safePath(path) } catch { continue }
      if (!isTextCandidate(path)) continue
      const handle = child as FileSystemFileHandle
      const file = await handle.getFile()
      if (!file.size || file.size > MAX_FILE_BYTES) continue
      if (result.length >= MAX_FILES) throw new Error(`可分析文件超过 ${MAX_FILES} 个，请缩小项目目录范围`)
      if (new Uint8Array(await file.slice(0, Math.min(4096, file.size)).arrayBuffer()).includes(0)) continue
      result.push({ path, handle, size: file.size })
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path))
}

async function readEntry(entry: DirectoryEntry): Promise<string> {
  const file = await entry.handle.getFile()
  if (file.size > MAX_FILE_BYTES) throw new Error(`文件超过读取大小限制：${entry.path}`)
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.includes(0)) throw new Error(`不是文本文件：${entry.path}`)
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw new Error(`不是有效 UTF-8 文本：${entry.path}`) }
}

function contextScore(path: string, requirement: string): number {
  const lower = path.toLowerCase()
  const name = lower.split('/').at(-1) ?? lower
  let score = /(^|\/)(readme|agents|contributing)(\.|$)/.test(lower) ? 5 : 0
  if (['package.json', 'pyproject.toml', 'cargo.toml', 'go.mod', 'vite.config.ts', 'tsconfig.json'].includes(name)) score += 4
  for (const token of new Set(requirement.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? [])) if (lower.includes(token)) score += 2
  return score
}

async function readPlanningContext(entries: DirectoryEntry[], requirement: string): Promise<ProjectContextFile[]> {
  const ordered = [...entries].sort((a, b) => contextScore(b.path, requirement) - contextScore(a.path, requirement) || a.path.localeCompare(b.path))
  const result: ProjectContextFile[] = []
  let size = 0
  for (const entry of ordered) {
    if (result.length >= MAX_CONTEXT_FILES) break
    if (size + entry.size > MAX_CONTEXT_BYTES) continue
    const content = await readEntry(entry)
    const byteCount = new TextEncoder().encode(content).byteLength
    if (size + byteCount > MAX_CONTEXT_BYTES) continue
    result.push({ path: entry.path, content })
    size += byteCount
  }
  return result
}

async function readTaskFiles(root: DirectoryHandleLike, entries: DirectoryEntry[], paths: string[], priorChanges: ProjectFileChange[]): Promise<ProjectContextFile[]> {
  await ensurePermission(root, 'read')
  const index = new Map(entries.map((entry) => [entry.path, entry]))
  const prior = new Map(priorChanges.map((change) => [change.path, change]))
  const result: ProjectContextFile[] = []
  let size = 0
  for (const rawPath of paths) {
    const path = safePath(rawPath)
    const previous = prior.get(path)
    if (previous) {
      result.push({ path, content: previous.proposed_content, original_content: previous.original_content })
      size += new TextEncoder().encode(previous.proposed_content).byteLength
      continue
    }
    const entry = index.get(path)
    if (!entry) throw new Error(`计划引用的文件已不存在：${path}`)
    const content = await readEntry(entry)
    result.push({ path, content })
    size += new TextEncoder().encode(content).byteLength
  }
  if (size > MAX_CONTEXT_BYTES) throw new Error('当前任务的目标文件超过 80 KiB 上下文限制')
  return result
}

async function getFileAt(root: DirectoryHandleLike, rawPath: string, create: boolean) {
  const parts = safePath(rawPath).split('/')
  let directory = root
  for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part, { create })
  return { directory, file: await directory.getFileHandle(parts.at(-1)!, { create }) }
}

async function writeText(handle: FileHandleLike, text: string) {
  const writer = await handle.createWritable()
  try { await writer.write(text) } finally { await writer.close() }
}

function defaultSelections(providers: ModelProvider[]): Record<StageKey, ModelSelection> {
  const first = providers[0]
  const selection = first ? { provider_id: first.id, model_id: first.models[0] ?? '' } : { provider_id: '', model_id: '' }
  return { plan: { ...selection }, implement: { ...selection }, review: { ...selection } }
}

type StageNodeData = {
  index: number
  label: string
  subtitle: string
  status: StageStatus
  selected: boolean
  busy: boolean
  providers: ModelProvider[]
  selection?: ModelSelection
  projectName?: string
  fileCount?: number
  requirement?: string
  acceptedCount?: number
  onSelect: () => void
  onChooseDirectory?: () => void
  onRequirementChange?: (value: string) => void
  onSelectionChange?: (value: ModelSelection) => void
  onRun?: () => void
  onApply?: () => void
}
type StageNode = Node<StageNodeData, 'project-stage'>

function ProjectStageNode({ data }: { data: StageNodeData }) {
  const provider = data.providers.find((item) => item.id === data.selection?.provider_id)
  const statusLabel: Record<StageStatus, string> = { idle: '待开始', running: '运行中', success: '已完成', failed: '失败', waiting: '待你决定' }
  return <article className={`project-flow-node stage-${data.index} status-${data.status} ${data.selected ? 'is-selected' : ''}`} onClick={data.onSelect}>
    <div className="project-flow-node-top"><span className="project-flow-index">0{data.index + 1}</span><span className={`project-flow-status is-${data.status}`}><i />{statusLabel[data.status]}</span></div>
    <b className="project-flow-title">{data.label}</b>
    <span className="project-flow-subtitle">{data.subtitle}</span>
    {data.index === 0 && <div className="project-flow-inputs nodrag" onClick={(event) => event.stopPropagation()}>
      <button className="project-folder-button" onClick={data.onChooseDirectory} disabled={data.busy}><FolderOpen size={13} />{data.projectName || '选择项目文件夹'}</button>
      {data.projectName && <small>{data.fileCount ?? 0} 个可读取文本文件</small>}
      <textarea value={data.requirement ?? ''} onChange={(event) => data.onRequirementChange?.(event.target.value)} placeholder="描述你希望完成的需求…" rows={3} aria-label="项目需求" />
    </div>}
    {data.selection && <div className="project-stage-model nodrag" onClick={(event) => event.stopPropagation()}>
      <select aria-label={`${data.label}模型服务`} value={data.selection.provider_id} disabled={data.busy} onChange={(event) => {
        const next = data.providers.find((item) => item.id === event.target.value)
        data.onSelectionChange?.({ provider_id: event.target.value, model_id: next?.models[0] ?? '' })
      }}>
        <option value="">选择模型服务</option>{data.providers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      <select aria-label={`${data.label}模型`} value={data.selection.model_id} disabled={data.busy || !provider?.models.length} onChange={(event) => data.onSelectionChange?.({ ...data.selection!, model_id: event.target.value })}>
        <option value="">选择模型</option>{provider?.models.map((model) => <option key={model} value={model}>{model}</option>)}
      </select>
    </div>}
    {data.index === 4 && <span className="project-approval-count">{data.acceptedCount ?? 0} 个文件已选</span>}
    {data.onRun && <button className="project-stage-run nodrag" onClick={(event) => { event.stopPropagation(); data.onRun?.() }} disabled={data.busy}>
      {data.busy ? <><LoaderCircle className="project-spin" size={13} />处理中</> : <><Play size={12} />运行此阶段</>}
    </button>}
    {data.onApply && <button className="project-stage-run project-stage-apply nodrag" onClick={(event) => { event.stopPropagation(); data.onApply?.() }} disabled={data.busy || !data.acceptedCount}>
      {data.busy ? <><LoaderCircle className="project-spin" size={13} />写回中</> : <><Check size={13} />确认并写回</>}
    </button>}
  </article>
}

const projectNodeTypes: NodeTypes = { 'project-stage': ProjectStageNode }

function DiffDetails({ change, selected, onSelect }: { change: ProjectFileChange; selected?: boolean; onSelect?: (checked: boolean) => void }) {
  return <details className="project-review-file" open>
    <summary>{onSelect && <input type="checkbox" aria-label={`采纳 ${change.path}`} checked={selected} onChange={(event) => onSelect(event.target.checked)} onClick={(event) => event.stopPropagation()} />}<FileCode2 size={14} /><span title={change.path}>{change.path}</span><small>{change.is_new ? '新建' : '修改'}</small></summary>
    <pre>{(change.diff || '(文件内容没有变化)').split(/(?<=\n)/).map((line, index) => <span className={line.startsWith('+') && !line.startsWith('+++') ? 'diff-added' : line.startsWith('-') && !line.startsWith('---') ? 'diff-removed' : line.startsWith('@@') ? 'diff-hunk' : ''} key={`${index}-${line.slice(0, 12)}`}>{line}</span>)}</pre>
  </details>
}

export function ProjectTaskWorkspace({ providers, onBack, onOpenModels }: Props) {
  const [root, setRoot] = useState<DirectoryHandleLike | null>(null)
  const [projectName, setProjectName] = useState('')
  const [entries, setEntries] = useState<DirectoryEntry[]>([])
  const [requirement, setRequirement] = useState('')
  const [selections, setSelections] = useState<Record<StageKey, ModelSelection>>(() => defaultSelections(providers))
  const [plan, setPlan] = useState<ProjectPlan | null>(null)
  const [changes, setChanges] = useState<ProjectFileChange[]>([])
  const [review, setReview] = useState<ProjectReview | null>(null)
  const [acceptedPaths, setAcceptedPaths] = useState<string[]>([])
  const [stageStates, setStageStates] = useState<StageStatus[]>(['idle', 'idle', 'idle', 'idle', 'idle'])
  const [selectedStage, setSelectedStage] = useState(0)
  const [activeEdge, setActiveEdge] = useState<number | null>(null)
  const [busy, setBusy] = useState('')
  const [writing, setWriting] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const normalizedSelections = useMemo(() => {
    const result = { ...selections }
    for (const key of ['plan', 'implement', 'review'] as const) {
      const provider = providers.find((item) => item.id === result[key].provider_id) ?? providers[0]
      result[key] = {
        provider_id: provider?.id ?? '',
        model_id: provider?.models.includes(result[key].model_id) ? result[key].model_id : provider?.models[0] ?? '',
      }
    }
    return result
  }, [providers, selections])

  const selectedChanges = useMemo(() => changes.filter((change) => acceptedPaths.includes(change.path)), [acceptedPaths, changes])

  function setStage(index: number, status: StageStatus) {
    setStageStates((current) => current.map((value, step) => step === index ? status : value))
  }

  function resetAfter(stage: number) {
    if (stage < 1) setPlan(null)
    if (stage < 2) setChanges([])
    if (stage < 3) setReview(null)
    if (stage < 4) setAcceptedPaths([])
    setActiveEdge(null)
    setStageStates((current) => current.map((value, index) => index <= stage ? value : 'idle'))
  }

  async function chooseDirectory() {
    setError('')
    setNotice('')
    const picker = (window as PickerWindow).showDirectoryPicker
    if (!picker) { setError('当前浏览器不支持目录授权，请使用最新版 Chrome 或 Edge。'); return }
    try {
      const directory = await picker()
      await ensurePermission(directory, 'read')
      setBusy('scan')
      const scanned = await scanDirectory(directory)
      setRoot(directory)
      setProjectName(directory.name)
      setEntries(scanned)
      setPlan(null)
      setChanges([])
      setReview(null)
      setAcceptedPaths([])
      setStageStates(['idle', 'idle', 'idle', 'idle', 'idle'])
      setSelectedStage(0)
      setNotice('目录清单已读取。密钥、依赖、构建产物等内容会被排除。')
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return
      setError(cause instanceof Error ? cause.message : '读取项目目录失败')
    } finally { setBusy('') }
  }

  async function executePlan(): Promise<ProjectPlan> {
    if (!root) throw new Error('请先选择项目目录')
    if (!requirement.trim()) throw new Error('请先描述项目需求')
    const model = normalizedSelections.plan
    if (!model.provider_id || !model.model_id) throw new Error('请为需求拆解阶段选择模型')
    resetAfter(0)
    setSelectedStage(1)
    setStage(1, 'running')
    setActiveEdge(0)
    await ensurePermission(root, 'read')
    const context = await readPlanningContext(entries, requirement)
    const result = await createProjectPlan({
      ...model,
      requirement: requirement.trim(),
      available_files: entries.map((entry) => entry.path),
      files: context,
    })
    setPlan(result)
    setChanges([])
    setReview(null)
    setAcceptedPaths([])
    setStage(1, 'success')
    setStageStates((current) => current.map((value, index) => index > 1 ? 'idle' : value))
    setNotice(`需求已拆解为 ${result.tasks.length} 项顺序任务，等待执行模型生成改动。`)
    return result
  }

  async function executeImplementation(currentPlan: ProjectPlan): Promise<ProjectFileChange[]> {
    if (!root) throw new Error('项目目录读取权限已失效，请重新选择目录')
    const model = normalizedSelections.implement
    if (!model.provider_id || !model.model_id) throw new Error('请为生成改动阶段选择模型')
    resetAfter(1)
    setSelectedStage(2)
    setStage(2, 'running')
    setActiveEdge(1)
    const proposals = new Map<string, ProjectFileChange>()
    for (const [index, task] of currentPlan.tasks.entries()) {
      const context = await readTaskFiles(root, entries, task.files, [...proposals.values()])
      const availableFiles = [...entries.map((entry) => entry.path), ...currentPlan.tasks.slice(0, index).flatMap((item) => item.new_files)]
      const response = await implementProjectTask({
        ...model,
        requirement: requirement.trim(),
        summary: currentPlan.summary,
        task,
        available_files: [...new Set(availableFiles)],
        files: context,
      })
      for (const change of response.changes) {
        const previous = proposals.get(change.path)
        const existedInProject = entries.some((entry) => entry.path === change.path)
        proposals.set(change.path, {
          ...change,
          is_new: !existedInProject,
          original_content: previous?.original_content ?? change.original_content,
        })
      }
      setNotice(`执行模型正在处理第 ${index + 1}/${currentPlan.tasks.length} 项任务：${task.title}`)
    }
    const result = [...proposals.values()]
    if (!result.length) throw new Error('执行模型没有提出任何文件改动')
    if (result.length > MAX_CHANGE_FILES) throw new Error(`改动文件超过 ${MAX_CHANGE_FILES} 个，请缩小本次需求范围`)
    if (result.reduce((sum, change) => sum + new TextEncoder().encode(change.original_content + change.proposed_content).byteLength, 0) > MAX_CHANGE_BYTES * 2) throw new Error('本次改动的原文与提案合计超过 400 KiB，请拆分需求')
    setChanges(result)
    setReview(null)
    setAcceptedPaths([])
    setStage(2, 'success')
    setStageStates((current) => current.map((value, index) => index > 2 ? 'idle' : value))
    setNotice(`已生成 ${result.length} 个文件的改动提案，尚未写入项目。`)
    return result
  }

  async function executeReview(currentPlan: ProjectPlan, proposed: ProjectFileChange[]): Promise<ProjectReview> {
    const model = normalizedSelections.review
    if (!model.provider_id || !model.model_id) throw new Error('请为独立复核阶段选择模型')
    if (!proposed.length) throw new Error('没有可供复核的改动提案')
    setReview(null)
    setAcceptedPaths([])
    setStage(4, 'idle')
    setSelectedStage(3)
    setStage(3, 'running')
    setActiveEdge(2)
    const reviewContext = await readPlanningContext(entries, requirement)
    const result = await reviewProjectChanges({
      ...model,
      requirement: requirement.trim(),
      summary: currentPlan.summary,
      tasks: currentPlan.tasks,
      context_files: reviewContext,
      changes: proposed.map(({ path, original_content, proposed_content, is_new }) => ({ path, original_content, proposed_content, is_new })),
    })
    setReview(result)
    setAcceptedPaths([])
    setStage(3, 'success')
    setStage(4, 'waiting')
    setSelectedStage(3)
    setActiveEdge(null)
    setNotice(result.verdict === 'ready' ? '复核已完成，没有发现阻断项；请检查 diff 并决定是否写回。' : '复核已完成，请查看意见并逐项决定是否采纳。')
    return result
  }

  async function runPlanOnly() {
    setBusy('plan')
    setError('')
    setNotice('正在读取项目上下文并拆解需求…')
    try { await executePlan() }
    catch (cause) { setStage(1, 'failed'); setActiveEdge(null); setError(cause instanceof Error ? cause.message : '需求拆解失败') }
    finally { setBusy('') }
  }

  async function runImplementationOnly() {
    if (!plan) { setError('请先运行需求拆解阶段'); return }
    setBusy('implement')
    setError('')
    try { await executeImplementation(plan) }
    catch (cause) { setStage(2, 'failed'); setActiveEdge(null); setError(cause instanceof Error ? cause.message : '生成改动失败') }
    finally { setBusy('') }
  }

  async function runReviewOnly() {
    if (!plan || !changes.length) { setError('请先运行生成改动阶段'); return }
    setBusy('review')
    setError('')
    try { await executeReview(plan, changes) }
    catch (cause) { setStage(3, 'failed'); setActiveEdge(null); setError(cause instanceof Error ? cause.message : '复核失败') }
    finally { setBusy('') }
  }

  async function runFullFlow() {
    setBusy('pipeline')
    setError('')
    setNotice('协作流程已启动，改动只会形成提案，不会自动写盘。')
    try {
      const nextPlan = await executePlan()
      const proposed = await executeImplementation(nextPlan)
      await executeReview(nextPlan, proposed)
    } catch (cause) {
      setStageStates((current) => current.map((status) => status === 'running' ? 'failed' : status))
      setActiveEdge(null)
      setError(cause instanceof Error ? cause.message : '协作流程执行失败')
    } finally { setBusy('') }
  }

  async function applyChanges() {
    if (!root || !review || !selectedChanges.length) return
    const bytes = selectedChanges.reduce((sum, change) => sum + new TextEncoder().encode(change.proposed_content).byteLength, 0)
    if (bytes > MAX_CHANGE_BYTES) { setError('本次选中的改动超过 200 KiB，不能一次写回'); return }
    setWriting(true)
    setBusy('write')
    setError('')
    setNotice('正在核对原文件状态并写回…')
    setActiveEdge(3)
    const backups = new Map<string, string | null>()
    const applied: string[] = []
    try {
      await ensurePermission(root, 'readwrite')
      const claimedPaths = new Set<string>()
      for (const change of selectedChanges) {
        const path = safePath(change.path)
        if (claimedPaths.has(path)) throw new Error(`改动列表包含重复文件：${path}`)
        claimedPaths.add(path)
      }
      for (const change of selectedChanges) {
        const location = await getFileAt(root, change.path, false).catch((cause: unknown) => {
          if (change.is_new && cause instanceof DOMException && cause.name === 'NotFoundError') return null
          throw cause
        })
        if (change.is_new) {
          if (location) throw new Error(`新建目标已存在，未覆盖：${change.path}`)
          backups.set(change.path, null)
        } else {
          if (!location) throw new Error(`原文件不存在：${change.path}`)
          const actual = await location.file.getFile().then((file) => file.text())
          if (actual !== change.original_content) throw new Error(`文件自读取后已变化，未覆盖：${change.path}`)
          backups.set(change.path, actual)
        }
      }
      for (const change of selectedChanges) {
        if (change.is_new) {
          const current = await getFileAt(root, change.path, false).catch((cause: unknown) => {
            if (cause instanceof DOMException && cause.name === 'NotFoundError') return null
            throw cause
          })
          if (current) throw new Error(`新建目标刚刚被创建，停止写入：${change.path}`)
        } else {
          const current = await getFileAt(root, change.path, false)
          const actual = await current.file.getFile().then((file) => file.text())
          if (actual !== change.original_content) throw new Error(`文件在写回过程中已变化，停止写入：${change.path}`)
        }
        const location = await getFileAt(root, change.path, true)
        await writeText(location.file, change.proposed_content)
        applied.push(change.path)
      }
      setStage(4, 'success')
      setActiveEdge(null)
      setNotice(`已按你的选择写回 ${applied.length} 个文件；未采纳的提案保持不变。`)
    } catch (cause) {
      const rollbackFailures: string[] = []
      for (const path of [...applied].reverse()) {
        try {
          const location = await getFileAt(root, path, false)
          const actual = await location.file.getFile().then((file) => file.text())
          const proposed = selectedChanges.find((change) => change.path === path)?.proposed_content
          const backup = backups.get(path)
          if (actual !== proposed) { rollbackFailures.push(path); continue }
          if (backup === null) await location.directory.removeEntry(path.split('/').at(-1)!)
          else if (typeof backup === 'string') await writeText(location.file, backup)
        } catch { rollbackFailures.push(path) }
      }
      setStage(4, 'failed')
      const message = cause instanceof Error ? cause.message : '写回失败'
      setError(rollbackFailures.length ? `${message}；未能自动回滚：${rollbackFailures.join(', ')}` : message)
      setNotice(applied.length ? `写回中断，已尝试回滚 ${applied.length} 个文件。` : '未写入任何文件。')
      setActiveEdge(null)
    } finally {
      setWriting(false)
      setBusy('')
    }
  }

  function updateSelection(stage: StageKey, value: ModelSelection) {
    setSelections((current) => ({ ...current, [stage]: value }))
    if (stage === 'plan') resetAfter(0)
    if (stage === 'implement') resetAfter(1)
    if (stage === 'review') {
      setReview(null)
      setAcceptedPaths([])
      setStageStates((current) => current.map((status, index) => index >= 3 ? 'idle' : status))
    }
  }

  function updateRequirement(value: string) {
    setRequirement(value)
    resetAfter(-1)
    setStage(0, 'idle')
    setNotice('需求已修改，请重新运行需求拆解阶段。')
  }

  const stageNodes: StageNode[] = [
    {
      id: 'project-input', type: 'project-stage', position: { x: 0, y: 55 },
      data: {
        index: 0, label: TITLES[0], subtitle: '选择工作目录，描述本次目标', status: root ? 'success' : 'idle', selected: selectedStage === 0,
        busy: busy === 'scan', providers, projectName, fileCount: entries.length, requirement,
        onSelect: () => setSelectedStage(0), onChooseDirectory: () => void chooseDirectory(), onRequirementChange: updateRequirement,
      },
    },
    ...([
      { index: 1 as const, key: 'plan' as const, title: '需求规划模型', subtitle: '读取项目清单并拆分执行任务', onRun: runPlanOnly },
      { index: 2 as const, key: 'implement' as const, title: '改动生成模型', subtitle: '读取目标文件并生成完整改动', onRun: runImplementationOnly },
      { index: 3 as const, key: 'review' as const, title: '独立复核模型', subtitle: '检查遗漏、正确性与回归风险', onRun: runReviewOnly },
    ] as const).map(({ index, key, title, subtitle, onRun }) => ({
      id: `project-stage-${index}`, type: 'project-stage' as const, position: { x: index * 280, y: 55 },
      data: {
        index, label: title, subtitle, status: stageStates[index], selected: selectedStage === index,
        busy: Boolean(busy), providers, selection: normalizedSelections[key], onSelect: () => setSelectedStage(index), onRun,
        onSelectionChange: (value: ModelSelection) => updateSelection(key, value),
      },
    })),
    {
      id: 'project-approval', type: 'project-stage', position: { x: 1120, y: 55 },
      data: {
        index: 4, label: TITLES[4], subtitle: '检查复核意见，逐文件决定写回', status: stageStates[4], selected: selectedStage === 4,
        busy: writing, providers, acceptedCount: selectedChanges.length, onSelect: () => setSelectedStage(4),
        onApply: review ? () => void applyChanges() : undefined,
      },
    },
  ]

  const stageEdges: Edge[] = [0, 1, 2, 3].map((index) => ({
    id: `project-edge-${index}`,
    source: index === 0 ? 'project-input' : `project-stage-${index}`,
    target: index === 3 ? 'project-approval' : `project-stage-${index + 1}`,
    type: 'smoothstep', sourceHandle: 'next', targetHandle: 'in', animated: activeEdge === index,
    className: activeEdge === index ? 'flow-edge-active' : '',
    style: { stroke: activeEdge === index ? '#63b88e' : '#aab2ac', strokeWidth: activeEdge === index ? 2.5 : 1.7 },
    markerEnd: { type: 'arrowclosed' as const, color: activeEdge === index ? '#63b88e' : '#9ca49f', width: 15, height: 15 },
  }))

  const selectedLabel = TITLES[selectedStage]

  return <section className="project-workspace">
    <header className="project-workspace-header">
      <div className="project-heading"><span className="project-heading-icon"><Sparkles size={16} /></span><div><small>PROJECT AGENT FLOW</small><h1>项目 AI 协作流程{projectName ? ` · ${projectName}` : ''}</h1></div></div>
      <div className="project-header-actions">
        <button className="button button-quiet-light" onClick={onOpenModels}><Settings2 size={13} />模型与密钥</button>
        <button className="button button-quiet-light" onClick={onBack}><ArrowLeft size={13} />返回工作流</button>
        <button className="button button-run" onClick={() => void runFullFlow()} disabled={Boolean(busy) || writing || !root || !providers.length}><Play size={13} />{busy === 'pipeline' ? '流程运行中' : '运行 AI 协作流程'}</button>
      </div>
    </header>
    <div className="project-flow-canvas">
      <ReactFlow
        nodes={stageNodes} edges={stageEdges} nodeTypes={projectNodeTypes}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false}
        onNodeClick={(_, node) => setSelectedStage(node.data.index)}
        fitView fitViewOptions={{ padding: 0.12, maxZoom: 1.1 }} minZoom={0.45} maxZoom={1.3}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#d8ddd7" />
        <Controls position="bottom-left" showInteractive={false} />
        <MiniMap position="bottom-right" pannable zoomable nodeColor={(node) => node.id === 'project-approval' ? '#d9a952' : node.id === 'project-input' ? '#75bca5' : '#7fa7df'} />
      </ReactFlow>
      {!root && <div className="project-canvas-hint"><FolderOpen size={14} />从第一个节点选择项目文件夹，然后描述你要完成的需求</div>}
    </div>

    <section className="project-stage-detail" aria-live="polite">
      <header className="project-detail-header"><div><span>0{selectedStage + 1}</span><b>{selectedLabel}</b></div>
        {selectedStage === 1 && plan && <small>{plan.tasks.length} 项顺序任务</small>}
        {selectedStage === 2 && changes.length > 0 && <small>{changes.length} 个改动提案，尚未写入</small>}
        {selectedStage === 3 && review && <small className={`project-verdict verdict-${review.verdict}`}>{review.verdict === 'ready' ? '复核通过' : review.verdict === 'concerns' ? '存在建议' : '需要关注改动'}</small>}
        {selectedStage === 4 && review && <small>{selectedChanges.length}/{changes.length} 个文件待写回</small>}
      </header>
      <div className="project-detail-content">
        {error && <div className="project-message is-error"><ShieldAlert size={14} /><span>{error}</span><button aria-label="关闭错误" onClick={() => setError('')}><X size={13} /></button></div>}
        {notice && !error && <div className="project-message"><CheckCircle2 size={14} /><span>{notice}</span></div>}
        {selectedStage === 0 && <div className="project-context-summary">
          <b>{root ? `${entries.length} 个可读取文本文件已纳入项目清单` : '尚未授权项目目录'}</b>
          <span>目录授权由你控制；密钥、环境变量、依赖目录、构建产物及二进制文件会被排除。规划模型会收到完整文件路径清单和最多 80 KiB 的相关文本，执行模型会再读取计划指向的源文件。</span>
          {entries.length > 0 && <small>{entries.slice(0, 8).map((entry) => entry.path).join(' · ')}{entries.length > 8 ? ` · 另有 ${entries.length - 8} 个文件` : ''}</small>}
        </div>}
        {selectedStage === 1 && <div className="project-plan-output">
          {!plan ? <div className="project-output-empty">需求拆解结果将在这里显示。选择模型后运行此阶段，或运行完整流程。</div> : <>
            <p className="project-plan-summary">{plan.summary}</p>
            <ol>{plan.tasks.map((task) => <li key={task.id}><b>{task.title}</b><span>{task.description}</span><small>{[...task.files, ...task.new_files.map((path) => `新建 ${path}`)].join(' · ')}</small></li>)}</ol>
          </>}
        </div>}
        {selectedStage === 2 && <div className="project-change-list">
          {!changes.length ? <div className="project-output-empty">生成模型将按任务顺序读取目标文件，提案生成后仍不会写入项目。</div> : changes.map((change) => <DiffDetails key={change.path} change={change} />)}
        </div>}
        {selectedStage === 3 && <div className="project-review-output">
          {!review ? <div className="project-output-empty">独立复核模型会检查生成结果；此步骤不运行测试，也不能写入文件。</div> : <>
            <p className="project-review-summary">{review.summary}</p>
            {review.findings.length ? <ul>{review.findings.map((finding, index) => <li className={`finding-${finding.severity}`} key={`${finding.path}-${index}`}><b>{finding.title}{finding.path ? <code>{finding.path}</code> : null}</b><span>{finding.detail}</span></li>)}</ul> : <div className="project-no-findings"><CheckCircle2 size={15} />没有发现需要列出的风险</div>}
          </>}
        </div>}
        {selectedStage === 4 && <div className="project-approval-output">
          {!review ? <div className="project-output-empty">复核完成后，你可以在这里逐文件选择采纳哪些改动。</div> : <>
            <div className="project-approval-note"><ShieldAlert size={14} /><span>复核意见仅供参考，由你决定是否采纳。未勾选的改动不会写回。</span></div>
            <div className="project-approval-files">{changes.map((change) => <DiffDetails key={change.path} change={change} selected={acceptedPaths.includes(change.path)} onSelect={(checked) => setAcceptedPaths((current) => checked ? [...new Set([...current, change.path])] : current.filter((path) => path !== change.path))} />)}</div>
            <footer className="project-approval-footer"><span>写回前会再次核对原文件；运行期间被修改的文件不会被覆盖。</span><button className="button button-run" onClick={() => void applyChanges()} disabled={writing || !selectedChanges.length}><Check size={13} />确认写回 {selectedChanges.length} 个文件</button></footer>
          </>}
        </div>}
      </div>
    </section>
  </section>
}

