export const LIST_TAB_ID = 'list' as const
export const GATEWAY_TAB_ID = 'gateway' as const
export const MAX_OPEN_TABS = 12

export type PanelTabItem =
  | { id: typeof LIST_TAB_ID; kind: 'list'; title: string; closable: false }
  | { id: `spec:${string}`; kind: 'detail'; specId: string; title: string; closable: true }
  | { id: typeof GATEWAY_TAB_ID; kind: 'gateway'; title: string; closable: true }

export type PanelTabId = PanelTabItem['id']

export type PanelTabsState = {
  tabs: PanelTabItem[]
  activeTabId: PanelTabId
}

export type LegacyRouteSnapshot = {
  route: 'list' | 'detail' | 'gateway'
  selectedSpecId: string | null
}

export const DEFAULT_LIST_TAB: Extract<PanelTabItem, { kind: 'list' }> = {
  id: LIST_TAB_ID,
  kind: 'list',
  title: '需求列表',
  closable: false
}

const SPEC_TAB_PREFIX = 'spec:'

export function specTabId(specId: string): `spec:${string}` {
  return `${SPEC_TAB_PREFIX}${specId}`
}

export function parseSpecIdFromTabId(tabId: string): string | null {
  if (!tabId.startsWith(SPEC_TAB_PREFIX)) {
    return null
  }
  const specId = tabId.slice(SPEC_TAB_PREFIX.length)
  return specId.length > 0 ? specId : null
}

export function createSpecTab(
  specId: string,
  title?: string
): Extract<PanelTabItem, { kind: 'detail' }> {
  const trimmedTitle = title?.trim()
  return {
    id: specTabId(specId),
    kind: 'detail',
    specId,
    title: trimmedTitle && trimmedTitle.length > 0 ? trimmedTitle : specId,
    closable: true
  }
}

export function createGatewayTab(): Extract<PanelTabItem, { kind: 'gateway' }> {
  return {
    id: GATEWAY_TAB_ID,
    kind: 'gateway',
    title: '网关设置',
    closable: true
  }
}

export function createInitialTabsState(): PanelTabsState {
  return {
    tabs: [{ ...DEFAULT_LIST_TAB }],
    activeTabId: LIST_TAB_ID
  }
}

export function getActiveTab(state: PanelTabsState): PanelTabItem {
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0] ?? DEFAULT_LIST_TAB
}

export function truncateTabLabel(text: string, maxChars = 20): string {
  const chars = [...text]
  if (chars.length <= maxChars) {
    return text
  }
  if (maxChars <= 1) {
    return chars.slice(0, Math.max(0, maxChars)).join('')
  }
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePersistedTab(item: unknown): PanelTabItem | null {
  if (!isRecord(item)) {
    return null
  }
  if (item.kind === 'gateway' || item.id === GATEWAY_TAB_ID) {
    return createGatewayTab()
  }
  if (item.kind === 'detail') {
    const rawSpecId =
      typeof item.specId === 'string' && item.specId.trim().length > 0
        ? item.specId.trim()
        : typeof item.id === 'string'
          ? parseSpecIdFromTabId(item.id)
          : null
    if (!rawSpecId) {
      return null
    }
    const rawTitle = typeof item.title === 'string' ? item.title : undefined
    return createSpecTab(rawSpecId, rawTitle)
  }
  return null
}

function trimTabsToLimit(tabs: PanelTabItem[], preferredId?: PanelTabId): PanelTabItem[] {
  const next = [...tabs]
  while (next.length > MAX_OPEN_TABS) {
    const evictIdx = next.findIndex(
      (item) => item.closable && (preferredId === undefined || item.id !== preferredId)
    )
    if (evictIdx !== -1) {
      next.splice(evictIdx, 1)
    } else {
      const fallbackIdx = next.findIndex((item) => item.closable)
      if (fallbackIdx === -1) {
        break
      }
      next.splice(fallbackIdx, 1)
    }
  }
  return next
}

export function normalizeTabsState(raw: unknown): PanelTabsState {
  if (!isRecord(raw) || !Array.isArray(raw.tabs)) {
    return createInitialTabsState()
  }
  const seen = new Set<string>([LIST_TAB_ID])
  const normalized: PanelTabItem[] = [{ ...DEFAULT_LIST_TAB }]
  for (const entry of raw.tabs) {
    const parsed = parsePersistedTab(entry)
    if (!parsed || seen.has(parsed.id)) {
      continue
    }
    seen.add(parsed.id)
    normalized.push(parsed)
  }
  const rawActiveId = typeof raw.activeTabId === 'string' ? raw.activeTabId : LIST_TAB_ID
  const capped = trimTabsToLimit(
    normalized,
    seen.has(rawActiveId) ? (rawActiveId as PanelTabId) : undefined
  )
  const activeExists = capped.some((tab) => tab.id === rawActiveId)
  return {
    tabs: capped,
    activeTabId: activeExists ? (rawActiveId as PanelTabId) : LIST_TAB_ID
  }
}

export function hydrateTabsStateFromLegacy(
  current: PanelTabsState,
  legacy: LegacyRouteSnapshot
): PanelTabsState {
  if (
    current.tabs.length !== 1 ||
    current.tabs[0]?.id !== LIST_TAB_ID ||
    current.activeTabId !== LIST_TAB_ID
  ) {
    return current
  }
  if (legacy.route === 'detail' && legacy.selectedSpecId) {
    return openTabInState(current, createSpecTab(legacy.selectedSpecId))
  }
  if (legacy.route === 'gateway') {
    return openTabInState(current, createGatewayTab())
  }
  return current
}

export function openTabInState(state: PanelTabsState, tab: PanelTabItem): PanelTabsState {
  const existingIndex = state.tabs.findIndex((item) => item.id === tab.id)
  if (existingIndex !== -1) {
    const existing = state.tabs[existingIndex]
    let nextTabs = state.tabs
    if (
      tab.kind === 'detail' &&
      existing.kind === 'detail' &&
      tab.title !== tab.specId &&
      tab.title !== existing.title
    ) {
      nextTabs = state.tabs.map((item, index) =>
        index === existingIndex ? { ...existing, title: tab.title } : item
      )
    }
    if (nextTabs === state.tabs && state.activeTabId === tab.id) {
      return state
    }
    return {
      tabs: nextTabs,
      activeTabId: tab.id
    }
  }

  const nextTabs = [...state.tabs, tab]
  while (nextTabs.length > MAX_OPEN_TABS) {
    const evictIdx = nextTabs.findIndex(
      (item) => item.closable && item.id !== state.activeTabId && item.id !== tab.id
    )
    if (evictIdx !== -1) {
      nextTabs.splice(evictIdx, 1)
    } else {
      const fallbackIdx = nextTabs.findIndex((item) => item.closable && item.id !== tab.id)
      if (fallbackIdx === -1) {
        break
      }
      nextTabs.splice(fallbackIdx, 1)
    }
  }
  return {
    tabs: nextTabs,
    activeTabId: tab.id
  }
}

export function activateTabInState(state: PanelTabsState, tabId: PanelTabId): PanelTabsState {
  if (state.activeTabId === tabId) {
    return state
  }
  if (!state.tabs.some((tab) => tab.id === tabId)) {
    return state
  }
  return {
    ...state,
    activeTabId: tabId
  }
}

export function closeTabInState(state: PanelTabsState, tabId: PanelTabId): PanelTabsState {
  const idx = state.tabs.findIndex((tab) => tab.id === tabId)
  if (idx === -1 || !state.tabs[idx].closable) {
    return state
  }
  const nextTabs = state.tabs.filter((_, i) => i !== idx)
  if (state.activeTabId !== tabId) {
    const activeStillExists = nextTabs.some((tab) => tab.id === state.activeTabId)
    return {
      tabs: nextTabs,
      activeTabId: activeStillExists ? state.activeTabId : LIST_TAB_ID
    }
  }
  const nextActive = nextTabs[idx - 1] ?? nextTabs[0] ?? DEFAULT_LIST_TAB
  return {
    tabs: nextTabs,
    activeTabId: nextActive.id
  }
}

export function closeOtherTabsInState(
  state: PanelTabsState,
  keepTabId: PanelTabId
): PanelTabsState {
  const keepTab = state.tabs.find((tab) => tab.id === keepTabId)
  if (!keepTab || keepTab.id === LIST_TAB_ID) {
    const listTab = state.tabs.find((tab) => tab.id === LIST_TAB_ID) ?? { ...DEFAULT_LIST_TAB }
    if (state.tabs.length === 1 && state.tabs[0]?.id === LIST_TAB_ID && state.activeTabId === LIST_TAB_ID) {
      return state
    }
    return {
      tabs: [listTab],
      activeTabId: LIST_TAB_ID
    }
  }
  const listTab = state.tabs.find((tab) => tab.id === LIST_TAB_ID) ?? { ...DEFAULT_LIST_TAB }
  const nextTabs = [listTab, keepTab]
  if (
    state.tabs.length === nextTabs.length &&
    state.tabs[0]?.id === listTab.id &&
    state.tabs[1]?.id === keepTab.id &&
    state.activeTabId === keepTab.id
  ) {
    return state
  }
  return {
    tabs: nextTabs,
    activeTabId: keepTab.id
  }
}

export function syncSpecTabTitles(
  state: PanelTabsState,
  specs: readonly { specId: string; title: string }[]
): PanelTabsState {
  if (specs.length === 0) {
    return state
  }
  const titleBySpecId = new Map<string, string>()
  for (const spec of specs) {
    const trimmed = spec.title.trim()
    if (trimmed.length > 0) {
      titleBySpecId.set(spec.specId, trimmed)
    }
  }
  let changed = false
  const nextTabs = state.tabs.map((tab) => {
    if (tab.kind !== 'detail') {
      return tab
    }
    const nextTitle = titleBySpecId.get(tab.specId)
    if (!nextTitle || nextTitle === tab.title) {
      return tab
    }
    changed = true
    return { ...tab, title: nextTitle }
  })
  return changed ? { ...state, tabs: nextTabs } : state
}

export function reconcileTabsWithWorkspaceSpecs(
  state: PanelTabsState,
  validSpecIds: ReadonlySet<string>
): PanelTabsState {
  const nextTabs = state.tabs.filter((tab) => tab.kind !== 'detail' || validSpecIds.has(tab.specId))
  if (nextTabs.length === state.tabs.length) {
    return state
  }
  if (nextTabs.some((tab) => tab.id === state.activeTabId)) {
    return {
      ...state,
      tabs: nextTabs
    }
  }
  const prevIdx = state.tabs.findIndex((tab) => tab.id === state.activeTabId)
  const survivingSet = new Set(nextTabs.map((tab) => tab.id))
  let nextActiveId: PanelTabId = LIST_TAB_ID
  for (let i = prevIdx - 1; i >= 0; i -= 1) {
    const candidate = state.tabs[i]
    if (candidate && survivingSet.has(candidate.id)) {
      nextActiveId = candidate.id
      break
    }
  }
  return {
    tabs: nextTabs,
    activeTabId: nextActiveId
  }
}
