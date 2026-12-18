'use client'

import { useEffect, useState } from 'react'
import { KeyRound, Loader2, PlugZap, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
import { Separator } from '@/components/ui/separator'
import { Textarea } from '@/components/ui/textarea'
import {
  buildKeyRefForAccount,
  slugifyAccountId,
  validateAccountSlug,
  validateEndpointInputs,
  type MuseAccount,
  type MuseEndpointTestResponse,
} from '@/lib/muse-continuity'
import type { SaveMuseAccountInput } from '@/stores/muse'

interface MuseAccountDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  editingAccount: MuseAccount | null
  hasStoredKey: boolean
  onSave: (input: SaveMuseAccountInput) => Promise<void>
  onTestEndpoint: (baseUrl: string, keyRef?: string) => Promise<MuseEndpointTestResponse>
}

export function MuseAccountDialog({
  open,
  onOpenChange,
  editingAccount,
  hasStoredKey,
  onSave,
  onTestEndpoint,
}: MuseAccountDialogProps) {
  const [id, setId] = useState('')
  const [idTouched, setIdTouched] = useState(false)
  const [label, setLabel] = useState('')
  const [accessNote, setAccessNote] = useState('')
  const [localMcpLabel, setLocalMcpLabel] = useState('')
  const [sshAccess, setSshAccess] = useState(false)
  const [sharedFolderAccess, setSharedFolderAccess] = useState(false)
  const [localMcpReady, setLocalMcpReady] = useState(false)
  const [ready, setReady] = useState(false)

  const [endpointBaseUrl, setEndpointBaseUrl] = useState('')
  const [endpointModel, setEndpointModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [deleteApiKey, setDeleteApiKey] = useState(false)

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<MuseEndpointTestResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    if (editingAccount) {
      setId(editingAccount.id)
      setIdTouched(true)
      setLabel(editingAccount.label)
      setAccessNote(editingAccount.accessNote)
      setLocalMcpLabel(editingAccount.localMcpLabel || '')
      setSshAccess(editingAccount.readinessChecks.sshAccess)
      setSharedFolderAccess(editingAccount.readinessChecks.sharedFolderAccess)
      setLocalMcpReady(editingAccount.readinessChecks.localMcpReady)
      setReady(editingAccount.ready)
      setEndpointBaseUrl(editingAccount.endpoint?.baseUrl || '')
      setEndpointModel(editingAccount.endpoint?.model || '')
    } else {
      setId('')
      setIdTouched(false)
      setLabel('')
      setAccessNote('')
      setLocalMcpLabel('')
      setSshAccess(false)
      setSharedFolderAccess(false)
      setLocalMcpReady(false)
      setReady(false)
      setEndpointBaseUrl('')
      setEndpointModel('')
    }
    setApiKey('')
    setDeleteApiKey(false)
    setTestResult(null)
    setError(null)
  }, [open, editingAccount])

  const handleLabelChange = (value: string) => {
    setLabel(value)
    if (!editingAccount && !idTouched) {
      setId(slugifyAccountId(value))
    }
  }

  const updateChecklist = (next: {
    sshAccess?: boolean
    sharedFolderAccess?: boolean
    localMcpReady?: boolean
  }) => {
    const nextSsh = next.sshAccess ?? sshAccess
    const nextShared = next.sharedFolderAccess ?? sharedFolderAccess
    const nextMcp = next.localMcpReady ?? localMcpReady
    setSshAccess(nextSsh)
    setSharedFolderAccess(nextShared)
    setLocalMcpReady(nextMcp)
    setReady(nextSsh && nextShared)
  }

  const handleTest = async () => {
    const cleanUrl = endpointBaseUrl.trim()
    if (!cleanUrl) {
      setError('Isi Base URL endpoint terlebih dahulu untuk uji koneksi')
      return
    }
    setError(null)
    setTesting(true)
    setTestResult(null)
    try {
      const keyRef = editingAccount?.endpoint?.keyRef || (id.trim() ? buildKeyRefForAccount(id) : undefined)
      const result = await onTestEndpoint(cleanUrl, hasStoredKey && !deleteApiKey ? keyRef : undefined)
      setTestResult(result)
    } catch (err) {
      setTestResult({
        ok: false,
        status: 0,
        message: String(err),
        modelCount: null,
      })
    } finally {
      setTesting(false)
    }
  }

  const handleSubmit = async () => {
    const cleanId = id.trim().toLowerCase()
    const slugErr = validateAccountSlug(cleanId)
    if (slugErr) {
      setError(slugErr)
      return
    }
    if (!label.trim()) {
      setError('Label akun wajib diisi')
      return
    }
    const endpointErr = validateEndpointInputs(endpointBaseUrl, endpointModel)
    if (endpointErr) {
      setError(endpointErr)
      return
    }

    setError(null)
    setSaving(true)
    try {
      await onSave({
        id: cleanId,
        label: label.trim(),
        accessNote: accessNote.trim(),
        localMcpLabel: localMcpLabel.trim() || undefined,
        ready,
        readinessChecks: {
          sshAccess,
          sharedFolderAccess,
          localMcpReady,
        },
        endpointBaseUrl: endpointBaseUrl.trim() || undefined,
        endpointModel: endpointModel.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        deleteApiKey,
        isEditing: Boolean(editingAccount),
      })
      onOpenChange(false)
    } catch (err) {
      setError(String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{editingAccount ? 'Edit Akun Muse' : 'Tambah Akun Muse'}</DialogTitle>
          <DialogDescription>
            Registry akun menyimpan identitas dan kesiapan untuk handoff bergantian (tanpa routing paralel). Jangan tulis password atau token di catatan.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-1 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor="muse-account-label">Label Akun</Label>
              <Input
                id="muse-account-label"
                placeholder="mis. Muse cadangan"
                value={label}
                onChange={(event) => handleLabelChange(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="muse-account-id">ID Slug Unik</Label>
              <Input
                id="muse-account-id"
                placeholder="mis. muse-cadangan"
                value={id}
                disabled={Boolean(editingAccount)}
                onChange={(event) => {
                  setIdTouched(true)
                  setId(event.target.value)
                }}
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="muse-account-access">Catatan Akses Windows (tanpa secret)</Label>
            <Textarea
              id="muse-account-access"
              rows={2}
              placeholder="mis. Akses lewat SSH windows-a, bisa baca D:\NoteGenJobs\shared"
              value={accessNote}
              onChange={(event) => setAccessNote(event.target.value)}
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="muse-account-mcp">Label Koneksi Local MCP (opsional, tanpa token)</Label>
            <Input
              id="muse-account-mcp"
              placeholder="mis. local-mcp-muse-2"
              value={localMcpLabel}
              onChange={(event) => setLocalMcpLabel(event.target.value)}
            />
          </div>

          <div className="space-y-2 rounded-md border bg-muted/20 p-2.5">
            <div className="flex items-center justify-between">
              <span className="font-medium">Checklist Kesiapan Akun</span>
              <Badge variant={ready ? 'default' : 'outline'}>
                {ready ? 'Siap dipakai' : 'Belum siap'}
              </Badge>
            </div>
            <label className="flex cursor-pointer items-center gap-2">
              <Checkbox
                checked={sshAccess}
                onCheckedChange={(checked) => updateChecklist({ sshAccess: checked === true })}
              />
              <span>Memiliki akses SSH ke Windows ini</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <Checkbox
                checked={sharedFolderAccess}
                onCheckedChange={(checked) =>
                  updateChecklist({ sharedFolderAccess: checked === true })
                }
              />
              <span>Dapat membaca dan menulis folder ruang bersama (shared)</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <Checkbox
                checked={localMcpReady}
                onCheckedChange={(checked) => updateChecklist({ localMcpReady: checked === true })}
              />
              <span>Memiliki token Local MCP sendiri di Settings &gt; MCP (opsional)</span>
            </label>
          </div>

          <Separator />

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-medium">Endpoint Generate Cepat (opsional, OpenAI-compatible)</span>
              {hasStoredKey && !deleteApiKey ? (
                <Badge variant="secondary" className="gap-1">
                  <KeyRound className="size-3" />
                  Key tersimpan
                </Badge>
              ) : null}
            </div>
            <p className="text-[11px] text-muted-foreground">
              Jika diisi, akun ini dapat menjalankan generate cepat (non-gambar) dan tetap mencatat hasil ke job bersama. API key disimpan di Windows Credential Manager.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="muse-endpoint-url">Base URL</Label>
                <Input
                  id="muse-endpoint-url"
                  placeholder="http://127.0.0.1:20128/v1"
                  value={endpointBaseUrl}
                  onChange={(event) => setEndpointBaseUrl(event.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="muse-endpoint-model">Model</Label>
                <Input
                  id="muse-endpoint-model"
                  placeholder="museai/muse-chat"
                  value={endpointModel}
                  onChange={(event) => setEndpointModel(event.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="muse-endpoint-key">
                API Key (disimpan di Credential Manager, tidak masuk JSON)
              </Label>
              <div className="flex gap-1.5">
                <Input
                  id="muse-endpoint-key"
                  type="password"
                  autoComplete="off"
                  placeholder={
                    hasStoredKey && !deleteApiKey
                      ? 'Biarkan kosong untuk mempertahankan key tersimpan'
                      : 'Opsional - isi jika endpoint memerlukan Bearer key'
                  }
                  value={apiKey}
                  onChange={(event) => {
                    setApiKey(event.target.value)
                    if (event.target.value) setDeleteApiKey(false)
                  }}
                />
                {hasStoredKey && !deleteApiKey ? (
                  <Button
                    type="button"
                    size="icon"
                    variant="outline"
                    title="Hapus API key tersimpan saat menyimpan"
                    onClick={() => {
                      setApiKey('')
                      setDeleteApiKey(true)
                    }}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </Button>
                ) : null}
              </div>
              {deleteApiKey ? (
                <p className="text-[11px] text-amber-600">
                  API key di Credential Manager akan dihapus saat Anda menekan Simpan.
                </p>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={testing || !endpointBaseUrl.trim()}
                onClick={() => void handleTest()}
              >
                {testing ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <PlugZap className="mr-1.5 size-3.5" />
                )}
                Test connection
              </Button>
              {apiKey.trim() ? (
                <span className="text-[11px] text-muted-foreground">
                  Simpan akun dulu jika ingin menguji memakai API key baru.
                </span>
              ) : null}
            </div>

            {testResult ? (
              <div
                className={`rounded border px-2.5 py-1.5 text-[11px] ${
                  testResult.ok
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-destructive/40 bg-destructive/10 text-destructive'
                }`}
              >
                {testResult.message}
              </div>
            ) : null}
          </div>

          {error ? (
            <div className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Batal
          </Button>
          <Button disabled={saving} onClick={() => void handleSubmit()}>
            {saving ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : null}
            Simpan Akun
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
