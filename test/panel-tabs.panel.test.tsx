import { afterEach, assert, describe, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from '../src/panel.tsx'
import type { SpecSummary, WorkspaceInfo } from '../src/protocol.ts'

const WORKSPACE: WorkspaceInfo = {
  id: 'folder:pm-spec-tab-test',
  name: 'pay-specs',
  path: '/Users/pm/pay-specs',
  hostId: 'local'
}

const SPECS: SpecSummary[] = [
  {
    specId: 'PAY-REFUND-001',
    title: '商户自助退款',
    status: 'in-review',
    version: 3,
    path: 'specs/PAY-REFUND-001/spec.md',
    lint: { error: 0, warning: 0 },
    lastRun: null,
    openReview: null
  },
  {
    specId: 'PAY-SETTLE-002',
    title: '清结算手续费返还',
    status: 'draft',
    version: 1,
    path: 'specs/PAY-SETTLE-002/spec.md',
    lint: { error: 1, warning: 0 },
    lastRun: null,
    openReview: null
  }
]

const GATEWAY_STATUS = {
  configured: true,
  tokenStored: true,
  protection: 'os-keyring' as const,
  source: 'host' as const,
  authMode: 'static' as const,
  effectiveGatewayUrl: 'https://share.example.com',
  hasPluginOverride: false,
  envGatewayUrl: '',
  envTokenStored: false,
  envUrlVar: null,
  envTokenVar: null,
  hostGatewayUrl: 'https://share.example.com',
  hostConnected: true,
  hostEnvOverrideActive: false,
  hostUnreadableError: null
}

function makeDetail(spec: SpecSummary) {
  return {
    summary: spec,
    lint: { issues: [], durationMs: 8 },
    snapshots: [],
    currentSha256: 'a'.repeat(64),
    runs: [],
    reviews: []
  }
}

function createPanelHost(options?: {
  specs?: SpecSummary[]
  persisted?: { plugin?: Record<string, unknown>; workspace?: Record<string, unknown> }
}) {
  let currentSpecs = options?.specs ?? SPECS
  const host = mockHost({
    capabilities: ['workspace:read', 'settings:own', 'storage:own', 'secrets:own'],
    settings: { gatewayUrl: '', reviewAgent: 'pi' },
    requests: {
      'gateway.status': GATEWAY_STATUS,
      'spec.list': () => ({
        workspace: WORKSPACE,
        unsupportedReason: null,
        configErrors: [],
        specs: currentSpecs
      }),
      'spec.detail': (input) => {
        const specId = (input as { specId?: string } | undefined)?.specId
        const match = currentSpecs.find((s) => s.specId === specId) ?? currentSpecs[0]
        return makeDetail(match)
      }
    }
  })
  return {
    host,
    setSpecs: (next: SpecSummary[]) => {
      currentSpecs = next
    }
  }
}

const mountedPanels: TestPanel[] = []

afterEach(async () => {
  while (mountedPanels.length > 0) {
    const current = mountedPanels.pop()
    await current?.unmount()
  }
})

describe('Panel tab navigation and lifecycle', () => {
  test('opens multiple spec tabs and gateway tab without full-page overwrite, deduplicates, and falls back on close', async () => {
    const { host } = createPanelHost()
    const mounted = await mount(panel, { host })
    mountedPanels.push(mounted)

    assert.deepEqual(mounted.errors, [])
    assert.deepEqual(mounted.warnings, [])
    assert.deepEqual(mounted.refusals, [])

    // Default permanent list tab is visible.
    assert.ok(mounted.find({ type: 'Button', text: '需求列表 (2)' }))

    // Open first spec detail tab from list.
    const viewButtons = mounted.findAll({ type: 'Button', text: '查看详情' })
    assert.equal(viewButtons.length, 2)
    await mounted.press(viewButtons[0])

    assert.ok(mounted.find({ type: 'Button', text: 'PAY-REFUND-001' }))
    assert.ok(mounted.find({ type: 'Heading', text: 'PAY-REFUND-001 · 商户自助退款' }))

    // Switch back to list tab and open second spec detail tab.
    await mounted.press(mounted.find({ type: 'Button', text: '需求列表 (2)' })!)
    assert.ok(mounted.find({ type: 'Button', text: '切至标签页' }))
    await mounted.press(mounted.find({ type: 'Button', text: '查看详情' })!)

    assert.ok(mounted.find({ type: 'Button', text: 'PAY-SETTLE-002' }))
    assert.ok(mounted.find({ type: 'Heading', text: 'PAY-SETTLE-002 · 清结算手续费返还' }))

    // Clicking PAY-REFUND-001 tab switches back without duplicating tabs.
    await mounted.press(mounted.find({ type: 'Button', text: 'PAY-REFUND-001' })!)
    assert.equal(mounted.findAll({ type: 'Button', text: 'PAY-REFUND-001' }).length, 1)
    assert.ok(mounted.find({ type: 'Heading', text: 'PAY-REFUND-001 · 商户自助退款' }))

    // Opening gateway tab keeps existing spec tabs intact.
    await mounted.press(mounted.find({ type: 'IconButton', label: '打开网关设置' })!)
    assert.ok(mounted.find({ type: 'IconButton', label: '关闭 网关设置' }))
    assert.ok(mounted.find({ type: 'Heading', text: '分享网关配置' }))
    assert.ok(mounted.find({ type: 'Button', text: 'PAY-REFUND-001' }))
    assert.ok(mounted.find({ type: 'Button', text: 'PAY-SETTLE-002' }))

    // Closing active gateway tab activates previous tab (PAY-SETTLE-002).
    await mounted.press(mounted.find({ type: 'IconButton', label: '关闭 网关设置' })!)
    assert.equal(mounted.find({ type: 'IconButton', label: '关闭 网关设置' }), null)
    assert.ok(mounted.find({ type: 'Heading', text: 'PAY-SETTLE-002 · 清结算手续费返还' }))

    // Closing non-active tab PAY-REFUND-001 keeps PAY-SETTLE-002 active.
    await mounted.press(mounted.find({ type: 'IconButton', label: '关闭 PAY-REFUND-001' })!)
    assert.equal(mounted.find({ type: 'Button', text: 'PAY-REFUND-001' }), null)
    assert.ok(mounted.find({ type: 'Heading', text: 'PAY-SETTLE-002 · 清结算手续费返还' }))

    // Closing remaining tab falls back to permanent list tab.
    await mounted.press(mounted.find({ type: 'IconButton', label: '关闭 PAY-SETTLE-002' })!)
    assert.equal(mounted.find({ type: 'Button', text: 'PAY-SETTLE-002' }), null)
    assert.ok(mounted.find({ type: 'Button', text: '需求列表 (2)' }))
    assert.equal(mounted.findAll({ type: 'Button', text: '查看详情' }).length, 2)

    assert.deepEqual(mounted.errors, [])
    assert.deepEqual(mounted.warnings, [])
    assert.deepEqual(mounted.refusals, [])
  })

  test('hydrates legacy persisted route state and reconciles closed specs on workspace change', async () => {
    const { host, setSpecs } = createPanelHost()
    const mounted = await mount(panel, {
      host,
      persisted: {
        plugin: { 'pmspec.route': 'detail', 'pmspec.activeTab': 'precheck' },
        workspace: { 'pmspec.selectedSpecId': 'PAY-REFUND-001' }
      }
    })
    mountedPanels.push(mounted)

    assert.ok(mounted.find({ type: 'Button', text: 'PAY-REFUND-001' }))
    assert.ok(mounted.find({ type: 'Heading', text: 'PAY-REFUND-001 · 商户自助退款' }))

    // Switch workspace where PAY-REFUND-001 no longer exists.
    setSpecs([SPECS[1]])
    await mounted.post('pmspec.workspace.changed', { workspaceId: WORKSPACE.id })
    await mounted.settled()

    assert.equal(mounted.find({ type: 'Button', text: 'PAY-REFUND-001' }), null)
    assert.ok(mounted.find({ type: 'Button', text: '需求列表 (1)' }))
    assert.deepEqual(mounted.errors, [])
    assert.deepEqual(mounted.warnings, [])
  })
})
