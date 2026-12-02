'use client'

import { useUserErrorMessage } from '@/lib/use-user-error-message'
import type { Editor } from '@tiptap/core'
import { useTranslations } from 'next-intl'
import { TEXT_COLORS, HIGHLIGHT_COLORS } from './color-marks'
import { PluginIcon } from '@/components/plugins/plugin-icon'
import { usePluginEditorCommands } from '@/components/plugins/use-plugin-editor-commands'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { FieldSet, FieldLegend } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import {
  executePluginUserCommand,
  type RegisteredPluginCommand,
} from '@/lib/plugins/command-registry'
import { toast } from '@/hooks/use-toast'

type MobileSheetMode =
  | 'insert'
  | 'format'
  | 'ai'
  | 'ai-write'
  | 'ai-custom'
  | 'mobile-more'
  | 'image-src'
  | 'image-alt'
  | 'table-align'
  | 'table-more'
  | null

interface MobileEditorMoreSheetProps {
  editor?: Editor | null
  pluginsEnabled?: boolean
  open: boolean
  mode: MobileSheetMode
  imageSrc: string
  imageAlt: string
  customAiInstruction: string
  onOpenChange: (open: boolean) => void
  onImageSrcChange: (value: string) => void
  onImageAltChange: (value: string) => void
  onCustomAiInstructionChange: (value: string) => void
  onSubmitImageSrc: () => void
  onSubmitImageAlt: () => void
  onSubmitCustomAiInstruction: () => void
  onAction: (action: string) => void
}

function ActionButton({
  label,
  description,
  onClick,
  destructive = false,
  icon,
  disabled,
}: {
  label: string
  description?: string
  onClick: () => void
  destructive?: boolean
  icon?: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      className={`w-full rounded-xl border px-3 py-3 text-left ${destructive ? 'border-destructive/30 text-destructive' : 'border-border text-foreground'}`}
      onClick={onClick}
    >
      <span className="flex items-center gap-2 text-sm font-medium">{icon ? <PluginIcon name={icon} className="size-4" /> : null}{label}</span>
      {description ? <span className="mt-1 block text-xs text-muted-foreground">{description}</span> : null}
    </button>
  )
}

export function MobileEditorMoreSheet({
  editor,
  pluginsEnabled = false,
  open,
  mode,
  imageSrc,
  imageAlt,
  customAiInstruction,
  onOpenChange,
  onImageSrcChange,
  onImageAltChange,
  onCustomAiInstructionChange,
  onSubmitImageSrc,
  onSubmitImageAlt,
  onSubmitCustomAiInstruction,
  onAction,
}: MobileEditorMoreSheetProps) {
  const t = useTranslations('editor.mobile.sheet')
  const colorLabel = useTranslations('editor.bubbleMenu.colors')
  const userErrorMessage = useUserErrorMessage()
  const contributions = usePluginEditorCommands('mobile/writing/overflow', editor)
  const pluginCommands = pluginsEnabled ? contributions : []

  const runPluginCommand = (command: RegisteredPluginCommand) => {
    onOpenChange(false)
    void executePluginUserCommand(command.id).catch((error) => {
      toast({
        title: command.title,
        description: userErrorMessage(error) ?? undefined,
        variant: 'destructive',
      })
    })
  }

  const titleMap: Record<Exclude<MobileSheetMode, null>, string> = {
    insert: t('insert'),
    format: t('format'),
    ai: t('ai'),
    'ai-write': t('aiWrite'),
    'ai-custom': t('aiCustom'),
    'mobile-more': t('mobileMore'),
    'image-src': t('imageSrc'),
    'image-alt': t('imageAlt'),
    'table-align': t('tableAlign'),
    'table-more': t('tableMore'),
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[80vh]">
        <DrawerHeader>
          <DrawerTitle>{mode ? titleMap[mode] : t('moreActions')}</DrawerTitle>
        </DrawerHeader>

        <div className="flex flex-col gap-3 overflow-y-auto px-4 pb-6">
          {mode === 'insert' && (
            <>
              <ActionButton label={t('heading')} description={t('headingDescription')} onClick={() => onAction('insert-heading-2')} />
              <ActionButton label={t('bulletList')} onClick={() => onAction('insert-bullet-list')} />
              <ActionButton label={t('orderedList')} onClick={() => onAction('insert-ordered-list')} />
              <ActionButton label={t('taskList')} onClick={() => onAction('insert-task-list')} />
              <ActionButton label={t('blockquote')} onClick={() => onAction('insert-blockquote')} />
              <ActionButton label={t('codeBlock')} onClick={() => onAction('insert-code-block')} />
              <ActionButton label={t('horizontalRule')} onClick={() => onAction('insert-horizontal-rule')} />
              <ActionButton label={t('image')} description={t('imageDescription')} onClick={() => onAction('insert-image')} />
              <ActionButton label={t('table')} onClick={() => onAction('insert-table')} />
            </>
          )}

          {mode === 'format' && (
            <>
              <ActionButton label={t('paragraph')} onClick={() => onAction('format-paragraph')} />
              <ActionButton label={t('heading1')} onClick={() => onAction('format-heading-1')} />
              <ActionButton label={t('heading2')} onClick={() => onAction('format-heading-2')} />
              <ActionButton label={t('heading3')} onClick={() => onAction('format-heading-3')} />
              <ActionButton label={t('bold')} onClick={() => onAction('format-bold')} />
              <ActionButton label={t('italic')} onClick={() => onAction('format-italic')} />
              <ActionButton label={t('highlight')} onClick={() => onAction('format-highlight')} />
              {(['text-color', 'highlight-color'] as const).map(kind => (
                <FieldSet key={kind} className="gap-2">
                  <FieldLegend>{colorLabel(kind === 'text-color' ? 'text' : 'highlight')}</FieldLegend>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" onClick={() => onAction(`${kind}:clear`)}>{colorLabel('clear')}</Button>
                    {(kind === 'text-color' ? TEXT_COLORS : HIGHLIGHT_COLORS).map((color, index) => (
                      <Button key={color} variant="outline" size="sm" onClick={() => onAction(`${kind}:${color}`)}>
                        <span aria-hidden="true" className="size-4 rounded-sm border" style={{ backgroundColor: color }} />
                        {colorLabel(['red', 'orange', 'yellow', 'green', 'blue', 'purple'][index])}
                      </Button>
                    ))}
                  </div>
                </FieldSet>
              ))}
            </>
          )}

          {mode === 'ai' && (
            <>
              <ActionButton label={t('polish')} onClick={() => onAction('ai-polish')} />
              <ActionButton label={t('concise')} onClick={() => onAction('ai-concise')} />
              <ActionButton label={t('expand')} onClick={() => onAction('ai-expand')} />
            </>
          )}

          {mode === 'ai-write' && (
            <>
              <ActionButton label={t('continueWriting')} description={t('continueDescription')} onClick={() => onAction('ai-continue')} />
              <ActionButton label={t('generateSection')} description={t('generateSectionDescription')} onClick={() => onAction('ai-generate-section')} />
              <ActionButton label={t('summarize')} description={t('summarizeDescription')} onClick={() => onAction('ai-generate-summary')} />
              <Textarea
                value={customAiInstruction}
                onChange={(event) => onCustomAiInstructionChange(event.target.value)}
                placeholder={t('customInstructionPlaceholder')}
                rows={3}
                maxRows={8}
              />
              <Button onClick={onSubmitCustomAiInstruction}>{t('runCustomInstruction')}</Button>
            </>
          )}

          {mode === 'ai-custom' && (
            <>
              <Textarea
                value={customAiInstruction}
                onChange={(event) => onCustomAiInstructionChange(event.target.value)}
                placeholder={t('customInstructionPlaceholder')}
                rows={3}
                maxRows={8}
              />
              <Button onClick={onSubmitCustomAiInstruction}>{t('runCustomInstruction')}</Button>
            </>
          )}

          {mode === 'mobile-more' && (
            <>
              <ActionButton label={t('format')} onClick={() => onAction('open-format-sheet')} />
              <ActionButton label={t('searchReplace')} onClick={() => onAction('open-search-replace')} />
              <ActionButton label={t('outline')} onClick={() => onAction('toggle-outline')} />
              <ActionButton label={t('inlineMath')} onClick={() => onAction('insert-inline-math')} />
              <ActionButton label={t('blockMath')} onClick={() => onAction('insert-block-math')} />
              <ActionButton label={t('mermaid')} onClick={() => onAction('insert-mermaid')} />
              {pluginCommands.map((command) => (
                <ActionButton
                  key={command.id}
                  label={command.title}
                  description={command.description}
                  icon={command.icon}
                  disabled={command.disabled}
                  onClick={() => runPluginCommand(command)}
                />
              ))}
            </>
          )}

          {mode === 'image-src' && (
            <>
              <Input value={imageSrc} onChange={(event) => onImageSrcChange(event.target.value)} placeholder={t('imageSrcPlaceholder')} />
              <Button onClick={onSubmitImageSrc}>{t('saveAddress')}</Button>
            </>
          )}

          {mode === 'image-alt' && (
            <>
              <Input value={imageAlt} onChange={(event) => onImageAltChange(event.target.value)} placeholder={t('imageAltPlaceholder')} />
              <Button onClick={onSubmitImageAlt}>{t('saveDescription')}</Button>
            </>
          )}

          {mode === 'table-align' && (
            <>
              <ActionButton label={t('alignLeft')} onClick={() => onAction('align-left')} />
              <ActionButton label={t('alignCenter')} onClick={() => onAction('align-center')} />
              <ActionButton label={t('alignRight')} onClick={() => onAction('align-right')} />
            </>
          )}

          {mode === 'table-more' && (
            <>
              <ActionButton label={t('addRowBefore')} onClick={() => onAction('add-row-before')} />
              <ActionButton label={t('addRowAfter')} onClick={() => onAction('add-row-after')} />
              <ActionButton label={t('addColumnBefore')} onClick={() => onAction('add-column-before')} />
              <ActionButton label={t('addColumnAfter')} onClick={() => onAction('add-column-after')} />
              <ActionButton label={t('deleteRow')} onClick={() => onAction('delete-row')} destructive />
              <ActionButton label={t('deleteColumn')} onClick={() => onAction('delete-column')} destructive />
              <ActionButton label={t('deleteTable')} onClick={() => onAction('delete-table')} destructive />
            </>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  )
}

export default MobileEditorMoreSheet
