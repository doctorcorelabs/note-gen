'use client'

import { useEffect, useRef } from 'react'
import { pluginHost } from '@/lib/plugins/host'
import type { PluginHostSurface } from '@/lib/plugins/host'
import { isPluginKillSwitchActive } from '@/lib/plugins/plugin-kill-switch'
import { primePluginKillSwitch, usePluginStore } from '@/stores/plugins'

export function PluginHostBridge({
  ready,
  locale,
  surface = 'main',
}: {
  ready: boolean
  locale: string
  surface?: PluginHostSurface
}) {
  const localeRef = useRef(locale)
  localeRef.current = locale
  useEffect(() => { if (ready) pluginHost.setLocale(locale) }, [locale, ready])
  useEffect(() => {
    // G0 (W4-SEC): the kill switch gates the host start itself. While it
    // is active the host is never initialized at any mount site, so no
    // market refresh, no development auto-reload, and no plugin runtime
    // can start. The mount lines stay untouched (R7-5); the gate lives
    // here, inside the single shared bridge.
    //
    // T-C3 prime (desain E3 seksi 4.9.3 K-C3-1): on web the override
    // starts null and G0 reads it before any host start, so the GET
    // that would clear it can never happen without this prime read
    // first. The prime is awaited BEFORE the G0 check below; a
    // failed prime leaves the override null, so the gate below
    // still returns (fail closed) and the next mount retries.
    let disposed = false
    let failed = false
    let unsubscribe: (() => void) | null = null
    const start = () => {
      failed = false
      void pluginHost.initialize(localeRef.current, surface).catch((error) => {
        if (disposed) return
        failed = true
        usePluginStore.getState().addLog({
          pluginId: 'app.notegen.plugin-host',
          level: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
      })
    }
    const startAfterPrime = () => {
      if (disposed) return
      // G0, checked only after the prime: while the switch is active
      // the host is never initialized at any mount site.
      if (isPluginKillSwitchActive()) return
      if (!ready) return
      unsubscribe = usePluginStore.subscribe((state, previous) => {
        if (!disposed && failed && state.initialized && !previous.initialized) start()
      })
      start()
    }
    void primePluginKillSwitch().then(() => {
      if (!disposed) startAfterPrime()
    })
    return () => {
      disposed = true
      unsubscribe?.()
      pluginHost.stop()
    }
  }, [ready, surface])

  return null
}
