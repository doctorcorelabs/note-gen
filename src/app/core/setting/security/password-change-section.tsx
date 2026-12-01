// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { CheckCircle2, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SettingSection } from '../components/setting-base'
import {
  classifyPasswordChangeError,
  isNewPasswordShape,
  securityErrorMessageKey,
  type SecuritySettingsApi,
} from '@/lib/web/security-settings'

/**
 * Change-password section of the security settings page.
 *
 * Calls POST /api/auth/password/change with exactly
 * { currentPassword, newPassword } through the shared security
 * API client, which carries the session cookie and the CSRF
 * token and seeds the rotated token back from the response.
 * The current password IS the step-up for this action, so no
 * step-up dialog is involved. Success kills every other
 * session and mints a fresh session for this device, so the
 * user stays signed in here.
 *
 * Passwords live only in React state while the form is open.
 * They are cleared on success and never written to any
 * storage API, never put in a URL, and never logged.
 */
export function PasswordChangeSection({
  api,
}: {
  api: SecuritySettingsApi
}) {
  const t = useTranslations('settings.security.passwordChange')
  const errorT = useTranslations('settings.security.errors')

  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  const newShapeOk = isNewPasswordShape(newPassword)
  const confirmOk = confirmPassword.length > 0 && confirmPassword === newPassword
  const sameAsCurrent = newPassword.length > 0 && newPassword === currentPassword
  const canSubmit =
    !busy &&
    currentPassword.length > 0 &&
    newShapeOk &&
    confirmOk &&
    !sameAsCurrent

  function validateLocal(): string | null {
    if (currentPassword.length === 0) return null
    if (!newShapeOk) return t('tooShort')
    if (sameAsCurrent) return t('sameAsCurrent')
    if (!confirmOk) return t('mismatch')
    return null
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    const localError = validateLocal()
    if (localError !== null || !canSubmit) {
      setFormError(localError ?? t('tooShort'))
      setSuccess(false)
      return
    }
    setBusy(true)
    setFormError(null)
    setSuccess(false)
    try {
      await api.changePassword(currentPassword, newPassword)
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setSuccess(true)
      toast.success(t('success'))
    } catch (error) {
      const kind = classifyPasswordChangeError(error)
      setFormError(errorT(securityErrorMessageKey(kind)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingSection title={t('title')} desc={t('desc')}>
      <Card>
        <CardContent className="flex flex-col gap-4 pt-6">
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => void handleSubmit(event)}
          >
            <div className="flex flex-col gap-2">
              <Label htmlFor="security-current-password">
                {t('currentLabel')}
              </Label>
              <Input
                id="security-current-password"
                type="password"
                autoComplete="current-password"
                disabled={busy}
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="security-new-password">{t('newLabel')}</Label>
              <Input
                id="security-new-password"
                type="password"
                autoComplete="new-password"
                disabled={busy}
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
              />
              <p className="text-sm text-muted-foreground">{t('hint')}</p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="security-confirm-password">
                {t('confirmLabel')}
              </Label>
              <Input
                id="security-confirm-password"
                type="password"
                autoComplete="new-password"
                disabled={busy}
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
              />
            </div>
            {formError ? (
              <p role="alert" className="text-sm text-destructive">
                {formError}
              </p>
            ) : null}
            {success ? (
              <p className="flex items-center gap-2 text-sm">
                <CheckCircle2 className="size-4 text-emerald-600" />
                {t('success')}
              </p>
            ) : null}
            <div>
              <Button type="submit" disabled={!canSubmit}>
                {busy ? <Loader2 className="animate-spin" /> : null}
                {t('submit')}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </SettingSection>
  )
}
