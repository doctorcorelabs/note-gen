'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import {
  Eraser,
  FolderOpen,
  KeyRound,
  Pencil,
  Plug,
  PlugZap,
  Plus,
  Route,
  Terminal as TerminalIcon,
  Trash2,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/hooks/use-toast'
import { validateSshHostInput, type SshHostProfile } from '@/lib/ssh-validation'
import { useSshHostsStore } from '@/stores/ssh-hosts'
import { SshTerminalView } from './ssh-terminal-view'

type SshConnectionStatus = 'idle' | 'connecting' | 'connected' | 'closed' | 'error'

interface HostFormState {
  name: string
  host: string
  port: string
  user: string
  identityFile: string
  jumpHost: string
}

const EMPTY_FORM: HostFormState = {
  name: '',
  host: '',
  port: '22',
  user: '',
  identityFile: '',
  jumpHost: '',
}

export function SshPanel({ isActive }: { isActive: boolean }) {
  const { toast } = useToast()
  const hosts = useSshHostsStore((state) => state.hosts)
  const loaded = useSshHostsStore((state) => state.loaded)
  const loadHosts = useSshHostsStore((state) => state.loadHosts)
  const addHost = useSshHostsStore((state) => state.addHost)
  const updateHost = useSshHostsStore((state) => state.updateHost)
  const removeHost = useSshHostsStore((state) => state.removeHost)

  const [sessionId, setSessionId] = useState<string | null>(null)
  const [connectedHostId, setConnectedHostId] = useState<string | null>(null)
  const [status, setStatus] = useState<SshConnectionStatus>('idle')
  const [statusError, setStatusError] = useState<string | null>(null)
  const [clearSignal, setClearSignal] = useState(0)

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingHostId, setEditingHostId] = useState<string | null>(null)
  const [form, setForm] = useState<HostFormState>(EMPTY_FORM)
  const [formError, setFormError] = useState<string | null>(null)

  const dimensionsRef = useRef<{ cols: number; rows: number }>({ cols: 80, rows: 24 })
  const sessionIdRef = useRef<string | null>(null)
  sessionIdRef.current = sessionId

  useEffect(() => {
    if (!loaded) {
      void loadHosts()
    }
  }, [loaded, loadHosts])

  useEffect(() => {
    return () => {
      if (sessionIdRef.current) {
        void invoke('ssh_terminal_close', { sessionId: sessionIdRef.current }).catch(() => {})
      }
    }
  }, [])

  const connectedHost = hosts.find((item) => item.id === connectedHostId) ?? null

  const handleDisconnect = useCallback(async () => {
    const currentId = sessionIdRef.current
    setSessionId(null)
    setConnectedHostId(null)
    setStatus('closed')
    setStatusError(null)
    if (currentId) {
      try {
        await invoke('ssh_terminal_close', { sessionId: currentId })
      } catch {
        // Ignore if session already ended.
      }
    }
  }, [])

  const handleConnect = useCallback(
    async (profile: SshHostProfile) => {
      if (sessionIdRef.current) {
        try {
          await invoke('ssh_terminal_close', { sessionId: sessionIdRef.current })
        } catch {
          // Ignore close error before opening new session.
        }
        setSessionId(null)
      }

      setStatus('connecting')
      setStatusError(null)
      setConnectedHostId(profile.id)

      try {
        const newSessionId = await invoke<string>('ssh_terminal_open', {
          request: {
            host: profile.host,
            port: profile.port,
            user: profile.user,
            identityFile: profile.identityFile || null,
            jumpHost: profile.jumpHost || null,
            cols: dimensionsRef.current.cols,
            rows: dimensionsRef.current.rows,
          },
        })
        setSessionId(newSessionId)
        setStatus('connected')
      } catch (error) {
        const message = String(error)
        setSessionId(null)
        setConnectedHostId(null)
        setStatus('error')
        setStatusError(message)
        toast({
          title: 'Gagal membuka koneksi SSH',
          description: message,
          variant: 'destructive',
        })
      }
    },
    [toast]
  )

  const handleSessionClosed = useCallback((closedId: string) => {
    if (sessionIdRef.current === closedId) {
      setSessionId(null)
      setConnectedHostId(null)
      setStatus('closed')
    }
  }, [])

  const openCreateDialog = () => {
    setEditingHostId(null)
    setForm(EMPTY_FORM)
    setFormError(null)
    setDialogOpen(true)
  }

  const openEditDialog = (profile: SshHostProfile) => {
    setEditingHostId(profile.id)
    setForm({
      name: profile.name,
      host: profile.host,
      port: String(profile.port),
      user: profile.user,
      identityFile: profile.identityFile || '',
      jumpHost: profile.jumpHost || '',
    })
    setFormError(null)
    setDialogOpen(true)
  }

  const handlePickIdentityFile = async () => {
    try {
      const selected = await openDialog({
        multiple: false,
        directory: false,
        title: 'Pilih berkas private key SSH',
      })
      if (typeof selected === 'string' && selected.trim()) {
        setForm((prev) => ({ ...prev, identityFile: selected }))
      }
    } catch (error) {
      toast({
        title: 'Gagal memilih berkas kunci',
        description: String(error),
        variant: 'destructive',
      })
    }
  }

  const handleSaveHost = async () => {
    const check = validateSshHostInput(form)
    if (!check.valid) {
      setFormError(check.error || 'Konfigurasi host tidak valid')
      return
    }
    try {
      if (editingHostId) {
        await updateHost(editingHostId, form)
        toast({ title: 'Host SSH diperbarui' })
      } else {
        await addHost(form)
        toast({ title: 'Host SSH disimpan' })
      }
      setDialogOpen(false)
      setFormError(null)
    } catch (error) {
      setFormError(String(error))
    }
  }

  const handleDeleteHost = async (profile: SshHostProfile) => {
    if (connectedHostId === profile.id) {
      await handleDisconnect()
    }
    await removeHost(profile.id)
    toast({ title: `Host "${profile.name}" dihapus` })
  }

  const statusBadge = () => {
    switch (status) {
      case 'connected':
        return <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">Terhubung</Badge>
      case 'connecting':
        return <Badge variant="secondary">Menghubungkan...</Badge>
      case 'error':
        return <Badge variant="destructive">Gagal</Badge>
      case 'closed':
        return <Badge variant="outline">Terputus</Badge>
      default:
        return <Badge variant="outline">Siaga</Badge>
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden p-2 text-xs">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <TerminalIcon className="size-4 shrink-0 text-primary" />
          <span className="truncate font-semibold">SSH Panel</span>
          {statusBadge()}
        </div>
        <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={openCreateDialog}>
          <Plus className="mr-1 size-3.5" />
          Tambah Host
        </Button>
      </div>

      <div className="shrink-0 space-y-1.5 rounded-md border bg-muted/20 p-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium text-muted-foreground">
            Host Tersimpan ({hosts.length})
          </span>
          <span className="text-[10px] text-muted-foreground">ssh.exe native (tanpa simpan password)</span>
        </div>

        {hosts.length === 0 ? (
          <div className="rounded border border-dashed p-3 text-center text-[11px] text-muted-foreground">
            <p>Belum ada host SSH tersimpan.</p>
            <p className="mt-1">Tambahkan host untuk membuka sesi ssh.exe langsung dari NoteGen.</p>
            <Button size="sm" variant="secondary" className="mt-2 h-7 text-xs" onClick={openCreateDialog}>
              <Plus className="mr-1 size-3.5" />
              Tambah Host Pertama
            </Button>
          </div>
        ) : (
          <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
            {hosts.map((profile) => {
              const isCurrent = connectedHostId === profile.id && Boolean(sessionId)
              return (
                <div
                  key={profile.id}
                  className="flex items-center justify-between gap-1.5 rounded border bg-background px-2 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium">{profile.name}</span>
                      {profile.identityFile ? (
                        <KeyRound className="size-3 shrink-0 text-muted-foreground" aria-label="Memakai identity file" />
                      ) : null}
                      {profile.jumpHost ? (
                        <Route className="size-3 shrink-0 text-muted-foreground" aria-label="Memakai jump host" />
                      ) : null}
                    </div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {profile.user}@{profile.host}:{profile.port}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {isCurrent ? (
                      <Button
                        size="sm"
                        variant="destructive"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => void handleDisconnect()}
                      >
                        <PlugZap className="mr-1 size-3" />
                        Disconnect
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="default"
                        className="h-6 px-2 text-[11px]"
                        disabled={status === 'connecting'}
                        onClick={() => void handleConnect(profile)}
                      >
                        <Plug className="mr-1 size-3" />
                        Connect
                      </Button>
                    )}
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-6"
                      title="Edit host"
                      onClick={() => openEditDialog(profile)}
                    >
                      <Pencil className="size-3" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-6 text-destructive hover:text-destructive"
                      title="Hapus host"
                      onClick={() => void handleDeleteHost(profile)}
                    >
                      <Trash2 className="size-3" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {statusError ? (
        <div className="shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive">
          {statusError}
        </div>
      ) : null}

      <div className="flex shrink-0 items-center justify-between gap-2 px-0.5">
        <span className="truncate text-[11px] text-muted-foreground">
          {connectedHost
            ? `Sesi aktif: ${connectedHost.user}@${connectedHost.host}:${connectedHost.port}`
            : 'Prompt host key koneksi pertama dijawab langsung di terminal.'}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {sessionId ? (
            <Button
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={() => void handleDisconnect()}
            >
              Disconnect
            </Button>
          ) : null}
          <Button
            size="icon"
            variant="ghost"
            className="size-6"
            title="Bersihkan layar terminal"
            onClick={() => setClearSignal((value) => value + 1)}
          >
            <Eraser className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="min-h-[220px] flex-1 overflow-hidden">
        <SshTerminalView
          sessionId={sessionId}
          visible={isActive}
          clearSignal={clearSignal}
          onDimensionsChange={(cols, rows) => {
            dimensionsRef.current = { cols, rows }
          }}
          onSessionClosed={handleSessionClosed}
        />
      </div>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editingHostId ? 'Edit Host SSH' : 'Tambah Host SSH'}</DialogTitle>
            <DialogDescription>
              Konfigurasi diteruskan ke ssh.exe secara terstruktur tanpa shell. Password tidak pernah disimpan.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-1">
            <div className="space-y-1">
              <Label htmlFor="ssh-host-name">Nama Profil</Label>
              <Input
                id="ssh-host-name"
                placeholder="mis. Server Windows A"
                value={form.name}
                onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
              />
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2 space-y-1">
                <Label htmlFor="ssh-host-addr">Host / IPv4</Label>
                <Input
                  id="ssh-host-addr"
                  placeholder="mis. 100.64.0.10 atau server.local"
                  value={form.host}
                  onChange={(event) => setForm((prev) => ({ ...prev, host: event.target.value }))}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="ssh-host-port">Port</Label>
                <Input
                  id="ssh-host-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={form.port}
                  onChange={(event) => setForm((prev) => ({ ...prev, port: event.target.value }))}
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="ssh-host-user">User</Label>
              <Input
                id="ssh-host-user"
                placeholder="mis. msi atau ubuntu"
                value={form.user}
                onChange={(event) => setForm((prev) => ({ ...prev, user: event.target.value }))}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="ssh-identity-file">Identity File (opsional)</Label>
              <div className="flex gap-1.5">
                <Input
                  id="ssh-identity-file"
                  placeholder="C:\Users\nama\.ssh\id_ed25519"
                  value={form.identityFile}
                  onChange={(event) => setForm((prev) => ({ ...prev, identityFile: event.target.value }))}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  title="Pilih berkas kunci"
                  onClick={() => void handlePickIdentityFile()}
                >
                  <FolderOpen className="size-4" />
                </Button>
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="ssh-jump-host">Jump Host (opsional)</Label>
              <Input
                id="ssh-jump-host"
                placeholder="mis. bastion.example.com atau user@bastion.local"
                value={form.jumpHost}
                onChange={(event) => setForm((prev) => ({ ...prev, jumpHost: event.target.value }))}
              />
            </div>

            {formError ? (
              <div className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                {formError}
              </div>
            ) : null}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              Batal
            </Button>
            <Button onClick={() => void handleSaveHost()}>Simpan</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
