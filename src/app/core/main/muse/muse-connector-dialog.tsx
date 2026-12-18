'use client'

import { useEffect, useState } from 'react'
import { KeyRound, Loader2, RotateCcw } from 'lucide-react'
import { useTranslations } from 'next-intl'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  CONNECTOR_CATEGORIES,
  CONNECTOR_CATEGORY_LABELS,
  PRESET_CONNECTOR_SEEDS,
  validateConnectorInput,
  validateHttpBaseUrl,
  type MuseConnectorAuthMode,
  type MuseConnectorCategory,
  type MuseConnectorEntry,
} from '@/lib/muse-deep'
import type { SaveCustomConnectorInput } from '@/stores/muse-connectors'

interface MuseConnectorDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: 'preset-key' | 'custom-add' | 'custom-edit'
  connector: MuseConnectorEntry | null
  hasStoredKey: boolean
  onSavePreset: (params: {
    connectorId: string
    baseUrl: string
    apiKey?: string
  }) => Promise<void>
  onSaveCustom: (input: SaveCustomConnectorInput) => Promise<void>
}

export function MuseConnectorDialog({
  open,
  onOpenChange,
  mode,
  connector,
  hasStoredKey,
  onSavePreset,
  onSaveCustom,
}: MuseConnectorDialogProps) {
  const t = useTranslations('museDeep.connectors.dialog')

  const [label, setLabel] = useState('')
  const [category, setCategory] = useState<MuseConnectorCategory>('custom')
  const [baseUrl, setBaseUrl] = useState('')
  const [authMode, setAuthMode] = useState<MuseConnectorAuthMode>('bearer')
  const [testPath, setTestPath] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const defaultPresetUrl = connector?.isPreset
    ? PRESET_CONNECTOR_SEEDS.find((seed) => seed.id === connector.id)?.baseUrl
    : undefined

  useEffect(() => {
    if (!open) {
      setApiKey('')
      setError(null)
      return
    }
    if (connector) {
      setLabel(connector.label)
      setCategory(connector.category)
      setBaseUrl(connector.baseUrl)
      setAuthMode(connector.authMode ?? (connector.requiresKey ? 'bearer' : 'none'))
      setTestPath(connector.testPath ?? '')
    } else {
      setLabel('')
      setCategory('custom')
      setBaseUrl('')
      setAuthMode('bearer')
      setTestPath('')
    }
    setApiKey('')
    setError(null)
  }, [open, connector, mode])

  const handleSubmit = async () => {
    setError(null)

    if (mode === 'preset-key' && connector) {
      const urlErr = validateHttpBaseUrl(baseUrl)
      if (urlErr) {
        setError(urlErr)
        return
      }
      const urlChanged = baseUrl.trim().replace(/\/+$/, '') !== connector.baseUrl
      const hasNewKey = apiKey.trim().length > 0
      if (!urlChanged && !hasNewKey) {
        setError('Masukkan API key baru atau ubah Base URL sebelum menyimpan.')
        return
      }
      setSaving(true)
      try {
        await onSavePreset({
          connectorId: connector.id,
          baseUrl,
          apiKey: hasNewKey ? apiKey : undefined,
        })
        setApiKey('')
        onOpenChange(false)
      } catch (err) {
        setError(String(err))
      } finally {
        setSaving(false)
      }
      return
    }

    const validation = validateConnectorInput({
      id: mode === 'custom-edit' ? connector?.id : undefined,
      label,
      category,
      baseUrl,
      authMode,
      testPath,
    })
    if (!validation.valid) {
      setError(validation.error || 'Input konektor tidak valid')
      return
    }

    setSaving(true)
    try {
      await onSaveCustom({
        id: mode === 'custom-edit' ? connector?.id : undefined,
        label,
        category,
        baseUrl,
        authMode,
        testPath: testPath.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        isEditing: mode === 'custom-edit',
      })
      setApiKey('')
      onOpenChange(false)
    } catch (err) {
      setError(String(err))
    } finally {
      setSaving(false)
    }
  }

  const titleText =
    mode === 'preset-key'
      ? `${t('keyTitle')}: ${connector?.label ?? ''}`
      : mode === 'custom-edit'
        ? t('customEditTitle')
        : t('customAddTitle')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md text-xs">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-1.5 text-sm">
            <KeyRound className="size-4 text-primary" />
            {titleText}
          </DialogTitle>
          <DialogDescription className="text-[11px]">
            API key disimpan langsung di Windows Credential Manager (service: notegen-muse) dan tidak pernah masuk store JSON atau log.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2.5 py-1">
          {mode !== 'preset-key' ? (
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="conn-label" className="text-[11px]">
                  {t('label')}
                </Label>
                <Input
                  id="conn-label"
                  className="h-7 text-xs"
                  placeholder="mis. Institutional Proxy"
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">{t('category')}</Label>
                <Select
                  value={category}
                  onValueChange={(value) => setCategory(value as MuseConnectorCategory)}
                >
                  <SelectTrigger size="sm" className="w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CONNECTOR_CATEGORIES.map((cat) => (
                      <SelectItem key={cat} value={cat}>
                        {CONNECTOR_CATEGORY_LABELS[cat]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          ) : null}

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="conn-base-url" className="text-[11px]">
                {t('baseUrl')}
              </Label>
              {mode === 'preset-key' && defaultPresetUrl && baseUrl !== defaultPresetUrl ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-5 px-1.5 text-[10px]"
                  onClick={() => setBaseUrl(defaultPresetUrl)}
                >
                  <RotateCcw className="mr-1 size-3" />
                  {t('resetUrl')}
                </Button>
              ) : null}
            </div>
            <Input
              id="conn-base-url"
              className="h-7 font-mono text-xs"
              placeholder="https://api.example.org"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </div>

          {mode !== 'preset-key' ? (
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label className="text-[11px]">{t('authMode')}</Label>
                <Select
                  value={authMode}
                  onValueChange={(value) => setAuthMode(value as MuseConnectorAuthMode)}
                >
                  <SelectTrigger size="sm" className="w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="bearer">Authorization: Bearer</SelectItem>
                    <SelectItem value="x-api-key">Header x-api-key</SelectItem>
                    <SelectItem value="none">Tanpa auth (publik)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="conn-test-path" className="text-[11px]">
                  {t('testPath')}
                </Label>
                <Input
                  id="conn-test-path"
                  className="h-7 font-mono text-xs"
                  placeholder="/health"
                  value={testPath}
                  onChange={(event) => setTestPath(event.target.value)}
                />
              </div>
            </div>
          ) : null}

          <div className="space-y-1">
            <Label htmlFor="conn-api-key" className="text-[11px]">
              {t('apiKey')}
            </Label>
            <Input
              id="conn-api-key"
              type="password"
              autoComplete="new-password"
              className="h-7 text-xs"
              placeholder={
                hasStoredKey ? t('apiKeyReplacePlaceholder') : t('apiKeyPlaceholder')
              }
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
            {connector?.hint ? (
              <p className="text-[10px] text-muted-foreground">{connector.hint}</p>
            ) : null}
          </div>

          {error ? (
            <div className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive">
              {error}
            </div>
          ) : null}
        </div>

        <DialogFooter className="gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            {t('cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 text-xs"
            disabled={saving}
            onClick={() => void handleSubmit()}
          >
            {saving ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : null}
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
