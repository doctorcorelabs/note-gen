'use client'

import { useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

interface SshTerminalOutputPayload {
  sessionId: string
  data: string
}

interface SshTerminalClosedPayload {
  sessionId: string
}

export interface SshTerminalViewProps {
  sessionId: string | null
  visible: boolean
  clearSignal: number
  onDimensionsChange?: (cols: number, rows: number) => void
  onSessionClosed?: (sessionId: string) => void
}

function decodeBase64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

export function SshTerminalView({
  sessionId,
  visible,
  clearSignal,
  onDimensionsChange,
  onSessionClosed,
}: SshTerminalViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const sessionIdRef = useRef<string | null>(sessionId)
  const onDimensionsChangeRef = useRef(onDimensionsChange)
  const onSessionClosedRef = useRef(onSessionClosed)

  sessionIdRef.current = sessionId
  onDimensionsChangeRef.current = onDimensionsChange
  onSessionClosedRef.current = onSessionClosed

  const fitAndReport = () => {
    const terminal = terminalRef.current
    const fitAddon = fitAddonRef.current
    const container = containerRef.current
    if (!terminal || !fitAddon || !container) return
    if (container.clientWidth < 20 || container.clientHeight < 20) return
    try {
      fitAddon.fit()
      const cols = Math.max(2, Math.min(500, terminal.cols))
      const rows = Math.max(1, Math.min(200, terminal.rows))
      onDimensionsChangeRef.current?.(cols, rows)
      const activeSessionId = sessionIdRef.current
      if (activeSessionId) {
        void invoke('ssh_terminal_resize', {
          sessionId: activeSessionId,
          cols,
          rows,
        }).catch(() => {
          // Session may have already closed while resizing.
        })
      }
    } catch {
      // Ignore layout fit errors while container is hidden.
    }
  }

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const terminal = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: 'Consolas, "Cascadia Mono", "JetBrains Mono", monospace',
      scrollback: 3000,
      theme: {
        background: '#111318',
        foreground: '#e6edf3',
        cursor: '#e6edf3',
      },
    })
    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(container)
    terminal.writeln('Terminal SSH siap. Pilih host lalu tekan Connect.')

    terminalRef.current = terminal
    fitAddonRef.current = fitAddon

    const dataDisposable = terminal.onData((data) => {
      const activeSessionId = sessionIdRef.current
      if (!activeSessionId) return
      void invoke('ssh_terminal_write', {
        sessionId: activeSessionId,
        data,
      }).catch((error) => {
        terminal.writeln(`\r\n[Gagal mengirim input SSH: ${String(error)}]`)
      })
    })

    const resizeObserver = new ResizeObserver(() => {
      fitAndReport()
    })
    resizeObserver.observe(container)

    requestAnimationFrame(() => {
      fitAndReport()
    })

    return () => {
      resizeObserver.disconnect()
      dataDisposable.dispose()
      terminal.dispose()
      terminalRef.current = null
      fitAddonRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!visible) return
    const timer = window.setTimeout(() => {
      fitAndReport()
      if (sessionIdRef.current) {
        terminalRef.current?.focus()
      }
    }, 50)
    return () => window.clearTimeout(timer)
  }, [visible])

  useEffect(() => {
    if (clearSignal > 0) {
      terminalRef.current?.clear()
    }
  }, [clearSignal])

  useEffect(() => {
    let active = true
    const unlisteners: UnlistenFn[] = []

    const setupListeners = async () => {
      const unlistenOutput = await listen<SshTerminalOutputPayload>('ssh-terminal-output', (event) => {
        if (!active) return
        const currentSession = sessionIdRef.current
        if (!currentSession || event.payload.sessionId !== currentSession) return
        try {
          const bytes = decodeBase64ToBytes(event.payload.data)
          terminalRef.current?.write(bytes)
        } catch {
          // Ignore malformed output frame.
        }
      })

      const unlistenClosed = await listen<SshTerminalClosedPayload>('ssh-terminal-closed', (event) => {
        if (!active) return
        const currentSession = sessionIdRef.current
        if (!currentSession || event.payload.sessionId !== currentSession) return
        terminalRef.current?.writeln('\r\n[Sesi SSH ditutup]')
        onSessionClosedRef.current?.(event.payload.sessionId)
      })

      if (!active) {
        unlistenOutput()
        unlistenClosed()
        return
      }
      unlisteners.push(unlistenOutput, unlistenClosed)
    }

    void setupListeners()

    return () => {
      active = false
      for (const unlisten of unlisteners) {
        unlisten()
      }
    }
  }, [])

  useEffect(() => {
    if (sessionId) {
      terminalRef.current?.reset()
      fitAndReport()
      terminalRef.current?.focus()
    }
  }, [sessionId])

  return (
    <div
      ref={containerRef}
      className="h-full w-full overflow-hidden rounded-md border bg-[#111318] p-1"
    />
  )
}
