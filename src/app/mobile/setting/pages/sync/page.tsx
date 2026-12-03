'use client'

import { FileDown, Info, Loader2, RefreshCcw } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useEffect, useMemo, useRef, useState } from 'react'
import { platform } from '@/lib/platform'
import { isTauri } from '@/lib/platform/detect'
import { GithubSync } from '@/app/core/setting/sync/github-sync'
import { GiteeSync } from '@/app/core/setting/sync/gitee-sync'
import { GitlabSync } from '@/app/core/setting/sync/gitlab-sync'
import { GiteaSync } from '@/app/core/setting/sync/gitea-sync'
import { S3Sync } from '@/app/core/setting/sync/s3-sync'
import { WebDAVSync } from '@/app/core/setting/sync/webdav-sync'
import { SelfHostedSync } from '@/app/core/setting/sync/self-hosted-sync'
import { SelfHostedPersonalDataOptions } from '@/app/core/setting/sync/self-hosted-personal-data-options'
import { UsePlatformButton } from '@/app/core/setting/sync/components/use-platform-button'
import { restorePlatformSwitchRecovery, usePlatformSwitchStore } from '@/stores/sync-platform-switch'
import { PlatformSwitchProgress } from '@/app/core/setting/sync/components/platform-switch-progress'
import { WorkspaceRepoMapping } from '@/app/core/setting/sync/components/workspace-repo-mapping'
import { DataSyncOverview } from '@/app/core/setting/sync/components/data-sync-overview'
import { MobileSelectDrawer } from '@/app/mobile/components/mobile-select-drawer'
import { CloudFolderSync } from '@/app/core/setting/sync/cloud-folder-sync'
import { RecordSyncStatusBanner } from '@/components/record-sync-status-banner'
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '@/components/ui/item'
import { Switch } from '@/components/ui/switch'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { RepoNames, SyncStateEnum } from '@/lib/sync/github.types'
import { hasConfiguredSelfHostedSync } from '@/lib/diagnostics/self-hosted'
import { checkSyncProviderStatus } from '@/lib/sync/provider-status'
import { supportsCloudFolderWorkspace } from '@/lib/sync/cloud-folder'
import type { SyncRepoPlatform, WorkspaceSyncRepos } from '@/lib/sync/workspace-repos'
import useSettingStore, { useSettingsHydrationStore } from '@/stores/setting'
import useSyncStore from '@/stores/sync'
import { SYNC_PLATFORMS, SYNC_PLATFORM_INFO, SyncPlatform, type CloudFolderConfig } from '@/types/sync'

function isRepoSyncPlatform(platformName: SyncPlatform): platformName is SyncRepoPlatform {
  return platformName === 'github'
    || platformName === 'gitee'
    || platformName === 'gitlab'
    || platformName === 'gitea'
}

function SyncPage() {
  const t = useTranslations()
  const settingsReady = useSettingsHydrationStore(state => state.status === 'ready')
  const {
    primaryBackupMethod,
    autoSync,
    setAutoSync,
    autoRecordSyncEnabled,
    setAutoRecordSyncEnabled,
    autoSettingsSyncEnabled,
    setAutoSettingsSyncEnabled,
    autoConversationSyncEnabled,
    setAutoConversationSyncEnabled,
    excludeSensitiveConfig,
    setExcludeSensitiveConfig,
    autoPullOnOpen,
    setAutoPullOnOpen,
    workspacePath,
    workspaceHistory,
    setGithubCustomSyncRepo,
    setGiteeCustomSyncRepo,
    setGitlabCustomSyncRepo,
    setGiteaCustomSyncRepo,
    developerMode,
  } = useSettingStore()
  const {
    syncRepoState,
    giteeSyncRepoState,
    gitlabSyncProjectState,
    giteaSyncRepoState,
    s3Connected,
    webdavConnected,
    cloudFolderConnected,
    selfHostedConnected,
    providerChecks,
  } = useSyncStore()

  const [tab, setTab] = useState<SyncPlatform>(primaryBackupMethod)
  const [isLoading, setIsLoading] = useState(true)
  const [cloudFolderConfig, setCloudFolderConfig] = useState<CloudFolderConfig | null>(null)
  const [workspaceRepos, setWorkspaceRepos] = useState<Record<string, WorkspaceSyncRepos>>({})
  const [hasSelfHostedConfiguration, setHasSelfHostedConfiguration] = useState(false)
  const selectedTabRef = useRef(tab)
  selectedTabRef.current = tab

  const standardPlatforms = useMemo(
    () => SYNC_PLATFORMS.filter(platformName => platformName !== 'cloudFolder'
      && (platformName !== 'selfHosted'
        || developerMode
        || primaryBackupMethod === 'selfHosted'
        || hasSelfHostedConfiguration)),
    [developerMode, hasSelfHostedConfiguration, primaryBackupMethod],
  )
  // DA-12-16: the iOS/Android cloud-folder panels are gone. The
  // generic cloudFolder panel (shared with desktop) replaces the
  // iCloud/oneDrive tabs on every mobile platform; platform.os
  // is no longer consulted here.
  const availablePlatforms: SyncPlatform[] = [...standardPlatforms, 'cloudFolder']

  useEffect(() => {
    let cancelled = false
    void hasConfiguredSelfHostedSync().then(configured => {
      if (!cancelled) setHasSelfHostedConfiguration(configured)
    })
    return () => {
      cancelled = true
    }
  }, [selfHostedConnected])

  const workspaceOptions = useMemo(
    () => Array.from(new Set([workspacePath, '', ...workspaceHistory])),
    [workspaceHistory, workspacePath],
  )

  useEffect(() => {
    let cancelled = false

    async function loadWorkspaceRepos() {
      const { getWorkspaceSyncRepos } = await import('@/lib/sync/workspace-repos')
      const entries = await Promise.all(workspaceOptions.map(async (path) => {
        return [path, await getWorkspaceSyncRepos(path)] as const
      }))
      if (!cancelled) setWorkspaceRepos(Object.fromEntries(entries))
    }

    void loadWorkspaceRepos()
    return () => {
      cancelled = true
    }
  }, [workspaceOptions])

  async function handleWorkspaceRepoChange(workspacePath: string, repoPlatform: SyncRepoPlatform, repo: string) {
    const setters: Record<SyncRepoPlatform, (value: string, targetWorkspacePath?: string) => Promise<void>> = {
      github: setGithubCustomSyncRepo,
      gitee: setGiteeCustomSyncRepo,
      gitlab: setGitlabCustomSyncRepo,
      gitea: setGiteaCustomSyncRepo,
    }

    await setters[repoPlatform](repo, workspacePath)
    setWorkspaceRepos(current => ({
      ...current,
      [workspacePath]: {
        ...current[workspacePath],
        [repoPlatform]: repo,
      },
    }))
  }

  useEffect(() => {
    async function loadPrimaryBackupMethod() {
      try {
        await restorePlatformSwitchRecovery()
        const store = await platform.store.load('store.json')
        const savedMethod = await store.get<SyncPlatform>('primaryBackupMethod')
        setCloudFolderConfig(await store.get<CloudFolderConfig>('cloudFolderSyncConfig') ?? null)
        if (savedMethod) {
          setTab(usePlatformSwitchStore.getState().platform || savedMethod)
        }
      } catch (error) {
        console.error('Failed to load primary backup method:', error)
      } finally {
        setIsLoading(false)
      }
    }

    void loadPrimaryBackupMethod()
  }, [])

  const selectedSyncPlatform = tab

  useEffect(() => {
    if (!settingsReady || isLoading || selectedSyncPlatform === 'local') return
    // DA-12-16: the iOS/Android panels used to restore and check
    // their own matching provider, so this effect skipped the
    // cloudFolder check. The generic CloudFolderSync panel only
    // tests the connection when a folder is picked, not on mount,
    // so the generic cloudFolder check runs here: it tests exactly
    // the saved cloudFolderSyncConfig.
    let active = true
    const isActive = () => active
      && selectedTabRef.current === tab
      && useSettingsHydrationStore.getState().status === 'ready'
      && useSettingStore.getState().workspacePath === workspacePath
    void checkSyncProviderStatus(selectedSyncPlatform, { isActive }).catch(error => {
      if (isActive()) console.error('Failed to check the selected sync platform:', error)
    })
    return () => { active = false }
  }, [isLoading, selectedSyncPlatform, settingsReady, tab, workspacePath])

  const currentSyncState = getCurrentSyncState(selectedSyncPlatform)
  const isFileAutoSyncDisabled = currentSyncState !== SyncStateEnum.success
  const isCloudFolderTab = selectedSyncPlatform === 'cloudFolder'
  // DA-12-16: the old page enabled file auto-sync on the oneDrive
  // tab and disabled it on the iCloud tab. The unified tab keeps
  // that behavior through the same gate the sync engine uses
  // (supportsCloudFolderWorkspace): OneDrive configs work
  // everywhere, folder configs only on Android (content://). The
  // config is read once at page load; changing the folder inside
  // the panel refreshes this flag on the next visit, while the
  // engine itself always reads the live config.
  const supportsCloudFolderFileSync = cloudFolderConfig
    ? supportsCloudFolderWorkspace(cloudFolderConfig)
    : false

  function getCurrentSyncState(platform: SyncPlatform) {
    if (providerChecks[platform] === 'checking') return SyncStateEnum.checking
    switch (platform) {
      case 'local':
        return SyncStateEnum.success
      case 'github':
        return syncRepoState
      case 'gitee':
        return giteeSyncRepoState
      case 'gitlab':
        return gitlabSyncProjectState
      case 'gitea':
        return giteaSyncRepoState
      case 's3':
        return s3Connected ? SyncStateEnum.success : SyncStateEnum.fail
      case 'webdav':
        return webdavConnected ? SyncStateEnum.success : SyncStateEnum.fail
      case 'cloudFolder':
        return cloudFolderConnected ? SyncStateEnum.success : SyncStateEnum.fail
      case 'selfHosted':
        return selfHostedConnected ? SyncStateEnum.success : SyncStateEnum.fail
      default:
        return syncRepoState
    }
  }

  function getProviderLabel(platform: SyncPlatform) {
    if (platform === 'local') return t('settings.sync.local.title')
    if (platform === 'cloudFolder') return t('settings.sync.cloudFolder.title')
    if (platform === 'selfHosted') return t('settings.sync.selfHosted.title')
    return SYNC_PLATFORM_INFO[platform].name
  }

  function handleTabChange(value: string) {
    const nextTab = value as SyncPlatform
    setTab(nextTab)
  }

  async function handleExcludeSensitiveConfigChange(checked: boolean) {
    if (!checked) {
      const accepted = await platform.dialog.confirm(t('settings.sync.autoDataSyncPrivacyDisableConfirm'), {
        title: t('settings.sync.autoDataSyncPrivacyTitle'),
        kind: 'warning',
      })
      if (!accepted) return
    }

    await setExcludeSensitiveConfig(checked)
  }

  function renderSyncContent() {
    switch (tab) {
      case 'local':
        return (
          <Item variant="outline">
            <ItemContent>
              <ItemTitle>{t('settings.sync.local.title')}</ItemTitle>
              <ItemDescription>{t('settings.sync.local.description')}</ItemDescription>
            </ItemContent>
          </Item>
        )
      case 'github':
        return <GithubSync />
      case 'gitee':
        return <GiteeSync />
      case 'gitlab':
        return <GitlabSync />
      case 'gitea':
        return <GiteaSync />
      case 's3':
        return <S3Sync />
      case 'webdav':
        return <WebDAVSync />
      case 'selfHosted':
        return <SelfHostedSync />
      case 'cloudFolder':
        return <CloudFolderSync />
      default:
        return <GithubSync />
    }
  }

  if (isLoading) {
    return (
      <div className="flex min-h-80 items-center justify-center">
        <Loader2 className="size-8 animate-spin text-muted-foreground" />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <PlatformSwitchProgress />
      <p className="text-sm leading-relaxed text-muted-foreground">
        {selectedSyncPlatform === 'local' ? t('settings.sync.local.description') : t('settings.sync.desc')}
      </p>

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold">{t('settings.sync.platformSettings')}</h2>
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <MobileSelectDrawer
              title={t('settings.sync.selectPlatform')}
              value={tab}
              onValueChange={handleTabChange}
              placeholder={t('settings.sync.selectPlatform')}
              className="h-11"
              options={availablePlatforms.map(platformName => ({
                value: platformName,
                label: getProviderLabel(platformName),
              }))}
            />
          </div>
          <div className="shrink-0 [&>button]:h-auto [&>button]:min-h-11 [&>button]:w-full [&>button]:whitespace-normal sm:[&>button]:w-auto">
            <UsePlatformButton
              platform={selectedSyncPlatform}
              disabled={currentSyncState !== SyncStateEnum.success}
            />
          </div>
        </div>
        {renderSyncContent()}
        {isRepoSyncPlatform(tab) ? (
          <WorkspaceRepoMapping
            platform={tab}
            workspaceOptions={workspaceOptions}
            currentWorkspacePath={workspacePath}
            workspaceRepos={workspaceRepos}
            defaultRepoName={RepoNames.sync}
            onRepoChange={(targetWorkspacePath, repo) => handleWorkspaceRepoChange(targetWorkspacePath, tab, repo)}
          />
        ) : null}
      </section>

      {tab === 'selfHosted' && <Alert>
        <RefreshCcw />
        <AlertTitle>{t('settings.sync.selfHosted.automaticSyncTitle')}</AlertTitle>
        <AlertDescription>{t('settings.sync.selfHosted.automaticSyncDescription')}</AlertDescription>
      </Alert>}

      {tab !== 'local' && tab !== 'selfHosted' ? <section className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold">{t('settings.sync.noteSettings')}</h2>

        <Item variant="outline">
          <ItemMedia variant="icon"><RefreshCcw className="size-4" /></ItemMedia>
          <ItemContent>
            <ItemTitle>{t('settings.sync.autoSync')}</ItemTitle>
            <ItemDescription>{t('settings.sync.autoSyncDesc')}</ItemDescription>
          </ItemContent>
          <ItemActions>
            <MobileSelectDrawer
              title={t('settings.sync.autoSync')}
              value={autoSync}
              onValueChange={(value) => setAutoSync(value)}
              disabled={isFileAutoSyncDisabled || (isCloudFolderTab && !supportsCloudFolderFileSync)}
              className="min-w-32"
              placeholder={t('settings.sync.autoSyncOptions.placeholder')}
              options={[
                { value: 'disabled', label: t('settings.sync.autoSyncOptions.disabled') },
                { value: '2', label: t('settings.sync.autoSyncOptions.2s') },
                { value: '3', label: t('settings.sync.autoSyncOptions.3s') },
                { value: '5', label: t('settings.sync.autoSyncOptions.5s') },
                { value: '10', label: t('settings.sync.autoSyncOptions.10s') },
                { value: '20', label: t('settings.sync.autoSyncOptions.20s') },
                { value: '30', label: t('settings.sync.autoSyncOptions.30s') },
                { value: '60', label: t('settings.sync.autoSyncOptions.1m') },
                { value: '120', label: t('settings.sync.autoSyncOptions.2m') },
              ]}
            />
          </ItemActions>
        </Item>

        <Item variant="outline">
          <ItemMedia variant="icon"><FileDown className="size-4" /></ItemMedia>
          <ItemContent>
            <ItemTitle>{t('settings.sync.autoPullOnOpen')}</ItemTitle>
            <ItemDescription>{t('settings.sync.autoPullOnOpenDesc')}</ItemDescription>
          </ItemContent>
          <ItemActions className="mobile-setting-inline-action">
            <Switch
              checked={autoPullOnOpen}
              onCheckedChange={setAutoPullOnOpen}
              disabled={isFileAutoSyncDisabled || (isCloudFolderTab && !supportsCloudFolderFileSync)}
            />
          </ItemActions>
        </Item>

      </section> : null}

      {tab === 'selfHosted' ? <SelfHostedPersonalDataOptions /> : tab !== 'local' ? <DataSyncOverview
        mobile
        autoRecordSyncEnabled={autoRecordSyncEnabled}
        autoSettingsSyncEnabled={autoSettingsSyncEnabled}
        autoConversationSyncEnabled={autoConversationSyncEnabled}
        excludeSensitiveConfig={excludeSensitiveConfig}
        onRecordSyncChange={setAutoRecordSyncEnabled}
        onSettingsSyncChange={setAutoSettingsSyncEnabled}
        onConversationSyncChange={setAutoConversationSyncEnabled}
        onSensitiveConfigChange={handleExcludeSensitiveConfigChange}
      /> : null}
      {tab !== 'local' && tab !== 'selfHosted' && autoRecordSyncEnabled ? <RecordSyncStatusBanner showWaitingProvider /> : null}
    </div>
  )
}

// Web fork (Fase 1, S-P0-07): mobile equivalent of the settings
// dialog gate (AD-20). The mobile sync page mounted the full
// upstream sync UI, including credential fields that can never
// save in web mode. In web mode render only this marker with the
// same settings.disabled.sync catalog copy; the upstream page
// stays in the tree for later phases. Desktop and mobile-shell
// behavior is unchanged.
function MobileSyncDisabledNotice() {
  const t = useTranslations('settings')
  return (
    <div data-disabled-setting-section="sync" className="p-4">
      <Alert>
        <Info />
        <AlertTitle>{t('sync.title')}</AlertTitle>
        <AlertDescription>{t('disabled.sync')}</AlertDescription>
      </Alert>
    </div>
  )
}

export default function GatedMobileSyncPage() {
  if (!isTauri()) {
    return <MobileSyncDisabledNotice />
  }
  return <SyncPage />
}
