import { platform } from '@/lib/platform'
import {
  PLUGIN_ERROR_CODES,
  PluginError,
  type PluginErrorCode,
} from '@notegen/plugin-api'
import { checkIsTauri } from '@/lib/check'
import { assertPluginsEnabled } from '@/lib/plugins/plugin-kill-switch'
import type { ForkPluginPlatform } from '@/lib/plugins/plugin-platform'
import type { InstalledPluginSummary, ListInstalledPluginsResult } from '@/lib/platform/invoke/plugin-list-installed-handler'
import type {
  InstalledPlugin,
  PluginMarketCatalog,
  PluginMarketStatistics,
  PluginSource,
} from '@/lib/plugins/internal-types'
import type { PluginManifestV1 } from '@notegen/plugin-api'

export interface PluginInstallResult {
  plugin: InstalledPlugin
  replacedVersion?: string
  permissionsChanged: boolean
}

export interface PluginUninstallResult {
  pluginId: string
  removedVersions: string[]
  cleanupWarning?: {
    code: string
    message: string
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

// Host-state commands, exempt from the G3 kill-switch rejection
// in invokePluginBackend (see there). No other command is exempt.
const PLUGIN_HOST_STATE_COMMANDS = new Set([
  'plugin_read_host_state',
  'plugin_commit_host_state',
])

function mapNativeErrorCode(code: string): PluginErrorCode {
  if ((PLUGIN_ERROR_CODES as readonly string[]).includes(code)) return code as PluginErrorCode
  if (code === 'DeveloperModeRequired') return 'PermissionDenied'
  if (code === 'PackageTooLarge') return 'QuotaExceeded'
  if (code === 'UnsafePath') return 'InvalidPath'
  if (code === 'MarketTrustUnavailable') return 'SignatureInvalid'
  if (['InvalidJson', 'InvalidMarket', 'InvalidPackage', 'InvalidState', 'InvalidDigest', 'UnsafeArchive'].includes(code)) {
    return 'InvalidManifest'
  }
  return 'RuntimeFailure'
}

export async function invokePluginBackend<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  // G3 (W4-SEC): this function is the single seam for every plugin
  // backend operation (host state, packages, install, import, reads,
  // broker storage and notes). While the kill switch is active it
  // rejects before any invoke, so no plugin command can reach the
  // invoke router, a handler, or HTTP. The check sits outside the
  // try below so the kill-switch error propagates unchanged.
  //
  // Seam exception (AD-1207, desain E1 seksi 2.6 butir iv, langkah
  // (g)): the two host-state commands are exempt from this
  // rejection. Observation and the disable path must keep flowing
  // while the switch is active, or the runtime override in
  // plugin-kill-switch.ts could never be cleared after the switch
  // is turned off again. The exemption is narrow: only these two
  // commands; every other plugin command is still rejected while
  // the switch is active. The server still enforces its own 503
  // and disable-only rules on the far side of the seam.
  if (!PLUGIN_HOST_STATE_COMMANDS.has(command)) {
    assertPluginsEnabled()
  }
  try {
    return await platform.invoke.invoke<T>(command, args)
  } catch (error) {
    if (isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string') {
      throw new PluginError(mapNativeErrorCode(error.code), error.message, { nativeCode: error.code })
    }
    throw error
  }
}

export async function getPluginPlatform(): Promise<ForkPluginPlatform> {
  // DA14-N05: the web build is a platform of its own. The old code
  // answered 'desktop' here because the SDK type (PluginPlatform)
  // cannot spell 'web'; the fork type ForkPluginPlatform can, so
  // the web branch returns 'web' honestly instead of casting.
  if (!checkIsTauri()) return 'web'
  const current = platform.os.platform()
  if (current === 'ios') return 'ios'
  if (current === 'android') return 'android'
  return 'desktop'
}

export async function getAppVersion(): Promise<string> {
  // DA14-N06: the web build reports the fork version from the OS
  // adapter (FORK_APP_VERSION, "0.39.2"), not the '0.0.0'
  // placeholder the old web branch returned. The adapter is the
  // single seam for the version in both builds. There is still no
  // fork version of its own (AD-03 not landed), so the upstream base
  // version is what compatibility checks compare against.
  return platform.os.getAppVersion()
}

export async function listInstalledPluginPackages(): Promise<InstalledPlugin[]> {
  if (checkIsTauri()) {
    const current = platform.os.platform()
    if (current === 'ios' || current === 'android') return []
    // Desktop (Tauri): the Rust command returns InstalledPlugin[]
    // directly, unchanged by E3.
    return invokePluginBackend<InstalledPlugin[]>('plugin_list_installed')
  }
  // Web (perbaikan T1, desain E3 seksi 5.1 butir b): the old guard
  // returned [] here before the router was ever reached, so the
  // installed tab was always empty on web. The web handler returns
  // the wire shape { plugins: [...] }, which must be parsed into
  // InstalledPlugin[] before mergeInstalled sees it.
  const result = await invokePluginBackend<ListInstalledPluginsResult>('plugin_list_installed')
  return result.plugins.map(mapInstalledPluginSummary)
}

/**
 * Map one wire summary to InstalledPlugin (N5, desain E3 seksi
 * 5.1 butir b iii). Field-by-field against internal-types.ts:
 * activeVersion comes from `version`; previousVersion null
 * becomes undefined (the field is optional there); a non-null
 * pendingActivation becomes true and null becomes false;
 * installedAt epoch milliseconds become an ISO string; manifest,
 * source, and contentHash pass through unchanged.
 *
 * Documented defaults for fields the wire does not carry (U2):
 * - verified: false. The wire carries no trust signal, so no
 *   plugin is treated as verified from this list; the verified
 *   badge only lights up from a source that actually attests it.
 * - source 'local' (what the server stores for a locally
 *   imported package) maps to 'development': InstalledPlugin
 *   only spells 'marketplace' | 'development', and a local
 *   import is a development package.
 * - publisherKeyId, packagePath, developmentPath: left
 *   undefined (all three are optional on InstalledPlugin and
 *   the wire never sends them).
 */
export function mapInstalledPluginSummary(summary: InstalledPluginSummary): InstalledPlugin {
  return {
    manifest: summary.manifest as unknown as PluginManifestV1,
    source: (summary.source === 'marketplace' ? 'marketplace' : 'development') as PluginSource,
    activeVersion: summary.version,
    ...(summary.previousVersion === null ? {} : { previousVersion: summary.previousVersion }),
    pendingActivation: summary.pendingActivation !== null,
    installedAt: new Date(summary.installedAt).toISOString(),
    contentHash: summary.contentHash,
    verified: false,
  }
}

export async function readPluginHostState(workspaceId: string | null): Promise<unknown> {
  // Desain E1 seksi 2.6 butir i and iv: the workspace selector
  // travels as the workspaceId query (the web adapter turns a GET
  // argument into the query string). A null selector sends no
  // argument; the server then answers 400, and the Tauri command
  // ignores the absent argument and returns the local document.
  return invokePluginBackend<unknown>(
    'plugin_read_host_state',
    workspaceId === null ? undefined : { workspaceId },
  )
}

export async function commitPluginHostState(
  expectedRevision: number,
  nextState: unknown,
  workspaceId: string | null,
): Promise<void> {
  // Desain E1 seksi 2.6 butir i and iv: the body stays exactly
  // { expectedRevision, nextState }; the workspaceId travels as
  // an argument the commit handler relocates to the query string.
  // A null selector sends no workspaceId and the server answers
  // 400; the Tauri command ignores the absent argument.
  return invokePluginBackend<void>('plugin_commit_host_state', {
    expectedRevision,
    nextState,
    ...(workspaceId === null ? {} : { workspaceId }),
  })
}

export async function fetchPluginMarketCatalog(options?: {
  force?: boolean
}): Promise<PluginMarketCatalog> {
  if (!checkIsTauri()) {
    throw new PluginError('UnavailableOnPlatform', 'The plugin marketplace is available in the desktop app')
  }
  return invokePluginBackend<PluginMarketCatalog>('plugin_fetch_market', {
    force: options?.force ?? false,
  })
}

export async function fetchPluginMarketStatistics(force = false): Promise<PluginMarketStatistics> {
  if (!checkIsTauri()) {
    throw new PluginError('UnavailableOnPlatform', 'Plugin statistics are available in the desktop app')
  }
  return invokePluginBackend<PluginMarketStatistics>('plugin_fetch_market_statistics', { force })
}

export async function installPluginFromMarket(
  pluginId: string,
  version?: string,
): Promise<PluginInstallResult> {
  return invokePluginBackend<PluginInstallResult>('plugin_install_market', { pluginId, version })
}

export async function importDevelopmentPlugin(
  path: string,
  developerMode: boolean,
  expectedPluginId?: string,
): Promise<PluginInstallResult> {
  return invokePluginBackend<PluginInstallResult>('plugin_import_local', { path, developerMode, expectedPluginId })
}

export async function uninstallPluginPackage(
  pluginId: string,
  options: { removeData?: boolean } = {},
): Promise<PluginUninstallResult> {
  return invokePluginBackend<PluginUninstallResult>('plugin_uninstall', {
    pluginId,
    removeData: options.removeData ?? false,
  })
}

export async function rollbackPluginPackage(pluginId: string): Promise<InstalledPlugin> {
  return invokePluginBackend<InstalledPlugin>('plugin_rollback', { pluginId })
}

export async function confirmPluginPackageActivation(
  pluginId: string,
  version: string,
  expectedContentHash: string,
): Promise<InstalledPlugin> {
  return invokePluginBackend<InstalledPlugin>('plugin_confirm_activation', { pluginId, version, expectedContentHash })
}

export interface PluginReadIdentity {
  version: string
  contentHash: string
}

export async function readPluginEntry(pluginId: string, identity: PluginReadIdentity): Promise<string> {
  return invokePluginBackend<string>('plugin_read_entry', {
    pluginId,
    expectedVersion: identity.version,
    expectedContentHash: identity.contentHash,
  })
}

export async function readPluginLocale(
  pluginId: string,
  locale: string,
  identity: PluginReadIdentity,
): Promise<Record<string, string> | null> {
  return invokePluginBackend<Record<string, string> | null>('plugin_read_locale', {
    pluginId,
    locale,
    expectedVersion: identity.version,
    expectedContentHash: identity.contentHash,
  })
}

export async function readPluginUsage(pluginId: string, locale: string, identity: PluginReadIdentity): Promise<string | null> {
  return invokePluginBackend<string | null>('plugin_read_usage', {
    pluginId, locale, expectedVersion: identity.version, expectedContentHash: identity.contentHash,
  })
}

export async function readPluginResource(plugin: InstalledPlugin, path: string): Promise<Uint8Array> {
  const base64 = await invokePluginBackend<string>('plugin_read_resource', {
    pluginId: plugin.manifest.id, path,
    expectedVersion: plugin.activeVersion, expectedContentHash: plugin.contentHash,
  })
  return Uint8Array.from(atob(base64), c => c.charCodeAt(0))
}
