import type { OrcaWorkerApi } from 'orca/worker'
import type { WorkspaceConfig } from '../core/spec-types.ts'
import { bumpSpecVersionOnDisk } from './frontmatter-write.ts'
import { GatewayClient } from './gateway-client.ts'
import { appendLocalMetric } from './local-metrics.ts'
import { ReviewRunManager } from './review-runs.ts'
import {
  closeReviewBySlug,
  listReviewsForSpec,
  markSpecApproved,
  publishSpecReview,
  resolveReviewComment,
  rotateReviewKeyBySlug,
  syncOpenWorkspaceReviews,
  syncReviewBySlug
} from './review-sync.ts'
import { diffSpecSnapshotVersions, listSpecSnapshots, writeSpecSnapshot } from './snapshot-store.ts'
import { buildSpecSummary, createSpecStatusController } from './spec-status-controller.ts'
import {
  assertLintCleanForPublish,
  createSpecFile,
  getSpecFilePaths,
  initSpecWorkspace,
  loadAndLintSpec,
  requireLocalWorkspace,
  resolveActiveWorkspace
} from './spec-workspace.ts'
import { registerWorkerCommands } from './worker-commands.ts'

let activeManager: ReviewRunManager | null = null
let disposeStatusCtrl: (() => void) | null = null
let syncTimer: ReturnType<typeof setInterval> | null = null

const PREFIXED_ERROR_RE = /^E_[A-Z0-9_]+\s*[:：]/

const HOST_AND_FS_ERROR_CODES: Record<string, { code: string; label: string }> = {
  rate_limited: { code: 'E_RATE_LIMITED', label: '请求过于频繁，请稍后重试' },
  timeout: { code: 'E_TIMEOUT', label: '操作超时，请重试' },
  unavailable: { code: 'E_HOST_UNAVAILABLE', label: '宿主服务暂不可用' },
  capability_denied: { code: 'E_PERMISSION_DENIED', label: '缺少宿主权限' },
  consent_required: { code: 'E_PERMISSION_DENIED', label: '缺少宿主权限' },
  not_permitted: { code: 'E_PERMISSION_DENIED', label: '缺少宿主权限' },
  invalid_params: { code: 'E_INVALID_PARAMS', label: '参数无效' },
  invalid_request: { code: 'E_INVALID_PARAMS', label: '请求无效' },
  too_large: { code: 'E_TOO_LARGE', label: '内容过大' },
  cancelled: { code: 'E_CANCELLED', label: '操作已取消' },
  ENOENT: { code: 'E_NOT_FOUND', label: '文件或目录不存在' },
  EACCES: { code: 'E_PERMISSION_DENIED', label: '没有读写权限' },
  EPERM: { code: 'E_PERMISSION_DENIED', label: '没有操作权限' },
  EROFS: { code: 'E_PERMISSION_DENIED', label: '目标文件系统只读' },
  ENOSPC: { code: 'E_IO_ERROR', label: '磁盘空间不足' },
  EISDIR: { code: 'E_IO_ERROR', label: '文件系统路径冲突' },
  ENOTDIR: { code: 'E_IO_ERROR', label: '文件系统路径冲突' },
  EEXIST: { code: 'E_IO_ERROR', label: '目标路径已存在' }
}

export function normalizePanelError(error: unknown): Error {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null && 'message' in error
          ? String((error as { message?: unknown }).message ?? '')
          : String(error ?? '未知错误')
  const trimmed = rawMessage.trim()
  if (PREFIXED_ERROR_RE.test(trimmed)) {
    return error instanceof Error ? error : new Error(trimmed)
  }
  const rawCode =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : ''
  const mapped = rawCode ? HOST_AND_FS_ERROR_CODES[rawCode] : undefined
  if (mapped) {
    const suffix = trimmed && trimmed !== mapped.label ? ` (${trimmed})` : ''
    return new Error(`${mapped.code}: ${mapped.label}${suffix}`)
  }
  return new Error(`E_INTERNAL: ${trimmed || '内部错误'}`)
}

export function deactivate(): void {
  disposeStatusCtrl?.()
  disposeStatusCtrl = null
  if (syncTimer) {
    clearInterval(syncTimer)
    syncTimer = null
  }
  activeManager?.dispose()
  activeManager = null
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const gateway = new GatewayClient(orca)
  const runs = new ReviewRunManager(orca)
  activeManager = runs
  let lastPanelRequestAt = 0
  let lastWorkspaceId: string | null | undefined

  const metricsOn = async () => (await orca.settings.get('collectLocalMetrics')) !== false
  const statusCtrl = createSpecStatusController(orca, metricsOn)
  disposeStatusCtrl = statusCtrl.dispose

  const runPanel = async <T>(fn: () => Promise<T>): Promise<T> => {
    lastPanelRequestAt = Date.now()
    try {
      return await fn()
    } catch (error) {
      throw normalizePanelError(error)
    }
  }

  const withWs = async <T>(
    fn: (ws: { id: string; name: string; path: string }, config: WorkspaceConfig) => Promise<T>
  ) =>
    runPanel(async () => {
      const { workspace, config } = await requireLocalWorkspace(orca)
      return fn(workspace, config)
    })

  orca.panels.handle('workspace.init', () =>
    runPanel(async () => {
      const res = await initSpecWorkspace(orca)
      await statusCtrl.refreshWatcher()
      return res
    })
  )

  orca.panels.handle('spec.list', () => runPanel(() => statusCtrl.listSpecs()))

  const openSpecInEditor = async (workspaceId: string, path: string): Promise<void> => {
    await orca.host.call('workspace.open', { workspaceId }).catch(() => undefined)
    await orca.host.call('editor.open', { workspaceId, path })
  }

  orca.panels.handle('spec.create', ({ specId, title }) =>
    withWs(async (ws, config) => {
      const created = await createSpecFile(ws.path, config, { specId, title })
      await appendLocalMetric(
        ws.path,
        { event: 'spec.created', specId: created.specId },
        await metricsOn()
      )
      await statusCtrl.runLint(ws.id, ws.path, config, created.specId)
      await orca.storage.set(`selectedSpec:${ws.id}`, created.specId)
      await openSpecInEditor(ws.id, created.path).catch(() => undefined)
      return created
    })
  )

  orca.panels.handle('spec.select', ({ specId }) =>
    withWs(async (ws, config) => {
      await orca.storage.set(`selectedSpec:${ws.id}`, specId)
      await statusCtrl.runLint(ws.id, ws.path, config, specId).catch(() => undefined)
      return { specId }
    })
  )

  orca.panels.handle('spec.detail', ({ specId }) =>
    withWs(async (ws, config) => {
      await orca.storage.set(`selectedSpec:${ws.id}`, specId)
      const { loaded, cached } = await statusCtrl.runLint(ws.id, ws.path, config, specId)
      const [snapshots, specRuns, reviews] = await Promise.all([
        listSpecSnapshots(ws.path, specId),
        runs.listRunsForSpec(ws.path, specId),
        listReviewsForSpec(orca, gateway, ws.path, specId, loaded.parsed.rawSha256)
      ])
      const openRev = reviews.find((r) => r.status === 'open')
      const openReview = openRev
        ? {
            slug: openRev.slug,
            openIssues: openRev.comments.filter((c) => c.kind === 'issue' && c.status === 'open')
              .length,
            expiresAt: openRev.expiresAt
          }
        : null
      return {
        summary: buildSpecSummary(loaded, specId, specRuns[0], openReview),
        lint: { issues: cached.issues, durationMs: cached.durationMs },
        snapshots: snapshots.map((s) => ({
          version: s.version,
          sha256: s.sha256,
          createdAt: s.createdAt
        })),
        currentSha256: loaded.parsed.rawSha256,
        runs: specRuns,
        reviews
      }
    })
  )

  orca.panels.handle('spec.lint', ({ specId }) =>
    withWs(async (ws, config) => {
      const { cached } = await statusCtrl.runLint(ws.id, ws.path, config, specId)
      return { issues: cached.issues, ...cached.counts, durationMs: cached.durationMs }
    })
  )

  orca.panels.handle('spec.open', ({ specId }) =>
    withWs(async (ws, config) => {
      await openSpecInEditor(ws.id, getSpecFilePaths(ws.path, config, specId).relPosixPath)
      return { opened: true }
    })
  )

  orca.panels.handle('spec.snapshot', ({ specId }) =>
    withWs(async (ws, config) => {
      const loaded = await loadAndLintSpec(ws.path, config, specId, 'publish')
      assertLintCleanForPublish(loaded.report, '保存快照')
      const res = await writeSpecSnapshot(ws.path, loaded.parsed, loaded.rawBytes, {
        lint: loaded.report.counts
      })
      await appendLocalMetric(
        ws.path,
        { event: 'snapshot.created', specId, version: res.version, reused: res.reused },
        await metricsOn()
      )
      return { version: res.version, sha256: res.sha256, reused: res.reused }
    })
  )

  orca.panels.handle('spec.bumpVersion', ({ specId }) =>
    withWs(async (ws, config) => {
      const loaded = await loadAndLintSpec(ws.path, config, specId, 'edit')
      if (!loaded.parsed.frontmatter) {
        throw new Error('E_LINT_ERRORS: 缺少有效头信息，无法递增版本号')
      }
      const bumped = await bumpSpecVersionOnDisk(
        loaded.specPath,
        loaded.parsed.rawSha256,
        loaded.parsed.frontmatter.version
      )
      await statusCtrl.runLint(ws.id, ws.path, config, specId).catch(() => undefined)
      return { version: bumped.version }
    })
  )

  orca.panels.handle('spec.diff', ({ specId, fromVersion, toVersion }) =>
    withWs((ws) => diffSpecSnapshotVersions(ws.path, specId, fromVersion, toVersion))
  )
  orca.panels.handle('review.start', ({ specId }) =>
    withWs(async (ws, config) =>
      runs.startReview({ workspace: ws, config, specId, metricsEnabled: await metricsOn() })
    )
  )
  orca.panels.handle('review.cancel', ({ runId }) => withWs((ws) => runs.cancelRun(ws.path, runId)))
  orca.panels.handle('review.decide', ({ runId, findingId, decision }) =>
    withWs(async (ws) => runs.decideFinding(ws.path, runId, findingId, decision, await metricsOn()))
  )
  orca.panels.handle('review.publish', ({ specId, version }) =>
    withWs(async (ws, config) =>
      publishSpecReview({
        orca,
        gateway,
        wsPath: ws.path,
        config,
        specId,
        version,
        metricsEnabled: await metricsOn()
      })
    )
  )
  orca.panels.handle('review.sync', ({ slug }) =>
    withWs((ws) => syncReviewBySlug(orca, gateway, ws.path, slug))
  )
  orca.panels.handle('review.resolveComment', ({ slug, commentId, status, note }) =>
    withWs(async (ws) =>
      resolveReviewComment({
        orca,
        gateway,
        wsPath: ws.path,
        slug,
        commentId,
        status,
        note,
        metricsEnabled: await metricsOn()
      })
    )
  )
  orca.panels.handle('review.close', ({ slug }) =>
    withWs((ws) => closeReviewBySlug(orca, gateway, ws.path, slug))
  )
  orca.panels.handle('review.rotateKey', ({ slug }) =>
    withWs(() => rotateReviewKeyBySlug(orca, gateway, slug))
  )
  orca.panels.handle('review.markApproved', ({ specId, slug }) =>
    withWs(async (ws, config) =>
      markSpecApproved({
        orca,
        gateway,
        wsPath: ws.path,
        config,
        specId,
        slug,
        metricsEnabled: await metricsOn()
      })
    )
  )
  orca.panels.handle('gateway.status', () => runPanel(() => gateway.getStatus()))
  orca.panels.handle('gateway.saveToken', ({ token }) => runPanel(() => gateway.saveToken(token)))
  orca.panels.handle('gateway.clearOverride', () => runPanel(() => gateway.clearOverride()))
  orca.panels.handle('gateway.test', () => runPanel(() => gateway.testConnection()))

  registerWorkerCommands(orca, {
    gateway,
    runs,
    metricsOn,
    runAndBroadcastLint: statusCtrl.runAndBroadcastLint
  })

  orca.events.on('agent.status.changed', (event) => runs.handleAgentStatusChanged(event))
  orca.events.on('workspace.changed', async ({ context }) => {
    const nextWorkspaceId = context?.workspaceId ?? null
    if (lastWorkspaceId !== undefined && lastWorkspaceId === nextWorkspaceId) {
      return
    }
    lastWorkspaceId = nextWorkspaceId
    orca.panels.post('pmspec.workspace.changed', { workspaceId: nextWorkspaceId })
    await statusCtrl.refreshWatcher().catch(() => undefined)
  })
  orca.hooks.on('agent.launch.before', (event, next) => runs.handleLaunchBefore(event, next))
  orca.hooks.on('agent.tool.before', (event) => runs.handleToolBefore(event))

  await runs.recoverOnActivate()
  const syncSec = Math.min(
    600,
    Math.max(30, Number((await orca.settings.get('commentSyncSeconds')) ?? 60))
  )
  syncTimer = setInterval(async () => {
    if (Date.now() - lastPanelRequestAt > 5 * 60_000) {
      return
    }
    const resolved = await resolveActiveWorkspace(orca).catch(() => null)
    if (resolved?.ok) {
      await syncOpenWorkspaceReviews(orca, gateway, resolved.workspace.path, resolved.config)
    }
  }, syncSec * 1000)
  syncTimer.unref?.()
}
