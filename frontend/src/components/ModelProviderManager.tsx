import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, KeyRound, LoaderCircle, Pencil, Plus, RefreshCw, Server, Trash2, X } from 'lucide-react'
import {
  createModelProvider,
  deleteModelProvider,
  discoverModels,
  discoverSavedProviderModels,
  listModelProviders,
  refreshModelProvider,
  updateModelProvider,
  type ModelProvider,
} from '../lib/api'

type ModelProviderManagerProps = {
  open: boolean
  onClose: () => void
  onChanged: () => void
}

type ProviderDraft = {
  name: string
  base_url: string
  api_key: string
  models: string[]
}

const EMPTY_DRAFT: ProviderDraft = { name: '', base_url: '', api_key: '', models: [] }

export function ModelProviderManager({ open, onClose, onChanged }: ModelProviderManagerProps) {
  const [providers, setProviders] = useState<ModelProvider[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [draft, setDraft] = useState<ProviderDraft>(EMPTY_DRAFT)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')

  const selected = providers.find((provider) => provider.id === selectedId) ?? null

  async function loadProviders(preferredId?: string) {
    const result = await listModelProviders()
    setProviders(result.items)
    const nextId = preferredId && result.items.some((item) => item.id === preferredId)
      ? preferredId
      : result.items.some((item) => item.id === selectedId) ? selectedId : result.items[0]?.id ?? ''
    setSelectedId(nextId)
    return result.items
  }

  useEffect(() => {
    if (!open) return
    let active = true
    void listModelProviders().then(({ items }) => {
      if (!active) return
      setProviders(items)
      setSelectedId((current) => items.some((item) => item.id === current) ? current : items[0]?.id ?? '')
      setEditing(false)
      setError('')
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : '读取模型服务失败')
    })
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      active = false
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [onClose, open])

  function startCreate() {
    setSelectedId('')
    setDraft(EMPTY_DRAFT)
    setEditing(true)
    setError('')
  }

  function startEdit(provider: ModelProvider) {
    setDraft({ name: provider.name, base_url: provider.base_url, api_key: '', models: provider.models })
    setEditing(true)
    setError('')
  }

  async function handleDiscover() {
    if (!draft.base_url.trim()) { setError('请先填写 API Base URL'); return }
    if (!selectedId && !draft.api_key.trim()) { setError('请先填写 API Key'); return }
    setBusy('discover')
    setError('')
    try {
      const result = selectedId && !draft.api_key.trim()
        ? await discoverSavedProviderModels(selectedId, draft.base_url.trim())
        : await discoverModels(draft.base_url.trim(), draft.api_key.trim())
      setDraft((current) => ({ ...current, models: result.models }))
      if (result.models.length === 0) setError('连接成功，但接口没有返回模型。请检查 API 地址是否包含 /v1。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '拉取模型失败')
    } finally {
      setBusy('')
    }
  }

  async function handleSave() {
    if (!draft.name.trim()) { setError('请填写服务名称'); return }
    if (!draft.base_url.trim()) { setError('请填写 API Base URL'); return }
    if (!selectedId && !draft.api_key.trim()) { setError('请填写 API Key'); return }
    setBusy('save')
    setError('')
    try {
      const input = {
        name: draft.name.trim(),
        base_url: draft.base_url.trim(),
        models: draft.models,
      }
      const saved = selectedId
        ? await updateModelProvider(selectedId, { ...input, ...(draft.api_key.trim() ? { api_key: draft.api_key.trim() } : {}) })
        : await createModelProvider({ ...input, api_key: draft.api_key.trim() })
      await loadProviders(saved.id)
      setEditing(false)
      setDraft(EMPTY_DRAFT)
      onChanged()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存模型服务失败')
    } finally {
      setBusy('')
    }
  }

  async function handleRefresh() {
    if (!selected) return
    setBusy('refresh')
    setError('')
    try {
      const updated = await refreshModelProvider(selected.id)
      await loadProviders(updated.id)
      onChanged()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '刷新模型列表失败')
    } finally {
      setBusy('')
    }
  }

  async function handleDelete() {
    if (!selected || !window.confirm(`确定删除「${selected.name}」吗？使用它的 AI 节点之后将无法运行。`)) return
    setBusy('delete')
    setError('')
    try {
      await deleteModelProvider(selected.id)
      const remaining = await loadProviders()
      if (remaining.length === 0) setEditing(false)
      onChanged()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除模型服务失败')
    } finally {
      setBusy('')
    }
  }

  const isBusy = busy !== ''

  return <AnimatePresence>
    {open && <motion.div className="model-manager-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onMouseDown={(event) => { if (event.target === event.currentTarget && !isBusy) onClose() }}>
      <motion.section className="model-manager" role="dialog" aria-modal="true" aria-labelledby="model-manager-title" initial={{ opacity: 0, y: 12, scale: 0.99 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 8 }}>
        <header className="model-manager-header">
          <div className="model-manager-title"><span><KeyRound size={17} /></span><div><h2 id="model-manager-title">模型与密钥</h2><p>{providers.length} 个已保存的模型服务</p></div></div>
          <button className="icon-button" title="关闭" onClick={onClose}><X size={17} /></button>
        </header>
        <div className="model-manager-body">
          <aside className="model-manager-list">
            <div className="model-manager-list-heading"><span>模型服务</span><button className="button button-manager-new" onClick={startCreate} disabled={isBusy}><Plus size={14} />添加服务</button></div>
            {providers.length === 0 && <div className="model-manager-empty">还没有已保存的模型服务</div>}
            {providers.map((provider) => <button className={`model-provider-item ${provider.id === selectedId && !editing ? 'is-selected' : ''}`} key={provider.id} onClick={() => { setSelectedId(provider.id); setEditing(false); setError('') }}>
              <Server size={15} /><span><b>{provider.name}</b><small>{provider.models.length} 个模型 · {provider.base_url}</small></span>
            </button>)}
          </aside>
          <section className="model-manager-detail">
            {editing ? <>
              <div className="model-detail-heading"><div><h3>{selectedId ? '编辑模型服务' : '添加模型服务'}</h3><p>OpenAI 兼容接口</p></div></div>
              <div className="model-form">
                <div className="field-group"><label htmlFor="provider-name">服务名称</label><input id="provider-name" className="field-input" maxLength={120} placeholder="例如：OpenAI、DeepSeek" value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} /></div>
                <div className="field-group"><label htmlFor="provider-url">API Base URL</label><input id="provider-url" className="field-input" maxLength={500} placeholder="https://api.openai.com/v1" value={draft.base_url} onChange={(event) => setDraft((current) => ({ ...current, base_url: event.target.value }))} /><small className="field-hint">模型列表通过 /models 拉取，运行请求发送到 /chat/completions。</small></div>
                <div className="field-group"><label htmlFor="provider-key">API Key</label><input id="provider-key" className="field-input" type="password" autoComplete="new-password" maxLength={4096} placeholder={selectedId ? `已保存密钥 •••• ${selected?.api_key_hint ?? ''}，留空则不更改` : '粘贴 API Key'} value={draft.api_key} onChange={(event) => setDraft((current) => ({ ...current, api_key: event.target.value }))} /><small className="field-hint">密钥只发送到本地后端，并以加密形式保存，不会写入工作流。</small></div>
                <div className="model-discovery-heading"><span>已发现模型</span><small>{draft.models.length}</small></div>
                <div className="model-discovery-list">{draft.models.length > 0 ? draft.models.map((model) => <div className="model-discovery-row" key={model}><span>{model}</span><Check size={14} /></div>) : <div className="model-manager-empty">拉取模型后会显示在这里</div>}</div>
              </div>
              {error && <div className="model-manager-error" role="alert">{error}</div>}
              <footer className="model-manager-actions">
                <button className="button button-quiet-light" onClick={() => { setEditing(false); setError('') }} disabled={isBusy}>取消</button>
                <button className="button button-discover" onClick={() => void handleDiscover()} disabled={isBusy}>{busy === 'discover' ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}拉取模型</button>
                <button className="button button-save-provider" onClick={() => void handleSave()} disabled={isBusy}>{busy === 'save' ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}保存服务</button>
              </footer>
            </> : selected ? <>
              <div className="model-detail-heading"><div><h3>{selected.name}</h3><p>OpenAI 兼容接口</p></div><div className="model-detail-actions">
                <button className="icon-button" title="刷新模型" onClick={() => void handleRefresh()} disabled={isBusy}>{busy === 'refresh' ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}</button>
                <button className="icon-button" title="编辑服务" onClick={() => startEdit(selected)} disabled={isBusy}><Pencil size={15} /></button>
                <button className="icon-button model-delete-action" title="删除服务" onClick={() => void handleDelete()} disabled={isBusy}><Trash2 size={15} /></button>
              </div></div>
              <dl className="model-provider-meta"><div><dt>API Base URL</dt><dd>{selected.base_url}</dd></div><div><dt>API Key</dt><dd>已加密保存 <span>•••• {selected.api_key_hint}</span></dd></div><div><dt>模型数量</dt><dd>{selected.models.length}</dd></div></dl>
              <div className="model-list-heading"><span>模型列表</span><small>{selected.models.length} 个</small></div>
              <div className="saved-model-list">{selected.models.length > 0 ? selected.models.map((model) => <div className="saved-model-row" key={model}><span>{model}</span><small>可用于 AI Agent</small></div>) : <div className="model-manager-empty">暂无模型，点击右上角刷新按钮重新拉取。</div>}</div>
            </> : <div className="model-manager-empty model-detail-empty"><KeyRound size={20} />选择一个模型服务，或添加新的服务</div>}
          </section>
        </div>
        {!editing && error && <div className="model-manager-error" role="alert">{error}<button onClick={() => setError('')}><X size={13} /></button></div>}
        {isBusy && <div className="model-manager-busy"><LoaderCircle size={14} className="spin" />正在处理</div>}
      </motion.section>
    </motion.div>}
  </AnimatePresence>
}
