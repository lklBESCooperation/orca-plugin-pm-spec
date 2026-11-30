import {
  atom,
  Box,
  Heading,
  plugin,
  read,
  set,
  settings,
  Skeleton,
  Stack,
  update,
  type PanelContext
} from 'orca'
import {
  GlobalFeedback,
  parseErrorInfo,
  UnsupportedWorkspaceView,
  type HelpKind,
  type PanelErrorInfo
} from './panel-error-feedback.tsx'
import {
  activateTabInState,
  closeOtherTabsInState,
  closeTabInState,
  createGatewayTab,
  createInitialTabsState,
  createSpecTab,
  GATEWAY_TAB_ID,
  getActiveTab,
  hydrateTabsStateFromLegacy,
  LIST_TAB_ID,
  normalizeTabsState,
  openTabInState,
  reconcileTabsWithWorkspaceSpecs,
  syncSpecTabTitles,
  type PanelTabId,
  type PanelTabItem,
  type PanelTabsState
} from './panel-tabs.ts'
import type { RunView, SpecSummary, UnsupportedReason, WorkspaceInfo } from './protocol.ts'
import { GatewaySetupView, type GatewayStatusInfo } from './views/gateway-setup-view.tsx'
import { PanelTabBar } from './views/panel-tab-bar.tsx'
import {
  SpecDetailView,
  type DetailTabKey,
  type SpecDetailData
} from './views/spec-detail-view.tsx'
import { SpecListView } from './views/spec-list-view.tsx'

type RouteKind = 'list' | 'detail' | 'gateway'
type SpecListData = {
  workspace: WorkspaceInfo | null
  unsupportedReason: UnsupportedReason | null
  configErrors: string[]
  specs: SpecSummary[]
}
type DetailCacheEntry = { loading: boolean; data: SpecDetailData | null }

const routeAtom = atom<RouteKind>('pmspec.route', 'list', { persist: 'plugin' })
const selectedSpecIdAtom = atom<string | null>('pmspec.selectedSpecId', null, {
  persist: 'workspace'
})
const activeTabAtom = atom<DetailTabKey>('pmspec.activeTab', 'lint', { persist: 'plugin' })
const tabsStateAtom = atom<PanelTabsState>('pmspec.tabs', createInitialTabsState(), {
  persist: 'workspace'
})
const listStateAtom = atom<{ loading: boolean; data: SpecListData | null }>({
  loading: true,
  data: null
})
const detailBySpecIdAtom = atom<Record<string, DetailCacheEntry>>({})
const detailSubTabBySpecIdAtom = atom<Record<string, DetailTabKey>>({})
const gatewayStatusAtom = atom<GatewayStatusInfo | null>(null)
const gatewayUrlAtom = atom('')
const reviewAgentAtom = atom('pi')
const bannerErrorAtom = atom<PanelErrorInfo | null>(null)
const bannerNoticeAtom = atom<string | null>(null)
const pendingInitAtom = atom(false)
const pendingErrorActionAtom = atom(false)
const helpKindAtom = atom<HelpKind>('none')

function clearFeedback(): void {
  set(bannerErrorAtom, null)
  set(bannerNoticeAtom, null)
  set(helpKindAtom, 'none')
}

function reportError(error: unknown, context?: { specId?: string }): void {
  set(bannerNoticeAtom, null)
  const activeTab = getActiveTab(read(tabsStateAtom))
  const fallbackSpecId =
    context?.specId ?? (activeTab.kind === 'detail' ? activeTab.specId : read(selectedSpecIdAtom))
  set(bannerErrorAtom, parseErrorInfo(error, fallbackSpecId))
}

function isOpenSpecTab(state: PanelTabsState, specId: string): boolean {
  return state.tabs.some((tab) => tab.kind === 'detail' && tab.specId === specId)
}

function findSpecTitleFromList(specId: string): string | undefined {
  return read(listStateAtom).data?.specs.find((spec) => spec.specId === specId)?.title
}

function getDetailSubTab(specId: string): DetailTabKey {
  return read(detailSubTabBySpecIdAtom)[specId] ?? read(activeTabAtom)
}

function setDetailSubTab(specId: string, subTab: DetailTabKey): void {
  update(detailSubTabBySpecIdAtom, (prev) =>
    prev[specId] === subTab ? prev : { ...prev, [specId]: subTab }
  )
  const activeTab = getActiveTab(read(tabsStateAtom))
  if (activeTab.kind === 'detail' && activeTab.specId === specId) {
    set(activeTabAtom, subTab)
  }
}

function syncLegacyAtomsFromActiveTab(state: PanelTabsState): void {
  const active = getActiveTab(state)
  if (active.kind === 'detail') {
    set(routeAtom, 'detail')
    set(selectedSpecIdAtom, active.specId)
    set(activeTabAtom, getDetailSubTab(active.specId))
  } else if (active.kind === 'gateway') {
    set(routeAtom, 'gateway')
  } else {
    set(routeAtom, 'list')
  }
}

function commitTabsState(next: PanelTabsState): void {
  set(tabsStateAtom, next)
  syncLegacyAtomsFromActiveTab(next)
}

function pruneRemovedSpecCaches(
  prevTabs: readonly PanelTabItem[],
  nextTabs: readonly PanelTabItem[]
): void {
  const survivingSpecIds = new Set<string>()
  for (const tab of nextTabs) {
    if (tab.kind === 'detail') {
      survivingSpecIds.add(tab.specId)
    }
  }
  const removedSpecIds: string[] = []
  for (const tab of prevTabs) {
    if (tab.kind === 'detail' && !survivingSpecIds.has(tab.specId)) {
      removedSpecIds.push(tab.specId)
    }
  }
  if (removedSpecIds.length === 0) {
    return
  }
  update(detailBySpecIdAtom, (prev) => {
    let changed = false
    const next = { ...prev }
    for (const specId of removedSpecIds) {
      if (specId in next) {
        delete next[specId]
        changed = true
      }
    }
    return changed ? next : prev
  })
  update(detailSubTabBySpecIdAtom, (prev) => {
    let changed = false
    const next = { ...prev }
    for (const specId of removedSpecIds) {
      if (specId in next) {
        delete next[specId]
        changed = true
      }
    }
    return changed ? next : prev
  })
}

async function loadGatewayInfo(signal?: AbortSignal): Promise<void> {
  try {
    const [allSettings, status] = await Promise.all([
      settings.get(),
      plugin.request('gateway.status', {})
    ])
    if (signal?.aborted) {
      return
    }
    set(gatewayUrlAtom, typeof allSettings.gatewayUrl === 'string' ? allSettings.gatewayUrl : '')
    set(
      reviewAgentAtom,
      typeof allSettings.reviewAgent === 'string' ? allSettings.reviewAgent : 'pi'
    )
    set(gatewayStatusAtom, status)
  } catch {
    if (!signal?.aborted) {
      set(gatewayStatusAtom, null)
    }
  }
}

const LINT_SELF_ECHO_WINDOW_MS = 1500
let inFlightList: Promise<SpecListData | null> | null = null
let pendingListReload = false
const inFlightDetails = new Map<string, Promise<void>>()
const pendingDetailReload = new Set<string>()
const lastDetailStartedAt = new Map<string, number>()
const lastDetailSettledAt = new Map<string, number>()

function resetLoadTracking(): void {
  inFlightList = null
  pendingListReload = false
  inFlightDetails.clear()
  pendingDetailReload.clear()
  lastDetailStartedAt.clear()
  lastDetailSettledAt.clear()
}

function patchSpecLintInList(specId: string, lint: { error: number; warning: number }): boolean {
  let found = false
  update(listStateAtom, (prev) => {
    if (!prev.data) {
      return prev
    }
    const specs = prev.data.specs.map((spec) => {
      if (spec.specId !== specId) {
        return spec
      }
      found = true
      if (spec.lint && spec.lint.error === lint.error && spec.lint.warning === lint.warning) {
        return spec
      }
      return { ...spec, lint }
    })
    return found ? { ...prev, data: { ...prev.data, specs } } : prev
  })
  return found
}

function patchRunInList(run: RunView): void {
  update(listStateAtom, (prev) => {
    if (!prev.data) {
      return prev
    }
    let changed = false
    const specs = prev.data.specs.map((spec) => {
      if (spec.specId !== run.specId) {
        return spec
      }
      changed = true
      return {
        ...spec,
        lastRun: { runId: run.runId, status: run.status, finishedAt: run.finishedAt }
      }
    })
    return changed ? { ...prev, data: { ...prev.data, specs } } : prev
  })
}

function patchReviewIssuesInList(slug: string, openIssues: number): void {
  update(listStateAtom, (prev) => {
    if (!prev.data) {
      return prev
    }
    let changed = false
    const specs = prev.data.specs.map((spec) => {
      if (!spec.openReview || spec.openReview.slug !== slug) {
        return spec
      }
      if (spec.openReview.openIssues === openIssues) {
        return spec
      }
      changed = true
      return { ...spec, openReview: { ...spec.openReview, openIssues } }
    })
    return changed ? { ...prev, data: { ...prev.data, specs } } : prev
  })
}

function loadSpecList(
  signal?: AbortSignal,
  options?: { force?: boolean }
): Promise<SpecListData | null> {
  if (inFlightList) {
    if (options?.force) {
      pendingListReload = true
    }
    return inFlightList
  }
  const run = (async () => {
    try {
      const data = await plugin.request('spec.list', {})
      if (signal?.aborted) {
        return null
      }
      set(listStateAtom, { loading: false, data })
      if (!data.unsupportedReason && data.specs.length > 0) {
        const currentTabs = read(tabsStateAtom)
        const syncedTabs = syncSpecTabTitles(currentTabs, data.specs)
        if (syncedTabs !== currentTabs) {
          commitTabsState(syncedTabs)
        }
      }
      return data
    } catch (error) {
      if (!signal?.aborted) {
        update(listStateAtom, (prev) => ({ loading: false, data: prev.data }))
        reportError(error)
      }
      return null
    } finally {
      inFlightList = null
      if (pendingListReload && !signal?.aborted) {
        pendingListReload = false
        void loadSpecList(signal)
      }
    }
  })()
  inFlightList = run
  return run
}

function loadSpecDetail(
  specId: string,
  signal?: AbortSignal,
  options?: { force?: boolean }
): Promise<void> {
  const existing = inFlightDetails.get(specId)
  if (existing) {
    if (options?.force) {
      pendingDetailReload.add(specId)
    }
    return existing
  }
  lastDetailStartedAt.set(specId, Date.now())
  update(detailBySpecIdAtom, (prev) => ({
    ...prev,
    [specId]: { loading: true, data: prev[specId]?.data ?? null }
  }))
  const run = (async () => {
    try {
      const detail = await plugin.request('spec.detail', { specId })
      if (!signal?.aborted) {
        const currentTabs = read(tabsStateAtom)
        if (isOpenSpecTab(currentTabs, specId)) {
          update(detailBySpecIdAtom, (prev) => ({
            ...prev,
            [specId]: { loading: false, data: detail }
          }))
          const syncedTabs = syncSpecTabTitles(currentTabs, [
            { specId, title: detail.summary.title }
          ])
          if (syncedTabs !== currentTabs) {
            commitTabsState(syncedTabs)
          }
        }
      }
    } catch (error) {
      if (!signal?.aborted) {
        update(detailBySpecIdAtom, (prev) => ({
          ...prev,
          [specId]: { loading: false, data: prev[specId]?.data ?? null }
        }))
        reportError(error, { specId })
      }
    } finally {
      inFlightDetails.delete(specId)
      lastDetailSettledAt.set(specId, Date.now())
      if (pendingDetailReload.delete(specId) && !signal?.aborted) {
        void loadSpecDetail(specId, signal)
      }
    }
  })()
  inFlightDetails.set(specId, run)
  return run
}

async function openSpecTab(specId: string, tab?: DetailTabKey): Promise<void> {
  clearFeedback()
  if (tab) {
    setDetailSubTab(specId, tab)
  }
  const nextTabs = openTabInState(
    read(tabsStateAtom),
    createSpecTab(specId, findSpecTitleFromList(specId))
  )
  commitTabsState(nextTabs)
  await loadSpecDetail(specId, undefined, { force: true })
}

function openGatewayTab(): void {
  clearFeedback()
  commitTabsState(openTabInState(read(tabsStateAtom), createGatewayTab()))
  void loadGatewayInfo()
}

function activateTabSideEffects(state: PanelTabsState): void {
  const active = getActiveTab(state)
  if (active.kind === 'detail') {
    const cached = read(detailBySpecIdAtom)[active.specId]
    if (!cached || (!cached.loading && !cached.data)) {
      void loadSpecDetail(active.specId)
    }
  } else if (active.kind === 'gateway') {
    void loadGatewayInfo()
  }
}

function selectPanelTab(tabId: PanelTabId): void {
  clearFeedback()
  const prev = read(tabsStateAtom)
  const next = activateTabInState(prev, tabId)
  if (next === prev) {
    return
  }
  commitTabsState(next)
  activateTabSideEffects(next)
}

function closePanelTab(tabId: PanelTabId): void {
  clearFeedback()
  const prev = read(tabsStateAtom)
  const next = closeTabInState(prev, tabId)
  if (next === prev) {
    return
  }
  pruneRemovedSpecCaches(prev.tabs, next.tabs)
  commitTabsState(next)
  activateTabSideEffects(next)
}

function closeOtherPanelTabs(keepTabId: PanelTabId): void {
  clearFeedback()
  const prev = read(tabsStateAtom)
  const next = closeOtherTabsInState(prev, keepTabId)
  if (next === prev) {
    return
  }
  pruneRemovedSpecCaches(prev.tabs, next.tabs)
  commitTabsState(next)
  activateTabSideEffects(next)
}

function patchRunInDetail(run: RunView): void {
  update(detailBySpecIdAtom, (prev) => {
    const entry = prev[run.specId]
    if (!entry?.data || entry.data.summary.specId !== run.specId) {
      return prev
    }
    const idx = entry.data.runs.findIndex((item) => item.runId === run.runId)
    const runs =
      idx === -1
        ? [run, ...entry.data.runs]
        : entry.data.runs.map((item, i) => (i === idx ? run : item))
    return {
      ...prev,
      [run.specId]: { ...entry, data: { ...entry.data, runs } }
    }
  })
}

async function runBusyTask(fn: () => Promise<void>): Promise<void> {
  if (read(pendingErrorActionAtom)) {
    return
  }
  set(pendingErrorActionAtom, true)
  try {
    await fn()
  } catch (error) {
    reportError(error)
  } finally {
    set(pendingErrorActionAtom, false)
  }
}

function toggleHelp(kind: Exclude<HelpKind, 'none'>): void {
  set(helpKindAtom, read(helpKindAtom) === kind ? 'none' : kind)
}

function startWorkspaceInit(): void {
  if (read(pendingInitAtom)) {
    return
  }
  clearFeedback()
  set(pendingInitAtom, true)
  void plugin
    .request('workspace.init', {})
    .then(() => loadSpecList())
    .then(() => set(bannerNoticeAtom, '已初始化规格工作区'))
    .catch((error) => reportError(error))
    .finally(() => set(pendingInitAtom, false))
}

function FeedbackHeader({
  workspacePath,
  selectedSpecId
}: {
  workspacePath: string | null
  selectedSpecId: string | null
}) {
  return (
    <GlobalFeedback
      workspacePath={workspacePath}
      selectedSpecId={selectedSpecId}
      errorInfo={read(bannerErrorAtom)}
      notice={read(bannerNoticeAtom)}
      helpKind={read(helpKindAtom)}
      pendingAction={read(pendingErrorActionAtom)}
      reviewAgent={read(reviewAgentAtom)}
      onClearFeedback={clearFeedback}
      onDismissNotice={() => set(bannerNoticeAtom, null)}
      onToggleHelp={toggleHelp}
      onNavigateDetail={(specId, tab) => void runBusyTask(() => openSpecTab(specId, tab))}
      onNavigateGateway={openGatewayTab}
      onOpenSpecFile={(specId) =>
        void runBusyTask(() => plugin.request('spec.open', { specId }).then(() => undefined))
      }
      onRetryPrecheck={(specId) =>
        void runBusyTask(async () => {
          patchRunInDetail(await plugin.request('review.start', { specId }))
          clearFeedback()
          await openSpecTab(specId, 'precheck')
        })
      }
      onBumpVersion={(specId, tip) =>
        void runBusyTask(async () => {
          const res = await plugin.request('spec.bumpVersion', { specId })
          clearFeedback()
          await Promise.all([
            loadSpecDetail(specId, undefined, { force: true }),
            loadSpecList(undefined, { force: true })
          ])
          set(bannerNoticeAtom, `已递增版本号至 v${res.version}，${tip}`)
        })
      }
      onRefreshList={() =>
        void runBusyTask(() => loadSpecList(undefined, { force: true }).then(() => undefined))
      }
      onTestGateway={() =>
        void runBusyTask(async () => {
          const res = await plugin.request('gateway.test', {})
          if (res.ok) {
            clearFeedback()
            set(bannerNoticeAtom, `网关连接正常（${res.latencyMs} ms）`)
          } else {
            openGatewayTab()
          }
        })
      }
      onSwitchAgent={(agent) => {
        set(reviewAgentAtom, agent)
        void settings.set('reviewAgent', agent).then(() => {
          set(bannerNoticeAtom, `已将 AI 预检智能体切换为 ${agent}`)
          set(helpKindAtom, 'none')
        })
      }}
    />
  )
}

export function setup(ctx: PanelContext): void {
  resetLoadTracking()
  const normalizedTabs = normalizeTabsState(read(tabsStateAtom))
  const initialTabs = hydrateTabsStateFromLegacy(normalizedTabs, {
    route: read(routeAtom),
    selectedSpecId: read(selectedSpecIdAtom)
  })
  const initialActiveTab = getActiveTab(initialTabs)
  if (initialActiveTab.kind === 'detail') {
    setDetailSubTab(initialActiveTab.specId, read(activeTabAtom))
  }
  commitTabsState(initialTabs)

  const reloadDetailIfOpen = (specId?: string) => {
    const currentTabs = read(tabsStateAtom)
    if (specId) {
      if (isOpenSpecTab(currentTabs, specId)) {
        void loadSpecDetail(specId, ctx.signal)
      }
      return
    }
    const active = getActiveTab(currentTabs)
    if (active.kind === 'detail') {
      void loadSpecDetail(active.specId, ctx.signal)
    }
  }

  ctx.subscriptions.push(
    { dispose: resetLoadTracking },
    plugin.on('pmspec.lint.updated', ({ specId, error, warning }) => {
      const found = patchSpecLintInList(specId, { error, warning })
      if (!found && !inFlightList) {
        void loadSpecList(ctx.signal)
      }
      if (!isOpenSpecTab(read(tabsStateAtom), specId)) {
        return
      }
      // `spec.detail` itself calls `runAndBroadcastLint`, which emits `pmspec.lint.updated`.
      // Suppress self-echoes within the active/recent fetch window to prevent infinite loops.
      const now = Date.now()
      const startedAt = lastDetailStartedAt.get(specId) ?? 0
      const settledAt = lastDetailSettledAt.get(specId) ?? 0
      if (
        inFlightDetails.has(specId) ||
        now - startedAt < LINT_SELF_ECHO_WINDOW_MS ||
        now - settledAt < LINT_SELF_ECHO_WINDOW_MS
      ) {
        return
      }
      void loadSpecDetail(specId, ctx.signal)
    }),
    plugin.on('pmspec.run.updated', (run) => {
      patchRunInDetail(run)
      patchRunInList(run)
      if (run.status !== 'launching' && run.status !== 'running' && run.status !== 'collecting') {
        void loadSpecList(ctx.signal, { force: true })
        reloadDetailIfOpen(run.specId)
      }
    }),
    plugin.on('pmspec.review.updated', ({ slug, openIssues }) => {
      patchReviewIssuesInList(slug, openIssues)
      const currentTabs = read(tabsStateAtom)
      const detailMap = read(detailBySpecIdAtom)
      for (const [specId, entry] of Object.entries(detailMap)) {
        if (
          isOpenSpecTab(currentTabs, specId) &&
          entry.data?.reviews.some((rev) => rev.slug === slug) &&
          !inFlightDetails.has(specId)
        ) {
          void loadSpecDetail(specId, ctx.signal)
        }
      }
    }),
    plugin.on('pmspec.workspace.changed', () => {
      clearFeedback()
      void loadSpecList(ctx.signal, { force: true }).then((list) => {
        if (ctx.signal.aborted) {
          return
        }
        const prevTabs = read(tabsStateAtom)
        if (!list || list.unsupportedReason) {
          const reconciled = reconcileTabsWithWorkspaceSpecs(prevTabs, new Set())
          pruneRemovedSpecCaches(prevTabs.tabs, reconciled.tabs)
          commitTabsState(reconciled)
          return
        }
        const validIds = new Set(list.specs.map((spec) => spec.specId))
        const reconciled = reconcileTabsWithWorkspaceSpecs(prevTabs, validIds)
        const synced = syncSpecTabTitles(reconciled, list.specs)
        pruneRemovedSpecCaches(prevTabs.tabs, synced.tabs)
        commitTabsState(synced)
        const active = getActiveTab(synced)
        if (active.kind === 'detail') {
          void loadSpecDetail(active.specId, ctx.signal, { force: true })
        }
      })
    }),
    settings.onDidChange(() => void loadGatewayInfo(ctx.signal))
  )

  void loadGatewayInfo(ctx.signal)
  void loadSpecList(ctx.signal)
  if (initialActiveTab.kind === 'detail') {
    void loadSpecDetail(initialActiveTab.specId, ctx.signal)
  }
}

export default function Panel() {
  const tabsState = normalizeTabsState(read(tabsStateAtom))
  const activeTab = getActiveTab(tabsState)
  const listState = read(listStateAtom)
  const detailBySpecId = read(detailBySpecIdAtom)
  const detailSubTabs = read(detailSubTabBySpecIdAtom)
  const gatewayStatus = read(gatewayStatusAtom)
  const workspacePath = listState.data?.workspace?.path ?? null
  const gatewayConfigured = gatewayStatus?.configured ?? false
  const openSpecIds = tabsState.tabs
    .filter((tab): tab is Extract<PanelTabItem, { kind: 'detail' }> => tab.kind === 'detail')
    .map((tab) => tab.specId)
  const activeSpecId = activeTab.kind === 'detail' ? activeTab.specId : read(selectedSpecIdAtom)

  const shared = {
    onOpenGateway: openGatewayTab,
    onError: reportError,
    onNotify: (message: string) => set(bannerNoticeAtom, message),
    onClearFeedback: clearFeedback
  }

  let bodyContent = null
  if (activeTab.kind === 'gateway') {
    bodyContent = (
      <GatewaySetupView
        gatewayUrl={read(gatewayUrlAtom)}
        gatewayStatus={gatewayStatus}
        onBack={() => closePanelTab(GATEWAY_TAB_ID)}
        onGatewayChanged={() => loadGatewayInfo()}
        {...shared}
      />
    )
  } else if (listState.loading && !listState.data) {
    bodyContent = (
      <Stack gap="md">
        <Heading level={2}>需求中心</Heading>
        <Skeleton shape="block" lines={4} label="正在加载规格工作区" />
      </Stack>
    )
  } else {
    const listData = listState.data
    if (!listData || listData.unsupportedReason !== null || !listData.workspace) {
      bodyContent = (
        <UnsupportedWorkspaceView
          workspace={listData?.workspace ?? null}
          unsupportedReason={listData?.unsupportedReason ?? 'no-workspace'}
          configErrors={listData?.configErrors ?? []}
          pendingInit={read(pendingInitAtom)}
          onInitWorkspace={startWorkspaceInit}
          onOpenGateway={openGatewayTab}
          onOpenConfigHelp={() => toggleHelp('config')}
          onRefreshList={() => void loadSpecList(undefined, { force: true })}
        />
      )
    } else if (activeTab.kind === 'detail') {
      const detailEntry = detailBySpecId[activeTab.specId] ?? { loading: true, data: null }
      const subTab = detailSubTabs[activeTab.specId] ?? read(activeTabAtom)
      bodyContent = (
        <SpecDetailView
          specId={activeTab.specId}
          loading={detailEntry.loading}
          detail={detailEntry.data}
          activeTab={subTab}
          gatewayConfigured={gatewayConfigured}
          onTabChange={(tab) => setDetailSubTab(activeTab.specId, tab)}
          onBack={() => selectPanelTab(LIST_TAB_ID)}
          onCloseTab={() => closePanelTab(activeTab.id)}
          onRefreshDetail={() => loadSpecDetail(activeTab.specId, undefined, { force: true })}
          onRefreshList={() => loadSpecList(undefined, { force: true }).then(() => undefined)}
          onRunPatched={patchRunInDetail}
          {...shared}
        />
      )
    } else {
      bodyContent = (
        <SpecListView
          workspace={listData.workspace}
          specs={listData.specs}
          openSpecIds={openSpecIds}
          gatewayConfigured={gatewayConfigured}
          onSelectSpec={(specId) => openSpecTab(specId)}
          onSpecCreated={async (specId) => {
            await loadSpecList(undefined, { force: true })
            await openSpecTab(specId, 'lint')
          }}
          onRefresh={() => loadSpecList(undefined, { force: true }).then(() => undefined)}
          {...shared}
        />
      )
    }
  }

  return (
    <Box direction="column" gap="md" padding="md">
      <PanelTabBar
        tabs={tabsState.tabs}
        activeTabId={activeTab.id}
        specCount={listState.data?.specs.length ?? 0}
        gatewayConfigured={gatewayConfigured}
        onSelectTab={selectPanelTab}
        onCloseTab={closePanelTab}
        onCloseOtherTabs={closeOtherPanelTabs}
        onOpenGateway={openGatewayTab}
      />
      <Box direction="column" gap="md" grow minWidth={0}>
        <FeedbackHeader workspacePath={workspacePath} selectedSpecId={activeSpecId} />
        {bodyContent}
      </Box>
    </Box>
  )
}
