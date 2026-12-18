'use client'

import { useEffect, useMemo, useState } from 'react'
import {
  CheckCircle2,
  KeyRound,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  Trash2,
  XCircle,
} from 'lucide-react'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useToast } from '@/hooks/use-toast'
import {
  CONNECTOR_CATEGORIES,
  CONNECTOR_CATEGORY_LABELS,
  type MuseConnectorCategory,
  type MuseConnectorEntry,
} from '@/lib/muse-deep'
import { useMuseConnectorsStore } from '@/stores/muse-connectors'
import { MuseConnectorDialog } from './muse-connector-dialog'

type FilterCategory = 'all' | MuseConnectorCategory

export function MuseConnectorsSection() {
  const t = useTranslations('museDeep.connectors')
  const { toast } = useToast()

  const loaded = useMuseConnectorsStore((state) => state.loaded)
  const connectors = useMuseConnectorsStore((state) => state.connectors)
  const keyExistsById = useMuseConnectorsStore((state) => state.keyExistsById)
  const testingConnectorId = useMuseConnectorsStore((state) => state.testingConnectorId)

  const loadConnectors = useMuseConnectorsStore((state) => state.loadConnectors)
  const setConnectorKey = useMuseConnectorsStore((state) => state.setConnectorKey)
  const deleteConnectorKey = useMuseConnectorsStore((state) => state.deleteConnectorKey)
  const updatePresetBaseUrl = useMuseConnectorsStore((state) => state.updatePresetBaseUrl)
  const saveCustomConnector = useMuseConnectorsStore((state) => state.saveCustomConnector)
  const deleteCustomConnector = useMuseConnectorsStore((state) => state.deleteCustomConnector)
  const testConnector = useMuseConnectorsStore((state) => state.testConnector)

  const [categoryFilter, setCategoryFilter] = useState<FilterCategory>('all')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogMode, setDialogMode] = useState<'preset-key' | 'custom-add' | 'custom-edit'>(
    'preset-key'
  )
  const [selectedConnector, setSelectedConnector] = useState<MuseConnectorEntry | null>(null)
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null)

  useEffect(() => {
    if (!loaded) {
      void loadConnectors()
    }
  }, [loaded, loadConnectors])

  const filteredConnectors = useMemo(() => {
    if (categoryFilter === 'all') return connectors
    return connectors.filter((item) => item.category === categoryFilter)
  }, [connectors, categoryFilter])

  const openPresetKeyDialog = (connector: MuseConnectorEntry) => {
    setSelectedConnector(connector)
    setDialogMode('preset-key')
    setDialogOpen(true)
  }

  const openCustomAddDialog = () => {
    setSelectedConnector(null)
    setDialogMode('custom-add')
    setDialogOpen(true)
  }

  const openCustomEditDialog = (connector: MuseConnectorEntry) => {
    setSelectedConnector(connector)
    setDialogMode('custom-edit')
    setDialogOpen(true)
  }

  const handleDeleteKey = async (connector: MuseConnectorEntry) => {
    setBusyKeyId(connector.id)
    try {
      await deleteConnectorKey(connector.id)
      toast({
        title: `Key ${connector.label} dihapus`,
        description: 'Kredensial dihapus dari Windows Credential Manager.',
      })
    } catch (error) {
      toast({
        title: 'Gagal menghapus key',
        description: String(error),
        variant: 'destructive',
      })
    } finally {
      setBusyKeyId(null)
    }
  }

  const handleTest = async (connector: MuseConnectorEntry) => {
    try {
      const result = await testConnector(connector.id)
      toast({
        title: result.ok
          ? `${connector.label}: ${t('lastTestOk')}`
          : `${connector.label}: ${t('lastTestFail')}`,
        description: result.message,
        variant: result.ok ? 'default' : 'destructive',
      })
    } catch (error) {
      toast({
        title: `Tes ${connector.label} gagal`,
        description: String(error),
        variant: 'destructive',
      })
    }
  }

  const handleDeleteCustom = async (connector: MuseConnectorEntry) => {
    try {
      await deleteCustomConnector(connector.id)
      toast({
        title: `Konektor "${connector.label}" dihapus`,
      })
    } catch (error) {
      toast({
        title: 'Gagal menghapus konektor',
        description: String(error),
        variant: 'destructive',
      })
    }
  }

  return (
    <div className="space-y-2 pb-2">
      <div className="space-y-1.5 rounded-md border bg-background p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">{t('title')}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-6 px-2 text-[11px]"
            onClick={openCustomAddDialog}
          >
            <Plus className="mr-1 size-3" />
            {t('addCustom')}
          </Button>
        </div>
        <p className="text-[10px] leading-relaxed text-muted-foreground">{t('subtitle')}</p>

        <div className="flex flex-wrap gap-1 pt-0.5">
          <Button
            type="button"
            size="sm"
            variant={categoryFilter === 'all' ? 'default' : 'outline'}
            className="h-5 px-2 text-[10px]"
            onClick={() => setCategoryFilter('all')}
          >
            {t('allCategories')} ({connectors.length})
          </Button>
          {CONNECTOR_CATEGORIES.map((cat) => {
            const count = connectors.filter((item) => item.category === cat).length
            if (count === 0 && cat === 'custom') return null
            return (
              <Button
                key={cat}
                type="button"
                size="sm"
                variant={categoryFilter === cat ? 'default' : 'outline'}
                className="h-5 px-2 text-[10px]"
                onClick={() => setCategoryFilter(cat)}
              >
                {CONNECTOR_CATEGORY_LABELS[cat]} ({count})
              </Button>
            )
          })}
        </div>
      </div>

      <div className="space-y-1.5">
        {filteredConnectors.map((connector) => {
          const hasKey = Boolean(keyExistsById[connector.id])
          const isTesting = testingConnectorId === connector.id
          const isDeletingKey = busyKeyId === connector.id

          return (
            <div
              key={connector.id}
              className="space-y-1.5 rounded-md border bg-background p-2"
            >
              <div className="flex items-start justify-between gap-1.5">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-semibold">{connector.label}</span>
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                      {CONNECTOR_CATEGORY_LABELS[connector.category]}
                    </Badge>
                    <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                      {connector.requiresKey ? t('keyRequiredTag') : t('publicTag')}
                    </Badge>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                    {connector.baseUrl}
                  </div>
                </div>

                <Badge
                  variant={hasKey ? 'default' : 'outline'}
                  className={`h-4 shrink-0 gap-1 px-1.5 text-[10px] ${
                    hasKey ? 'bg-emerald-600 text-white hover:bg-emerald-600' : ''
                  }`}
                >
                  <KeyRound className="size-2.5" />
                  {hasKey ? t('keyStored') : t('keyMissing')}
                </Badge>
              </div>

              {connector.lastTest ? (
                <div
                  className={`flex items-start gap-1.5 rounded px-2 py-1 text-[10px] ${
                    connector.lastTest.ok
                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'bg-destructive/10 text-destructive'
                  }`}
                >
                  {connector.lastTest.ok ? (
                    <CheckCircle2 className="mt-0.5 size-3 shrink-0" />
                  ) : (
                    <XCircle className="mt-0.5 size-3 shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">
                      {connector.lastTest.ok ? t('lastTestOk') : t('lastTestFail')}
                      {connector.lastTest.status > 0 ? ` (HTTP ${connector.lastTest.status})` : ''}
                    </div>
                    <div className="break-words text-[10px] opacity-90">
                      {connector.lastTest.message}
                    </div>
                  </div>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-[10px]"
                  onClick={() => openPresetKeyDialog(connector)}
                >
                  <KeyRound className="mr-1 size-3" />
                  {hasKey ? t('replaceKey') : t('setKey')}
                </Button>

                {hasKey ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[10px] text-destructive hover:text-destructive"
                    disabled={isDeletingKey}
                    onClick={() => void handleDeleteKey(connector)}
                  >
                    {isDeletingKey ? (
                      <Loader2 className="mr-1 size-3 animate-spin" />
                    ) : (
                      <Trash2 className="mr-1 size-3" />
                    )}
                    {t('deleteKey')}
                  </Button>
                ) : null}

                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-6 px-2 text-[10px]"
                  disabled={isTesting}
                  onClick={() => void handleTest(connector)}
                >
                  {isTesting ? (
                    <Loader2 className="mr-1 size-3 animate-spin" />
                  ) : (
                    <PlugZap className="mr-1 size-3" />
                  )}
                  {t('test')}
                </Button>

                {!connector.isPreset ? (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-[10px]"
                      onClick={() => openCustomEditDialog(connector)}
                    >
                      <Pencil className="mr-1 size-3" />
                      {t('edit')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="ml-auto h-6 px-1.5 text-[10px] text-destructive hover:text-destructive"
                      onClick={() => void handleDeleteCustom(connector)}
                    >
                      <Trash2 className="mr-1 size-3" />
                      {t('delete')}
                    </Button>
                  </>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>

      <MuseConnectorDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        mode={dialogMode}
        connector={selectedConnector}
        hasStoredKey={selectedConnector ? Boolean(keyExistsById[selectedConnector.id]) : false}
        onSavePreset={async ({ connectorId, baseUrl, apiKey }) => {
          const target = connectors.find((item) => item.id === connectorId)
          if (target && baseUrl.trim().replace(/\/+$/, '') !== target.baseUrl) {
            await updatePresetBaseUrl(connectorId, baseUrl)
          }
          if (apiKey && apiKey.trim()) {
            await setConnectorKey(connectorId, apiKey)
          }
          toast({
            title: `Konektor ${target?.label ?? connectorId} diperbarui`,
          })
        }}
        onSaveCustom={async (input) => {
          const saved = await saveCustomConnector(input)
          toast({
            title: input.isEditing
              ? `Konektor "${saved.label}" diperbarui`
              : `Konektor "${saved.label}" ditambahkan`,
          })
        }}
      />
    </div>
  )
}
