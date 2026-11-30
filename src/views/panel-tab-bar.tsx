import { Box, Button, IconButton, Row, Toolbar, type IconName } from 'orca'
import {
  GATEWAY_TAB_ID,
  truncateTabLabel,
  type PanelTabId,
  type PanelTabItem
} from '../panel-tabs.ts'

export type PanelTabBarProps = {
  tabs: readonly PanelTabItem[]
  activeTabId: PanelTabId
  specCount: number
  gatewayConfigured: boolean
  onSelectTab: (tabId: PanelTabId) => void
  onCloseTab: (tabId: PanelTabId) => void
  onCloseOtherTabs: (keepTabId: PanelTabId) => void
  onOpenGateway: () => void
}

function tabPresentation(
  tab: PanelTabItem,
  specCount: number
): { icon: IconName; label: string; tooltip: string } {
  if (tab.kind === 'list') {
    const label = specCount > 0 ? `需求列表 (${specCount})` : '需求列表'
    return {
      icon: 'layers',
      label,
      tooltip: '查看当前工作区全部需求列表'
    }
  }
  if (tab.kind === 'gateway') {
    return {
      icon: 'settings',
      label: tab.title,
      tooltip: '分享网关配置'
    }
  }
  const hasDistinctTitle = tab.title.trim().length > 0 && tab.title !== tab.specId
  return {
    icon: 'file-text',
    label: truncateTabLabel(tab.specId, 20),
    tooltip: hasDistinctTitle ? `${tab.specId} · ${tab.title}` : tab.specId
  }
}

export function PanelTabBar(props: PanelTabBarProps) {
  const closableCount = props.tabs.filter((tab) => tab.closable).length
  const showGatewayShortcut = props.activeTabId !== GATEWAY_TAB_ID

  return (
    <Box
      direction="row"
      align="center"
      justify="between"
      gap="xs"
      wrap
      padding="xs"
      border
      radius="md"
      background="muted"
    >
      <Toolbar label="需求中心标签页" gap="xs">
        {props.tabs.map((tab) => {
          const isActive = tab.id === props.activeTabId
          const { icon, label, tooltip } = tabPresentation(tab, props.specCount)
          const closeTargetName = tab.kind === 'detail' ? tab.specId : tab.title
          return (
            <Box
              key={tab.id}
              direction="row"
              align="center"
              gap="none"
              border={isActive ? 'accent' : true}
              radius="sm"
              background={isActive ? 'card' : 'none'}
            >
              <Button
                size="xs"
                variant={isActive ? 'solid' : 'ghost'}
                tone={isActive ? 'accent' : 'neutral'}
                icon={icon}
                tooltip={tooltip}
                onPress={() => props.onSelectTab(tab.id)}
              >
                {label}
              </Button>
              {tab.closable ? (
                <IconButton
                  icon="close"
                  label={`关闭 ${closeTargetName}`}
                  tooltip={`关闭标签页：${closeTargetName}`}
                  size="xs"
                  variant="ghost"
                  tone="neutral"
                  onPress={() => props.onCloseTab(tab.id)}
                />
              ) : null}
            </Box>
          )
        })}
      </Toolbar>

      <Row gap="xs" align="center">
        {closableCount > 1 ? (
          <Button
            size="xs"
            variant="ghost"
            tooltip="保留需求列表与当前标签页，关闭其余标签页"
            onPress={() => props.onCloseOtherTabs(props.activeTabId)}
          >
            关闭其他
          </Button>
        ) : null}
        {showGatewayShortcut ? (
          <IconButton
            icon="settings"
            label="打开网关设置"
            tooltip={
              props.gatewayConfigured ? '打开网关设置标签页（已就绪）' : '打开网关设置标签页（未配置）'
            }
            variant="ghost"
            tone={props.gatewayConfigured ? 'neutral' : 'warning'}
            size="xs"
            onPress={props.onOpenGateway}
          />
        ) : null}
      </Row>
    </Box>
  )
}
