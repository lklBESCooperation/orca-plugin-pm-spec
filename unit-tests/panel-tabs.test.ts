import { describe, expect, it } from './test-kit.ts'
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
  MAX_OPEN_TABS,
  normalizeTabsState,
  openTabInState,
  parseSpecIdFromTabId,
  reconcileTabsWithWorkspaceSpecs,
  specTabId,
  syncSpecTabTitles,
  truncateTabLabel
} from '../src/panel-tabs.ts'

describe('panel-tabs state machine', () => {
  it('initializes with a non-closable default list tab', () => {
    const state = createInitialTabsState()
    expect(state.activeTabId).toBe(LIST_TAB_ID)
    expect(state.tabs).toEqual([
      { id: 'list', kind: 'list', title: '需求列表', closable: false }
    ])
    expect(getActiveTab(state).id).toBe(LIST_TAB_ID)
  })

  it('opens new tabs, deduplicates existing tabs, and updates richer titles', () => {
    let state = createInitialTabsState()
    state = openTabInState(state, createSpecTab('REQ-001'))
    expect(state.activeTabId).toBe('spec:REQ-001')
    expect(state.tabs.map((t) => t.id)).toEqual(['list', 'spec:REQ-001'])

    state = openTabInState(state, createSpecTab('REQ-002', '退款流程'))
    expect(state.activeTabId).toBe('spec:REQ-002')
    expect(state.tabs.map((t) => t.id)).toEqual(['list', 'spec:REQ-001', 'spec:REQ-002'])

    // Re-opening REQ-001 activates it without duplication and upgrades its title.
    state = openTabInState(state, createSpecTab('REQ-001', '商户进件'))
    expect(state.activeTabId).toBe('spec:REQ-001')
    expect(state.tabs).toHaveLength(3)
    expect(state.tabs[1]?.title).toBe('商户进件')

    // Re-opening REQ-001 without title preserves the richer title.
    state = activateTabInState(state, LIST_TAB_ID)
    state = openTabInState(state, createSpecTab('REQ-001'))
    expect(state.activeTabId).toBe('spec:REQ-001')
    expect(state.tabs[1]?.title).toBe('商户进件')
  })

  it('evicts the oldest non-active closable tab when exceeding MAX_OPEN_TABS', () => {
    let state = createInitialTabsState()
    for (let i = 1; i <= MAX_OPEN_TABS + 2; i += 1) {
      state = openTabInState(state, createSpecTab(`REQ-${i}`))
    }
    expect(state.tabs).toHaveLength(MAX_OPEN_TABS)
    expect(state.tabs[0]?.id).toBe(LIST_TAB_ID)
    expect(state.activeTabId).toBe(specTabId(`REQ-${MAX_OPEN_TABS + 2}`))
    // Earliest closable tabs were evicted while keeping list + active.
    expect(state.tabs.some((t) => t.id === 'spec:REQ-1')).toBe(false)
    expect(state.tabs.some((t) => t.id === 'spec:REQ-2')).toBe(false)
  })

  it('protects list tab from closing and activates previous tab when closing active tab', () => {
    let state = createInitialTabsState()
    state = openTabInState(state, createSpecTab('REQ-001', '需求一'))
    state = openTabInState(state, createSpecTab('REQ-002', '需求二'))
    state = openTabInState(state, createGatewayTab())
    expect(state.activeTabId).toBe(GATEWAY_TAB_ID)

    // Cannot close permanent list tab.
    expect(closeTabInState(state, LIST_TAB_ID)).toBe(state)

    // Closing non-active tab keeps current active tab.
    state = closeTabInState(state, 'spec:REQ-001')
    expect(state.activeTabId).toBe(GATEWAY_TAB_ID)
    expect(state.tabs.map((t) => t.id)).toEqual(['list', 'spec:REQ-002', 'gateway'])

    // Closing active tab activates previous tab (REQ-002).
    state = closeTabInState(state, GATEWAY_TAB_ID)
    expect(state.activeTabId).toBe('spec:REQ-002')
    expect(state.tabs.map((t) => t.id)).toEqual(['list', 'spec:REQ-002'])

    // Closing last closable tab falls back to default list tab.
    state = closeTabInState(state, 'spec:REQ-002')
    expect(state.activeTabId).toBe(LIST_TAB_ID)
    expect(state.tabs.map((t) => t.id)).toEqual(['list'])
  })

  it('supports closeOtherTabsInState for both closable and list tabs', () => {
    let state = createInitialTabsState()
    state = openTabInState(state, createSpecTab('REQ-001', '需求一'))
    state = openTabInState(state, createSpecTab('REQ-002', '需求二'))
    state = openTabInState(state, createGatewayTab())

    const keptDetail = closeOtherTabsInState(state, 'spec:REQ-001')
    expect(keptDetail.tabs.map((t) => t.id)).toEqual(['list', 'spec:REQ-001'])
    expect(keptDetail.activeTabId).toBe('spec:REQ-001')

    const keptList = closeOtherTabsInState(state, LIST_TAB_ID)
    expect(keptList.tabs.map((t) => t.id)).toEqual(['list'])
    expect(keptList.activeTabId).toBe(LIST_TAB_ID)
  })

  it('normalizes corrupt persisted data and hydrates legacy route snapshots', () => {
    const normalized = normalizeTabsState({
      tabs: [
        { id: 'bad', kind: 'unknown' },
        { id: 'list', kind: 'list', title: 'hacked', closable: true },
        { id: 'spec:PAY-1', kind: 'detail', specId: 'PAY-1', title: '支付' },
        { id: 'spec:PAY-1', kind: 'detail', specId: 'PAY-1', title: '重复' },
        { id: 'gateway', kind: 'gateway', title: '网关设置' }
      ],
      activeTabId: 'missing-id'
    })
    expect(normalized.tabs.map((t) => t.id)).toEqual(['list', 'spec:PAY-1', 'gateway'])
    expect(normalized.tabs[0]?.closable).toBe(false)
    expect(normalized.tabs[0]?.title).toBe('需求列表')
    expect(normalized.activeTabId).toBe(LIST_TAB_ID)

    const hydratedDetail = hydrateTabsStateFromLegacy(createInitialTabsState(), {
      route: 'detail',
      selectedSpecId: 'PAY-REFUND-001'
    })
    expect(hydratedDetail.activeTabId).toBe('spec:PAY-REFUND-001')
    expect(hydratedDetail.tabs.map((t) => t.id)).toEqual(['list', 'spec:PAY-REFUND-001'])

    const hydratedGateway = hydrateTabsStateFromLegacy(createInitialTabsState(), {
      route: 'gateway',
      selectedSpecId: null
    })
    expect(hydratedGateway.activeTabId).toBe(GATEWAY_TAB_ID)

    // Does not overwrite already-populated tab state.
    const unchanged = hydrateTabsStateFromLegacy(normalized, {
      route: 'gateway',
      selectedSpecId: null
    })
    expect(unchanged).toBe(normalized)
  })

  it('reconciles workspace specs and syncs titles', () => {
    let state = createInitialTabsState()
    state = openTabInState(state, createSpecTab('REQ-001'))
    state = openTabInState(state, createSpecTab('REQ-002'))
    state = openTabInState(state, createGatewayTab())
    state = activateTabInState(state, 'spec:REQ-002')

    const synced = syncSpecTabTitles(state, [
      { specId: 'REQ-001', title: '新标题一' },
      { specId: 'REQ-002', title: '新标题二' }
    ])
    expect(synced.tabs[1]?.title).toBe('新标题一')
    expect(synced.tabs[2]?.title).toBe('新标题二')

    // Remove REQ-002 (active) while keeping REQ-001 and gateway -> activates previous surviving tab REQ-001.
    const reconciled = reconcileTabsWithWorkspaceSpecs(synced, new Set(['REQ-001']))
    expect(reconciled.tabs.map((t) => t.id)).toEqual(['list', 'spec:REQ-001', 'gateway'])
    expect(reconciled.activeTabId).toBe('spec:REQ-001')
  })

  it('parses spec tab IDs and truncates long labels cleanly', () => {
    expect(specTabId('ABC-1')).toBe('spec:ABC-1')
    expect(parseSpecIdFromTabId('spec:ABC-1')).toBe('ABC-1')
    expect(parseSpecIdFromTabId('list')).toBeNull()
    expect(parseSpecIdFromTabId('spec:')).toBeNull()
    expect(truncateTabLabel('REQ-001', 20)).toBe('REQ-001')
    expect(truncateTabLabel('ABCDEFGHIJ', 5)).toBe('ABCD…')
  })
})
