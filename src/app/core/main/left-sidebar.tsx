'use client'

import { isPluginDisplayVisible } from '@/lib/plugins/display-preferences'
import { isPluginKillSwitchActive } from '@/lib/plugins/plugin-kill-switch'
import { shouldFallBackFromUnavailablePluginTab } from '@/lib/plugins/plugin-off-fallback'

import { usePluginLocalization } from '@/lib/plugins/localization'
import { useEffect } from 'react'
import { Tabs, TabsContent } from "@/components/ui/tabs"
import { Files, Highlighter, ListTree, Palette } from "lucide-react"
import { FileSidebar } from "./file"
import { WebInbox } from "./mark/web-inbox"
import { FileActions } from "./file/file-actions"
import { MarkActions } from "./mark/mark-actions"
import { useLocale, useTranslations } from "next-intl"
import { isBuiltInLeftSidebarTab, useSidebarStore } from "@/stores/sidebar"
import { ExpandableTabs } from "@/components/ui/expandable-tabs"
import { cn } from "@/lib/utils"
import { motion } from "framer-motion"
import { CanvasActions, CanvasSidebar } from './canvas/canvas-sidebar'
import { CanvasDisabledPanel } from '@/components/web-chrome/disabled-feature-panels'
import { isEditorFeatureDisabled } from '@/lib/editor-disabled'
import { SidebarSearch } from './sidebar-search'
import { getPluginIcon } from '@/components/plugins/plugin-icon'
import { PluginViewSurface, PluginViewToolbar } from '@/components/plugins/plugin-view-surface'
import { isPluginEnabledInWorkspace } from '@/lib/plugins/internal-types'
import { usePluginStore } from '@/stores/plugins'
import { resolvePluginViewTitle } from '@/app/core/setting/plugins/plugin-display'
import useSettingStore, { useSettingsHydrationStore } from '@/stores/setting'
import { useEditorOutlineStore } from '@/stores/editor-outline'
import { Outline } from './editor/markdown/outline'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'

const SIDEBAR_TABS = [
  { title: "files", icon: Files },
  { title: "notes", icon: Highlighter },
  { title: "canvases", icon: Palette },
] as const

export function LeftSidebar() {
  const { leftSidebarTab, setLeftSidebarTab } = useSidebarStore()
  const outlinePlacement = useSettingStore(state => state.outlinePlacement)
  const settingsReady = useSettingsHydrationStore(state => state.status === 'ready')
  const outlineEditor = useEditorOutlineStore(state => state.active)
  const t = useTranslations()
  // Web fork (Fase 1, DA11-03): canvas is NOT active in the web MVP
  // (KEP-1, AD-33). Gate the canvases tab on the same mode-aware
  // flag the canvas editor tab uses, so CanvasSidebar never mounts
  // in web mode: its loadProjects path throws through getDb() and
  // would render a false empty list with silently throwing
  // actions. The build-static useFeatureFlag('canvas') flag is NOT
  // the gate: it is false for every build including Tauri, where
  // canvas works. In Tauri mode this flag is false and the tab
  // renders exactly as before.
  const canvasDisabled = isEditorFeatureDisabled('canvas')
  const locale = useLocale()
  const pluginsInitialized = usePluginStore((state) => state.initialized)
  // DA13-N04: explicit OFF branch. While the kill switch is active
  // the host never initializes, so the fallback must not wait for
  // `pluginsInitialized`; the plugin surface is known to be empty now.
  const killSwitchActive = isPluginKillSwitchActive()
  const displaySettings = usePluginStore(state => state.deviceSettings)
  const installed = usePluginStore((state) => state.installed)
  usePluginLocalization(installed, locale)
  const workspaceId = usePluginStore((state) => state.currentWorkspaceId)
  const workspaceStates = usePluginStore((state) => state.workspaceStates)
  const pluginTabs = installed.flatMap((plugin) => {
    const state = workspaceId ? workspaceStates[workspaceId]?.[plugin.manifest.id] : undefined
    const enabled = isPluginEnabledInWorkspace(plugin, state)
    return enabled ? (plugin.manifest.contributes.views ?? [])
      .filter((view) => view.location === 'left-sidebar' && isPluginDisplayVisible(displaySettings, plugin.manifest.id, view.location))
      .map((view) => ({ title: resolvePluginViewTitle(plugin, view, locale, state?.settings), icon: getPluginIcon(view.icon), id: `${plugin.manifest.id}:${view.id}` })) : []
  })
  const allTabs = [
    ...SIDEBAR_TABS.map((tab) => ({ ...tab, id: tab.title, title: t(`navigation.${tab.title === 'notes' ? 'record' : tab.title}`) })),
    ...(outlinePlacement === 'sidebar' ? [{ id: 'outline', title: t('navigation.outline'), icon: ListTree }] : []),
    ...pluginTabs,
  ]
  const activeTabAvailable = allTabs.some((tab) => tab.id === leftSidebarTab)

  // DA13-N04: same OFF branch as the settings dialog. When the kill
  // switch is active the plugin store never initializes in web, so
  // waiting for pluginsInitialized would leave a stale plugin tab
  // selected with no fallback to 'files'.
  useEffect(() => {
    if (shouldFallBackFromUnavailablePluginTab({
      settingsReady,
      activeTabAvailable,
      pluginsInitialized,
      killSwitchActive,
    })) void setLeftSidebarTab('files')
  }, [activeTabAvailable, killSwitchActive, pluginsInitialized, setLeftSidebarTab, settingsReady])

  const handleTabChange = (index: number | null) => {
    if (index !== null) {
      const tab = allTabs[index]
      if (tab) setLeftSidebarTab(tab.id)
    }
  }

  const getSelectedIndex = () => {
    return allTabs.findIndex(tab => tab.id === leftSidebarTab)
  }

  // Prepare tabs with translated titles
  const tabs = allTabs
  const activePluginTab = pluginTabs.find((tab) => tab.id === leftSidebarTab)
  const showOutline = leftSidebarTab === 'outline' && outlinePlacement === 'sidebar'

  return (
    <div className="w-full h-full flex flex-col">
      <Tabs value={leftSidebarTab} className="h-full w-full gap-0 overflow-hidden">
        <div className="flex h-12 w-full shrink-0 items-center justify-between border-b px-2">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            <ExpandableTabs
              tabs={tabs}
              onChange={handleTabChange}
              selected={getSelectedIndex()}
              className="shrink-0 flex-nowrap"
            />
          </div>
          {activePluginTab ? (
            <div className="ml-auto mr-1 shrink-0">
              <PluginViewToolbar viewKey={activePluginTab.id} />
            </div>
          ) : null}
          <div className={cn("grid shrink-0", (activePluginTab || leftSidebarTab === 'outline') && "hidden")}>
            <motion.div
              initial={false}
              animate={leftSidebarTab === "files"
                ? { opacity: 1, x: 0 }
                : { opacity: 0, x: -10 }}
              transition={{ duration: 0.2 }}
              className={cn(
                "col-start-1 row-start-1",
                leftSidebarTab !== "files" && "pointer-events-none"
              )}
            >
              <FileActions />
            </motion.div>
            <motion.div
              initial={false}
              animate={leftSidebarTab === "notes"
                ? { opacity: 1, x: 0 }
                : { opacity: 0, x: 10 }}
              transition={{ duration: 0.2 }}
              className={cn(
                "col-start-1 row-start-1",
                leftSidebarTab !== "notes" && "pointer-events-none"
              )}
            >
              <MarkActions />
            </motion.div>
            <motion.div
              initial={false}
              animate={leftSidebarTab === "canvases"
                ? { opacity: 1, x: 0 }
                : { opacity: 0, x: 10 }}
              transition={{ duration: 0.2 }}
              className={cn(
                "col-start-1 row-start-1",
                leftSidebarTab !== "canvases" && "pointer-events-none"
              )}
            >
              {canvasDisabled ? null : <CanvasActions />}
            </motion.div>
          </div>
        </div>
        {activePluginTab ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <PluginViewSurface key={activePluginTab.id} viewKey={activePluginTab.id} toolbarInHeader />
          </div>
        ) : <>
        {showOutline ? (
          <TabsContent value="outline" className="m-0 flex min-h-0 flex-1 flex-col overflow-hidden">
            {outlineEditor && !outlineEditor.editor.isDestroyed ? (
              <Outline
                key={outlineEditor.documentKey}
                editor={outlineEditor.editor}
                documentKey={outlineEditor.documentKey}
                isOpen
                variant="sidebar"
              />
            ) : (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{t('navigation.outline')}</EmptyTitle>
                  <EmptyDescription>{t('editor.outline.sidebarEmpty')}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </TabsContent>
        ) : null}
        <div className={cn('flex min-h-0 flex-1 flex-col', showOutline && 'hidden')}>
        <SidebarSearch activeTab={isBuiltInLeftSidebarTab(leftSidebarTab) && leftSidebarTab !== 'outline' ? leftSidebarTab : 'files'}>
          <div className="relative min-h-0 flex-1">
            <TabsContent
              forceMount
              value="files"
              className="absolute inset-0 m-0 overflow-hidden data-[state=inactive]:hidden"
            >
              <FileSidebar />
            </TabsContent>
            <TabsContent
              forceMount
              value="notes"
              className="absolute inset-0 m-0 overflow-hidden data-[state=inactive]:hidden"
            >
              <WebInbox />
            </TabsContent>
            <TabsContent
              forceMount
              value="canvases"
              className="absolute inset-0 m-0 overflow-hidden data-[state=inactive]:hidden"
            >
              {canvasDisabled ? (
                <div className="h-full overflow-y-auto p-2">
                  <CanvasDisabledPanel />
                </div>
              ) : (
                <CanvasSidebar />
              )}
            </TabsContent>
          </div>
        </SidebarSearch>
        </div>
        </>}
      </Tabs>
    </div>
  )
}
