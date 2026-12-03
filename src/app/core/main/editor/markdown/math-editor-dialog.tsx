'use client'

import { useState, useEffect, useMemo } from 'react'
import { useTranslations } from 'next-intl'
import katex from 'katex'
import { Sigma } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  ResponsiveDialog as Dialog,
  ResponsiveDialogContent as DialogContent,
  ResponsiveDialogFooter as DialogFooter,
  ResponsiveDialogHeader as DialogHeader,
  ResponsiveDialogTitle as DialogTitle,
} from '@/components/responsive-dialog'
import { normalizeLatexForKatex } from '@/lib/latex'

interface MathEditorDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onInsert: (latex: string, type: 'inline' | 'block') => void
  initialLatex?: string
  type: 'inline' | 'block'
  title?: string
}

export function MathEditorDialog({
  open,
  onOpenChange,
  onInsert,
  initialLatex = '',
  type = 'inline',
  title,
}: MathEditorDialogProps) {
  const t = useTranslations('editor.mathEditor')
  const [latex, setLatex] = useState(initialLatex)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (open) {
      setLatex(initialLatex)
    }
  }, [open, initialLatex])

  const renderedHtml = useMemo(() => {
    try {
      setError(null)
      return katex.renderToString(normalizeLatexForKatex(latex), {
        throwOnError: false,
        displayMode: type === 'block',
        // DA-21-13: pin the same security-relevant KaTeX options as
        // the chat response renderer (response-content.tsx): no
        // trust, bounded macro expansion and glyph size. throwOnError
        // stays false here because editor errors render inline.
        trust: false,
        maxExpand: 1_000,
        maxSize: 20,
      })
    } catch (e) {
      setError((e as Error).message)
      return `<span class="text-red-500">${t('invalidLatex')}</span>`
    }
  }, [latex, type, t])

  const handleInsert = () => {
    if (!latex.trim()) return
    onInsert(latex, type)
    onOpenChange(false)
    setLatex('')
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      handleInsert()
    }
    if (e.key === 'Escape') {
      onOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sigma className="w-5 h-5" />
            {title ?? t('title')}
          </DialogTitle>
        </DialogHeader>

        <div className="grid gap-4 py-4">
          <div>
            <label className="text-sm font-medium mb-2 block">{t('formulaLabel')}</label>
            <Input
              value={latex}
              onChange={(e) => setLatex(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={t('placeholder')}
              className="font-mono"
            />
            {error && <p className="text-red-500 text-xs mt-1">{error}</p>}
          </div>

          <div>
            <label className="text-sm font-medium mb-2 block">{t('previewLabel')}</label>
            <div
              className={`min-h-[80px] p-4 rounded-lg border bg-muted/30 overflow-x-auto ${
                type === 'block' ? 'text-center' : ''
              }`}
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
          </div>

          <div className="text-xs text-muted-foreground">
            <p>{t('examplesLabel')}</p>
            <ul className="list-disc list-inside mt-1 space-y-1">
              <li>{t('fraction')} <code>\frac&#123;a&#125;&#123;b&#125;</code></li>
              <li>{t('superscript')} <code>x^2</code></li>
              <li>{t('subscript')} <code>x_n</code></li>
              <li>{t('squareRoot')} <code>\sqrt&#123;x&#125;</code></li>
              <li>{t('summation')} <code>\sum_&#123;i=1&#125;^n</code></li>
              <li>{t('integral')} <code>\int_a^b f(x) dx</code></li>
              <li>{t('limit')} <code>\lim_&#123;x \to \infty&#125;</code></li>
              <li>{t('greekLetters')} <code>\alpha, \beta, \pi</code></li>
            </ul>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('cancel')}
          </Button>
          <Button onClick={handleInsert} disabled={!latex.trim()}>
            {t('insert')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
