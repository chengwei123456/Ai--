import { API_BASE } from './workflow'
import type { WorkflowDraft } from '../types/workflow'

export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'manual' | 'rejected' | 'cancelled' | 'failed' | 'interrupted'

export type RunSummary = {
  id: string
  name: string
  status: RunStatus
  current_node_id: string | null
  last_seq: number
  created_at: string
  updated_at: string
}

export type WorkflowSummary = {
  id: string
  name: string
  version: number
  created_at: string
}

export type SavedWorkflow = WorkflowSummary & { graph: WorkflowDraft }

export type ModelProvider = {
  id: string
  name: string
  base_url: string
  api_format: 'openai_compatible'
  models: string[]
  has_api_key: boolean
  api_key_hint: string
  created_at: string
  updated_at: string
}

export type ProjectContextFile = { path: string; content: string; original_content?: string }
export type ProjectPlanTask = {
  id: string
  title: string
  description: string
  files: string[]
  new_files: string[]
}
export type ProjectPlan = { summary: string; tasks: ProjectPlanTask[] }
export type ProjectFileChange = {
  path: string
  original_content: string
  proposed_content: string
  is_new: boolean
  diff: string
}
export type ProjectReviewFinding = {
  severity: 'info' | 'warning' | 'blocking'
  title: string
  detail: string
  path: string | null
}
export type ProjectReview = {
  verdict: 'ready' | 'concerns' | 'changes_requested'
  summary: string
  findings: ProjectReviewFinding[]
}

export type ApprovalRequest = {
  node_id: string
  spec: { summary?: string; acceptance_criteria?: string[]; [key: string]: unknown } | null
}

export type NodeRun = {
  node_id: string
  node_kind: string
  attempt: number
  status: string
  input: Record<string, unknown>
  output: Record<string, unknown> | null
  error: { code?: string; message?: string; retryable?: boolean } | string | null
  started_at: string
  completed_at: string | null
}

export type RunStreamEvent = {
  id: string
  type: string
  payload: Record<string, unknown>
  receivedAt: Date
}

export type RunStreamHandlers = {
  onEvent: (event: RunStreamEvent) => void
  onOpen: () => void
  onError: (closed: boolean) => void
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  })
  if (!response.ok) {
    let message = `服务请求失败 (${response.status})`
    try {
      const body = await response.json() as { detail?: unknown }
      if (typeof body.detail === 'string') message = body.detail
      else if (Array.isArray(body.detail)) message = body.detail.join('；')
    } catch {
      // 保留状态码提示，响应可能不是 JSON。
    }
    throw new Error(message)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export function listModelProviders() {
  return request<{ items: ModelProvider[] }>('/model-providers')
}

export function createProjectPlan(input: {
  provider_id: string
  model_id: string
  requirement: string
  available_files: string[]
  files: ProjectContextFile[]
}) {
  return request<ProjectPlan>('/project-tasks/plan', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function implementProjectTask(input: {
  provider_id: string
  model_id: string
  requirement: string
  summary: string
  task: ProjectPlanTask
  available_files: string[]
  files: ProjectContextFile[]
}) {
  return request<{ task_id: string; changes: ProjectFileChange[] }>('/project-tasks/implement-task', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function reviewProjectChanges(input: {
  provider_id: string
  model_id: string
  requirement: string
  summary: string
  tasks: ProjectPlanTask[]
  context_files: ProjectContextFile[]
  changes: Pick<ProjectFileChange, 'path' | 'original_content' | 'proposed_content' | 'is_new'>[]
}) {
  return request<ProjectReview>('/project-tasks/review', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function discoverModels(baseUrl: string, apiKey: string) {
  return request<{ models: string[] }>('/model-providers/discover', {
    method: 'POST',
    body: JSON.stringify({ base_url: baseUrl, api_key: apiKey }),
  })
}

export function discoverSavedProviderModels(id: string, baseUrl: string) {
  return request<{ models: string[] }>(`/model-providers/${encodeURIComponent(id)}/discover`, {
    method: 'POST',
    body: JSON.stringify({ base_url: baseUrl }),
  })
}

export function createModelProvider(input: { name: string; base_url: string; api_key: string; models: string[] }) {
  return request<ModelProvider>('/model-providers', { method: 'POST', body: JSON.stringify(input) })
}

export function updateModelProvider(id: string, input: { name: string; base_url: string; api_key?: string; models: string[] }) {
  return request<ModelProvider>(`/model-providers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(input) })
}

export function refreshModelProvider(id: string) {
  return request<ModelProvider>(`/model-providers/${encodeURIComponent(id)}/refresh`, { method: 'POST' })
}

export function deleteModelProvider(id: string) {
  return request<void>(`/model-providers/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export function checkApiHealth() {
  return request<{ ok: boolean }>('/health')
}

export function validateWorkflow(workflow: WorkflowDraft) {
  return request<{ valid: boolean; errors?: string[] }>('/workflows/validate', {
    method: 'POST',
    body: JSON.stringify(workflow),
  })
}

export function saveWorkflow(workflow: WorkflowDraft, id?: string, name = '多 AI 研发工作流') {
  return request<{ id: string; name: string; version: number; created_at: string; graph: WorkflowDraft }>('/workflows', {
    method: 'POST',
    body: JSON.stringify({ id, name, graph: workflow }),
  })
}

export function listWorkflows() {
  return request<{ items: WorkflowSummary[] }>('/workflows')
}

export function listWorkflowVersions(id: string) {
  return request<{ items: WorkflowSummary[] }>(`/workflows/${encodeURIComponent(id)}/versions`)
}

export function getWorkflow(id: string, version?: number) {
  const query = version === undefined ? '' : `?version=${version}`
  return request<SavedWorkflow>(`/workflows/${encodeURIComponent(id)}${query}`)
}

export function renameWorkflow(id: string, name: string) {
  return request<{ id: string; name: string }>(`/workflows/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  })
}

export function createRun(workflow: WorkflowDraft, requirement: string, name = '多 AI 研发工作流') {
  return request<{ id: string; status: RunStatus; created_at: string }>('/runs', {
    method: 'POST',
    body: JSON.stringify({ workflow, name, requirement }),
  })
}

export function listRuns() {
  return request<{ items: RunSummary[] }>('/runs?limit=50')
}

export function getRun(id: string) {
  return request<RunSummary & {
    snapshot: WorkflowDraft
    requirement: string
    node_runs: NodeRun[]
  }>(`/runs/${encodeURIComponent(id)}`)
}

export function decideRun(id: string, decision: 'approve' | 'reject', acceptanceCriteria?: string[]) {
  return request<{ status: RunStatus }>(`/runs/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    body: JSON.stringify({ decision, acceptance_criteria: acceptanceCriteria }),
  })
}

export function cancelRun(id: string) {
  return request<{ status: RunStatus }>(`/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
}

const RUN_EVENT_TYPES = [
  'run.started', 'run.completed', 'run.manual', 'run.rejected', 'run.cancelled', 'run.failed', 'run.interrupted', 'run.timeout',
  'node.started', 'node.completed', 'node.failed', 'edge.traversed', 'approval.required', 'approval.decided',
]

export function subscribeToRun(id: string, handlers: RunStreamHandlers, after = 0) {
  const source = new EventSource(`${API_BASE}/runs/${encodeURIComponent(id)}/events?after=${after}`)
  source.onopen = handlers.onOpen
  source.onerror = () => handlers.onError(source.readyState === EventSource.CLOSED)
  for (const type of RUN_EVENT_TYPES) {
    source.addEventListener(type, (rawEvent) => {
      const event = rawEvent as MessageEvent<string>
      let payload: Record<string, unknown> = {}
      try {
        payload = JSON.parse(event.data) as Record<string, unknown>
      } catch {
        payload = { message: event.data }
      }
      handlers.onEvent({
        id: event.lastEventId || `${id}-${Date.now()}`,
        type,
        payload,
        receivedAt: new Date(),
      })
      if (
        ['run.completed', 'run.manual', 'run.rejected', 'run.cancelled', 'run.failed', 'run.interrupted', 'run.timeout'].includes(type) ||
        (type === 'node.completed' && payload.status === 'rejected')
      ) {
        source.close()
      }
    })
  }
  return () => source.close()
}
