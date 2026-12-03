'use client'

import { type ComponentType, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { Tabs, TabsContent } from '@/components/ui/tabs'
import useSettingStore from '@/stores/setting'
import {
  settingSections,
  isPluginSettingSection,
  type BuiltinSettingSection,
  type SettingSection,
  useSettingsDialogStore,
} from '@/stores/settings-dialog'
import AboutPage from '../about/page'
import EditorSettingPage from '../editor/page'
import SettingFilePage from '../file/page'
import GeneralSettingsPage from '../general/page'
import RecordSettingPage from '../record/page'
import ShortcutsPage from '../shortcuts/page'
import SecuritySettingsPage from '../security/page'
import { gatedSettingPages } from './setting-disabled-notice'
import { SettingTab } from './setting-tab'
import { hasPluginSettingsContent } from '@/lib/plugins/display-preferences'
import { isPluginKillSwitchActive } from '@/lib/plugins/plugin-kill-switch'
import { shouldFallBackFromUnavailablePluginSection } from '@/lib/plugins/plugin-off-fallback'
import { useShallow } from 'zustand/react/shallow'
import { usePluginStore } from '@/stores/plugins'
import { PluginSettingsPage } from '../plugins/plugin-settings-page'

const settingPages: Record<BuiltinSettingSection, ComponentType> = {
  about: AboutPage,
  general: GeneralSettingsPage,
  security: SecuritySettingsPage,
  record: RecordSettingPage,
  editor: EditorSettingPage,
  file: SettingFilePage,
  shortcuts: ShortcutsPage,
  // Sections that are not usable in the web MVP render only an explicit
  // disabled notice (V2-27 catalogue); their upstream pages stay in the
  // tree for later phases and are never mounted here.
  ...gatedSettingPages,
}

export function SettingsDialog() {
  const t = useTranslations('settings')
  const settingsPlugins = usePluginStore(useShallow(state => state.installed.filter(plugin =>
    state.isEnabled(plugin.manifest.id) && hasPluginSettingsContent(plugin))))
  const initialized = usePluginStore(state => state.initialized)
  // DA13-N04: explicit OFF branch. While the kill switch is active
  // the host never initializes, so the fallback must not wait for
  // `initialized`; the plugin surface is known to be empty now.
  const killSwitchActive = isPluginKillSwitchActive()
  const { lastSettingPage, setLastSettingPage } = useSettingStore()
  const {
    open,
    activeSection,
    closeSettings,
    setActiveSection,
  } = useSettingsDialogStore()
  const contentRef = useRef<HTMLDivElement>(null)
  const [mountedSections, setMountedSections] = useState<SettingSection[]>([activeSection])
  const pluginSectionAvailable = useCallback((section: string) => settingsPlugins.some(plugin =>
    `plugin:${plugin.manifest.id}` === section), [settingsPlugins])
  const selectedSection = shouldFallBackFromUnavailablePluginSection({
    isPluginSection: isPluginSettingSection(activeSection),
    sectionAvailable: pluginSectionAvailable(activeSection),
    initialized,
    killSwitchActive,
  }) ? 'plugins' : activeSection
  const sectionsToRender = [...new Set([...mountedSections, selectedSection])].filter(section =>
    !isPluginSettingSection(section) || pluginSectionAvailable(section))

  useEffect(() => {
    if (shouldFallBackFromUnavailablePluginSection({
      isPluginSection: isPluginSettingSection(activeSection),
      sectionAvailable: pluginSectionAvailable(activeSection),
      initialized,
      killSwitchActive,
    })) {
      setActiveSection('plugins')
      setLastSettingPage('plugins')
    }
  }, [initialized, killSwitchActive, pluginSectionAvailable, activeSection, setActiveSection, setLastSettingPage])

  useEffect(() => {
    if (open) return

    const storedSection =
      lastSettingPage === 'dev' || lastSettingPage === 'chat'
        ? 'general'
        : lastSettingPage === 'webClipper'
          ? 'record'
          : lastSettingPage
    if (isPluginSettingSection(storedSection)) {
      // DA13-N04: explicit OFF branch (see above); do not wait for
      // init while the kill switch is active.
      if (!initialized && !killSwitchActive) return
      const nextSection = pluginSectionAvailable(storedSection) ? storedSection : 'plugins'
      setActiveSection(nextSection)
      if (nextSection !== storedSection) setLastSettingPage(nextSection)
    } else if (settingSections.includes(storedSection as SettingSection)) {
      setActiveSection(storedSection as SettingSection)
    }
    if (lastSettingPage === 'dev' || lastSettingPage === 'chat' || lastSettingPage === 'webClipper') {
      setLastSettingPage(lastSettingPage === 'webClipper' ? 'record' : 'general')
    }
  }, [lastSettingPage, open, setActiveSection, setLastSettingPage, initialized, killSwitchActive, pluginSectionAvailable])

  useLayoutEffect(() => {
    const scrollViewport = contentRef.current?.querySelector<HTMLElement>('[data-setting-scroll] [data-slot="scroll-area-viewport"]')
    scrollViewport?.scrollTo({ top: 0 })
    setMountedSections((sections) => sections.includes(activeSection)
      ? sections
      : [...sections, activeSection])
  }, [activeSection])

  function handleSectionChange(section: string) {
    setActiveSection(section as SettingSection)
    setLastSettingPage(section)
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && closeSettings()}>
      <DialogContent
        showCloseButton
        className="flex h-[min(840px,calc(100vh-2rem))] w-[calc(100vw-3rem)] max-w-[1280px] gap-0 overflow-hidden p-0 sm:w-[calc(100vw-3rem)] sm:max-w-[1280px]"
      >
        <DialogTitle className="sr-only">{t('title')}</DialogTitle>
        <DialogDescription className="sr-only">{t('title')}</DialogDescription>
        <Tabs
          orientation="vertical"
          value={selectedSection}
          onValueChange={handleSectionChange}
          className="h-full min-h-0 w-full flex-1 gap-0"
        >
          <SettingTab />
          {sectionsToRender.map((section) => {
            const SettingPage = isPluginSettingSection(section) ? null : settingPages[section]
            return (
              <TabsContent
                key={section}
                ref={section === selectedSection ? contentRef : undefined}
                value={section}
                forceMount
                className="h-full min-h-0 min-w-0 flex-1 overflow-hidden data-[state=inactive]:hidden"
              >
                {isPluginSettingSection(section) ? <PluginSettingsPage pluginId={section.slice('plugin:'.length)} /> : SettingPage ? <SettingPage /> : null}
              </TabsContent>
            )
          })}
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
