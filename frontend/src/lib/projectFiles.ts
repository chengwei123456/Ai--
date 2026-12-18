export type ProjectFileEncoding = 'utf-8' | 'base64'
type ProjectFileEntry = { path: string; handle: FileSystemFileHandle }
export type ProjectRunFile = { path: string; content: string; encoding?: ProjectFileEncoding }
export type ProjectFileChange = {
  path: string
  original_content: string | null
  original_encoding: ProjectFileEncoding | null
  proposed_content: string
  encoding: ProjectFileEncoding
  is_new: boolean
  diff: string
}

export type ProjectDirectoryHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>
}

type PickerWindow = Window & { showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<ProjectDirectoryHandle> }

export async function chooseProjectDirectory() {
  const picker = (window as PickerWindow).showDirectoryPicker
  if (!picker) throw new Error('当前浏览器不支持目录授权，请使用最新版 Chrome 或 Edge。')
  const root = await picker({ mode: 'readwrite' })
  await ensurePermission(root, 'readwrite')
  return root
}

async function scanProjectDirectory(root: ProjectDirectoryHandle): Promise<ProjectFileEntry[]> {
  const result: ProjectFileEntry[] = []
  const pending: Array<{ directory: ProjectDirectoryHandle; prefix: string }> = [{ directory: root, prefix: '' }]
  while (pending.length) {
    const current = pending.pop()!
    for await (const [name, child] of current.directory.entries()) {
      if (child.kind === 'directory') {
        pending.push({ directory: child as ProjectDirectoryHandle, prefix: current.prefix ? `${current.prefix}/${name}` : name })
        continue
      }
      const path = current.prefix ? `${current.prefix}/${name}` : name
      validateProjectPath(path)
      const handle = child as FileSystemFileHandle
      result.push({ path, handle })
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path))
}

export async function readProjectFiles(root: ProjectDirectoryHandle): Promise<ProjectRunFile[]> {
  await ensurePermission(root, 'readwrite')
  const result: ProjectRunFile[] = []
  for (const entry of await scanProjectDirectory(root)) {
    result.push(await readProjectFile(entry))
  }
  return result
}

export async function applyProjectChanges(root: ProjectDirectoryHandle, changes: ProjectFileChange[]) {
  if (!changes.length) throw new Error('没有可写回的文件改动')
  await ensurePermission(root, 'readwrite')

  const backups = new Map<string, Uint8Array | null>()
  const applied: ProjectFileChange[] = []
  const claimedPaths = new Set<string>()
  try {
    for (const change of changes) {
      const path = validateProjectPath(change.path)
      if (claimedPaths.has(path)) throw new Error(`改动列表包含重复文件：${path}`)
      claimedPaths.add(path)
      const location = await getFileAt(root, path, false).catch((cause: unknown) => {
        if (change.is_new && cause instanceof DOMException && cause.name === 'NotFoundError') return null
        throw cause
      })
      if (change.is_new) {
        if (location) throw new Error(`新建目标已存在，未覆盖：${path}`)
        backups.set(path, null)
      } else {
        if (!location) throw new Error(`原文件不存在：${path}`)
        const actual = await location.file.getFile().then((file) => file.arrayBuffer()).then((buffer) => new Uint8Array(buffer))
        const originalMatches = change.original_content === null || fileContentMatches(actual, change.original_content, change.original_encoding ?? change.encoding)
        if (!originalMatches && !fileContentMatches(actual, change.proposed_content, change.encoding)) throw new Error(`文件自读取后已变化，未覆盖：${path}`)
        backups.set(path, actual)
      }
    }
    for (const change of changes) {
      const path = validateProjectPath(change.path)
      const existing = await getFileAt(root, path, false).catch((cause: unknown) => {
        if (change.is_new && cause instanceof DOMException && cause.name === 'NotFoundError') return null
        throw cause
      })
      if (change.is_new ? existing !== null : existing === null) {
        throw new Error(`文件在写回过程中已变化，停止写入：${path}`)
      }
      const current = existing ? await existing.file.getFile().then((file) => file.arrayBuffer()).then((buffer) => new Uint8Array(buffer)) : null
      const backup = backups.get(path)
      if (!change.is_new && current && backup && !bytesEqual(current, backup) && !fileContentMatches(current, change.proposed_content, change.encoding)) {
        throw new Error(`文件在写回过程中已变化，停止写入：${path}`)
      }
      if (current && fileContentMatches(current, change.proposed_content, change.encoding)) continue
      const location = existing ?? await getFileAt(root, path, true)
      await writeProjectContent(location.file, change.proposed_content, change.encoding)
      applied.push(change)
    }
    return changes.map((change) => change.path)
  } catch (cause) {
    const rollbackFailures: string[] = []
    for (const change of [...applied].reverse()) {
      try {
        const location = await getFileAt(root, change.path, false)
        const actual = await location.file.getFile().then((file) => file.arrayBuffer()).then((buffer) => new Uint8Array(buffer))
        if (!fileContentMatches(actual, change.proposed_content, change.encoding)) { rollbackFailures.push(change.path); continue }
        const backup = backups.get(change.path)
        if (backup === null) await location.directory.removeEntry(change.path.split('/').at(-1)!)
        else if (backup instanceof Uint8Array) await writeProjectBytes(location.file, new Uint8Array(backup))
      } catch { rollbackFailures.push(change.path) }
    }
    const message = cause instanceof Error ? cause.message : '写回失败'
    throw new Error(rollbackFailures.length ? `${message}；未能自动回滚：${rollbackFailures.join(', ')}` : message)
  }
}

export function validateProjectPath(value: string) {
  const path = value.trim().replaceAll('\\', '/')
  const parts = path.split('/')
  if (!path || path.startsWith('/') || path.includes(':') || Array.from(path).some((c) => c.charCodeAt(0) < 32) || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`无效的项目相对路径：${value}`)
  }
  return path
}

async function ensurePermission(root: ProjectDirectoryHandle, mode: 'read' | 'readwrite') {
  const descriptor = { mode }
  const permissionHandle = root as ProjectDirectoryHandle & {
    queryPermission?: (permission: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>
    requestPermission?: (permission: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>
  }
  if (await permissionHandle.queryPermission?.(descriptor) === 'granted') return
  if (await permissionHandle.requestPermission?.(descriptor) !== 'granted') throw new Error(mode === 'read' ? '未获得项目目录读取权限' : '未获得项目目录写入权限')
}

async function readProjectFile(entry: ProjectFileEntry): Promise<ProjectRunFile> {
  const file = await entry.handle.getFile()
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.includes(0)) return { path: entry.path, content: bytesToBase64(bytes), encoding: 'base64' }
  try {
    return { path: entry.path, content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  } catch {
    return { path: entry.path, content: bytesToBase64(bytes), encoding: 'base64' }
  }
}

async function getFileAt(root: ProjectDirectoryHandle, rawPath: string, create: boolean) {
  const parts = validateProjectPath(rawPath).split('/')
  let directory: FileSystemDirectoryHandle = root
  for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part, { create })
  return { directory, file: await directory.getFileHandle(parts.at(-1)!, { create }) }
}

function encodeProjectContent(content: string, encoding: ProjectFileEncoding): Uint8Array<ArrayBuffer> {
  if (encoding === 'utf-8') return new TextEncoder().encode(content)
  const binary = atob(content)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function bytesToBase64(bytes: Uint8Array<ArrayBufferLike>) {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

function fileContentMatches(bytes: Uint8Array, content: string, encoding: ProjectFileEncoding) {
  try { return bytesEqual(bytes, encodeProjectContent(content, encoding)) }
  catch { return false }
}

function bytesEqual(first: Uint8Array<ArrayBufferLike>, second: Uint8Array<ArrayBufferLike>) {
  return first.length === second.length && first.every((byte, index) => byte === second[index])
}

async function writeProjectContent(handle: FileSystemFileHandle, content: string, encoding: ProjectFileEncoding) {
  if (encoding === 'utf-8') return writeProjectBytes(handle, content)
  return writeProjectBytes(handle, encodeProjectContent(content, encoding))
}

async function writeProjectBytes(handle: FileSystemFileHandle, bytes: string | Uint8Array<ArrayBuffer>) {
  const writer = await handle.createWritable()
  try { await writer.write(bytes) } finally { await writer.close() }
}
