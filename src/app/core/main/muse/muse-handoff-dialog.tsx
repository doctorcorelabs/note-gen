'use client'

import { useEffect, useState } from 'react'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { ArrowRightLeft, Check, Copy, Loader2, Plus } from 'lucide-react'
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
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { MuseAccount, MuseHandoffResponse } from '@/lib/muse-continuity'

interface MuseHandoffDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  activeAccount: MuseAccount | undefined
  accounts: MuseAccount[]
  initialTargetAccountId?: string | null
  onSwitchAccount: (targetAccountId: string, note?: string) => Promise<MuseHandoffResponse>
  onRequestAddAccount: () => void
}

export function MuseHandoffDialog({
  open,
  onOpenChange,
  activeAccount,
  accounts,
  initialTargetAccountId,
  onSwitchAccount,
  onRequestAddAccount,
}: MuseHandoffDialogProps) {
  const otherAccounts = accounts.filter((acc) => acc.id !== activeAccount?.id)
  const [targetId, setTargetId] = useState('')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<MuseHandoffResponse | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!open) return
    setResult(null)
    setError(null)
    setNote('')
    setCopied(false)
    if (
      initialTargetAccountId &&
      otherAccounts.some((acc) => acc.id === initialTargetAccountId)
    ) {
      setTargetId(initialTargetAccountId)
    } else {
      setTargetId(otherAccounts[0]?.id || '')
    }
  }, [open, initialTargetAccountId, activeAccount?.id, accounts.length])

  const handleConfirm = async () => {
    if (!targetId) {
      setError('Pilih akun Muse pengganti terlebih dahulu')
      return
    }
    setError(null)
    setSubmitting(true)
    try {
      const response = await onSwitchAccount(targetId, note)
      setResult(response)
    } catch (err) {
      setError(String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleCopy = async () => {
    if (!result) return
    try {
      await writeText(result.resumeInstructions)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setError('Gagal menyalin ke clipboard; salin manual dari kotak teks di bawah.')
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ArrowRightLeft className="size-4" />
            Ganti Akun Aktif (Handoff)
          </DialogTitle>
          <DialogDescription>
            Satu akun aktif pada satu waktu. Panel akan menulis berkas handoff, memperbarui STATE.md, dan melepas klaim job aktif menjadi ready-to-resume agar akun pengganti dapat melanjutkan pekerjaan yang sama.
          </DialogDescription>
        </DialogHeader>

        {result ? (
          <div className="space-y-3 py-1 text-xs">
            <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-emerald-700 dark:text-emerald-300">
              Pengalihan selesai. Job dilepas klaimnya: {result.releasedJobIds.length}. Total job terbuka: {result.openJobIds.length}.
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <Label>Instruksi Lanjut untuk Akun Muse Pengganti</Label>
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void handleCopy()}>
                  {copied ? <Check className="mr-1 size-3.5" /> : <Copy className="mr-1 size-3.5" />}
                  {copied ? 'Tersalin' : 'Salin Instruksi'}
                </Button>
              </div>
              <Textarea
                readOnly
                rows={8}
                className="font-mono text-[11px]"
                value={result.resumeInstructions}
              />
            </div>

            <div className="space-y-0.5 text-[11px] text-muted-foreground">
              <div className="truncate">Handoff: {result.handoffPath}</div>
              <div className="truncate">Protocol: {result.protocolPath}</div>
              <div className="truncate">State: {result.statePath}</div>
            </div>

            <DialogFooter>
              <Button onClick={() => onOpenChange(false)}>Selesai</Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-3 py-1 text-xs">
            <div className="flex items-center justify-between rounded-md border bg-muted/20 px-2.5 py-2">
              <span className="text-muted-foreground">Akun aktif saat ini:</span>
              <Badge variant="default">
                {activeAccount ? `${activeAccount.label} (${activeAccount.id})` : '-'}
              </Badge>
            </div>

            {otherAccounts.length === 0 ? (
              <div className="rounded-md border border-dashed p-3 text-center text-muted-foreground">
                <p>Belum ada akun Muse lain di registry.</p>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="mt-2"
                  onClick={() => {
                    onOpenChange(false)
                    onRequestAddAccount()
                  }}
                >
                  <Plus className="mr-1 size-3.5" />
                  Tambah Akun Pengganti
                </Button>
              </div>
            ) : (
              <>
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <Label>Pilih Akun Pengganti</Label>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => {
                        onOpenChange(false)
                        onRequestAddAccount()
                      }}
                    >
                      <Plus className="mr-1 size-3" />
                      Tambah akun baru
                    </Button>
                  </div>
                  <Select value={targetId} onValueChange={setTargetId}>
                    <SelectTrigger className="w-full text-xs">
                      <SelectValue placeholder="Pilih akun tujuan..." />
                    </SelectTrigger>
                    <SelectContent>
                      {otherAccounts.map((acc) => (
                        <SelectItem key={acc.id} value={acc.id}>
                          {acc.label} ({acc.id}) - {acc.ready ? 'Siap' : 'Perlu persiapan'}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="muse-handoff-note">Catatan Pengalihan (opsional)</Label>
                  <Textarea
                    id="muse-handoff-note"
                    rows={3}
                    placeholder="mis. Batas kuota akun lama tercapai, lanjutkan penyusunan diagram dan revisi bab 2."
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                  />
                </div>
              </>
            )}

            {error ? (
              <div className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                {error}
              </div>
            ) : null}

            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Batal
              </Button>
              <Button
                disabled={submitting || otherAccounts.length === 0 || !targetId}
                onClick={() => void handleConfirm()}
              >
                {submitting ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : null}
                Alihkan &amp; Tulis Handoff
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
