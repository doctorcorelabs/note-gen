'use client'
import { DisabledSettingSection } from '../components/setting-disabled-notice'
import { isTauri } from '@/lib/platform/detect'
import { getEffectivePluginWebPhase, phaseAtLeast } from '@/lib/plugins/plugin-phase-sets'
import type { PluginWebPhase } from '@/lib/plugins/plugin-web-phase'
import { isPluginKillSwitchActive } from '@/lib/plugins/plugin-kill-switch'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Blocks, CircleAlert, RefreshCw } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { getLatestDesktopRelease, hasNewerVersion } from './plugin-display'
import { loadPluginMessages } from '@/lib/plugins/localization'
import { useSettingsDialogStore } from '@/stores/settings-dialog'
import { usePluginStore } from '@/stores/plugins'
import useSettingStore from '@/stores/setting'
import { SettingType } from '../components/setting-base'
import { DeveloperTab } from './developer-tab'
import { InstalledPluginsTab } from './installed-plugins-tab'
import { MarketplaceTab } from './marketplace-tab'
import { UpdatesTab } from './updates-tab'

// Phase order (desain E3 seksi 8 butir 1): 'off' < 'p1' < 'p2' <
// 'p3'. The shared phaseAtLeast helper lives in
// plugin-phase-sets.ts (E4 K-P3-2 promotes the local copy that
// used to live here); never compare with === 'p2', that would
// close p3.

/** Gate decision for the plugins settings page (E3-37): the page
 * opens at effective phase p2 and stays open at p3; off and p1
 * keep the disabled panel. Pure so the unit test can pin it
 * without rendering. */
export function pluginsSettingsPageOpenForPhase(phase: PluginWebPhase): boolean {
  return phaseAtLeast(phase, 'p2')
}

/** The marketplace tab stays closed on web in E4 (desain E4
 * seksi 4.5, R3): opening it needs a separate design decision.
 * The E3 comment that it "opens in E4" was an assumption, not a
 * decision; E4 corrects it. Desktop keeps it. */
export function isPluginMarketplaceOpen(): boolean {
  return isTauri()
}

function PluginsSettingPage({ mobile = false }: { mobile?: boolean }) {
  const t = useTranslations('settings.plugins')
  const locale = useLocale()
  const initialized = usePluginStore((state) => state.initialized)
  const installed = usePluginStore((state) => state.installed)
  const catalog = usePluginStore((state) => state.catalog)
  const logs = usePluginStore((state) => state.logs)
  const developerMode = useSettingStore(state => state.developerMode)
  const [tab, setTab] = useState('installed')
  const marketOpen = isPluginMarketplaceOpen()
  // K-UI-11: read at render, like settings-dialog.tsx does; no
  // polling and no new subscription.
  const killSwitchActive = isPluginKillSwitchActive()
  const [marketQuery, setMarketQuery] = useState('')
  const [marketInstallPluginId, setMarketInstallPluginId] = useState<string | null>(null)
  const discoveryRequest = useSettingsDialogStore(state => state.pluginDiscoveryRequest)
  const clearDiscoveryRequest = useSettingsDialogStore(state => state.clearPluginDiscoveryRequest)
  const [enablePluginId, setEnablePluginId] = useState<string | null>(null)
  function offerEnablement(pluginId: string) {
    setEnablePluginId(pluginId)
    setTab('installed')
  }
  const appVersion = useSettingStore((state) => state.version)
  const initialize = usePluginStore((state) => state.initialize)
  const refreshMarket = usePluginStore((state) => state.refreshMarket)
  const [initializationError, setInitializationError] = useState<string | null>(null)
  const [, setLocalizationRevision] = useState(0)

  const updateCount = useMemo(() => {
    const catalogById = new Map((catalog?.plugins ?? []).map((plugin) => [plugin.id, plugin]))
    return installed.filter((plugin) => {
      if (plugin.source !== 'marketplace') return false
      const entry = catalogById.get(plugin.manifest.id)
      return hasNewerVersion(plugin.activeVersion, entry ? getLatestDesktopRelease(entry, appVersion)?.version : undefined)
    }).length
  }, [appVersion, catalog?.plugins, installed])

  async function initializePage() {
    setInitializationError(null)
    try {
      await initialize()
      // K-UI-6: the marketplace is closed on web in p2, so there
      // is no catalog to refresh; the updates tab reads the empty
      // catalog as "no updates known", not an error.
      if (!mobile && marketOpen) await refreshMarket()
    } catch (reason) {
      setInitializationError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  useEffect(() => {
    if (!discoveryRequest || mobile) return
    setMarketQuery(discoveryRequest.query)
    setMarketInstallPluginId(discoveryRequest.installPluginId ?? null)
    if (marketOpen) setTab('market')
    clearDiscoveryRequest()
    if (marketOpen) void refreshMarket(true)
  }, [discoveryRequest, mobile, clearDiscoveryRequest, refreshMarket, marketOpen])

  useEffect(() => {
    void initializePage()
  }, [])

  useEffect(() => {
    if ((mobile && tab !== 'installed') || (!developerMode && tab === 'developer') || (!marketOpen && tab === 'market')) {
      setTab('installed')
    }
  }, [developerMode, mobile, tab, marketOpen])

  useEffect(() => {
    if (!initialized) return
    let cancelled = false
    void Promise.allSettled(installed.map((plugin) => loadPluginMessages(plugin, locale))).then(() => {
      if (!cancelled) setLocalizationRevision((revision) => revision + 1)
    })
    return () => {
      cancelled = true
    }
  }, [initialized, installed, locale])

  return (
    <SettingType id="plugins" title={t('title')} desc={mobile ? t('descMobile') : t('desc')} icon={<Blocks />}>
      {initializationError ? (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertTitle>{t('initializationFailed')}</AlertTitle>
          <AlertDescription className="flex flex-col gap-3">
            <span>{initializationError}</span>
            <Button variant="outline" size="sm" className="self-start" onClick={() => void initializePage()}>
              <RefreshCw data-icon="inline-start" />{t('actions.retry')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : !initialized ? (
        <div className="flex min-h-56 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
          <Spinner />{t('loading')}
        </div>
      ) : (
        <Tabs value={tab} onValueChange={setTab} className="gap-5">
          {killSwitchActive ? (
            <Alert>
              <CircleAlert />
              <AlertTitle>{t('killSwitchBanner.title')}</AlertTitle>
              <AlertDescription>{t('killSwitchBanner.desc')}</AlertDescription>
            </Alert>
          ) : null}
          <TabsList className="max-w-full justify-start">
            <TabsTrigger value="installed">
              {t('tabs.installed')}
              <Badge variant="secondary">{installed.length}</Badge>
            </TabsTrigger>
            {!mobile ? <TabsTrigger value="market" disabled={!marketOpen}>
              {t('ux.discover')}
              {catalog ? <Badge variant="secondary">{catalog.plugins.length}</Badge> : null}
            </TabsTrigger> : null}
            {!mobile ? <TabsTrigger value="updates">
              {t('tabs.updates')}
              {updateCount > 0 ? <Badge variant="secondary">{updateCount}</Badge> : null}
            </TabsTrigger> : null}
            {!mobile && developerMode ? <TabsTrigger value="developer">
              {t('tabs.developer')}
              {logs.some(entry => entry.level === 'error') ? <CircleAlert aria-label={t('labels.attention')} /> : null}
            </TabsTrigger> : null}
          </TabsList>
          {!mobile && !marketOpen ? <p className="text-sm text-muted-foreground">{t('marketClosedNote')}</p> : null}
          {!mobile && marketOpen ? <TabsContent value="market"><MarketplaceTab query={marketQuery} onQueryChange={setMarketQuery} onInstalled={offerEnablement} installPluginId={marketInstallPluginId} onInstallRequestHandled={() => setMarketInstallPluginId(null)} /></TabsContent> : null}
          <TabsContent value="installed" className="flex flex-col gap-4">
            <InstalledPluginsTab enablePluginId={enablePluginId} onEnablePromptHandled={() => setEnablePluginId(null)} />
          </TabsContent>
          {!mobile ? <TabsContent value="updates"><UpdatesTab updatesOnly /></TabsContent> : null}
          {!mobile && developerMode ? <TabsContent value="developer"><DeveloperTab onImported={offerEnablement} /></TabsContent> : null}
        </Tabs>
      )}
    </SettingType>
  )
}

// Web fork (Fase 1, A30-01): same self-gate as sync/backup
// (S-P0-07, AD-20). The settings dialog already renders the
// disabled marker for this section, but the direct route mounted
// the full upstream page in web mode. The upstream page stays in
// the tree for later phases; desktop behavior is unchanged.
//
// E3 (K-UI-2, desain seksi 4.2): the gate is the EFFECTIVE phase,
// not the Tauri marker and not the build constant. Off and p1 keep
// the disabled panel; p2 opens the full page, and p3 opens it too
// (phaseAtLeast, never === 'p2').
export default function GatedPluginsSettingPage({ mobile = false }: { mobile?: boolean }) {
  if (isTauri() || pluginsSettingsPageOpenForPhase(getEffectivePluginWebPhase())) {
    return <PluginsSettingPage mobile={mobile} />
  }
  return <DisabledSettingSection section="plugins" />
}
