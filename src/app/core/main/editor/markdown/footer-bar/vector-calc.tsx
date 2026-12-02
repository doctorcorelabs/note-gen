'use client'

import { Database, Sparkles } from 'lucide-react'
import { useCallback, useState } from 'react'
import { cn } from '@/lib/utils'
import { useTranslations } from 'next-intl'
import useVectorStore from '@/stores/vector'

interface VectorCalcProps {
  aiCompletionEnabled: boolean
  onToggleAICompletion: (enabled: boolean) => void
}

export function VectorCalc({
  aiCompletionEnabled,
  onToggleAICompletion
}: VectorCalcProps) {
  const t = useTranslations('editor.footerBar.vector')
  const { isProcessing, lastProcessTime, processAllDocuments } = useVectorStore()
  const [isHoveringVector, setIsHoveringVector] = useState(false)

  const formatLastProcessTime = (timestamp: number | null) => {
    if (!timestamp) return t('notProcessed')
    const date = new Date(timestamp)
    const now = new Date()
    const diffMs = now.getTime() - date.getTime()
    const diffMins = Math.floor(diffMs / 60000)
    const diffHours = Math.floor(diffMs / 3600000)
    const diffDays = Math.floor(diffMs / 86400000)

    if (diffMins < 1) return t('justNow')
    if (diffMins < 60) return t('minutesAgo', { count: diffMins })
    if (diffHours < 24) return t('hoursAgo', { count: diffHours })
    return t('daysAgo', { count: diffDays })
  }

  const handleVectorProcess = useCallback(async () => {
    if (!isProcessing) {
      await processAllDocuments()
    }
  }, [isProcessing, processAllDocuments])

  return (
    <>
      {/* AI Completion Toggle */}
      <button
        onClick={() => onToggleAICompletion(!aiCompletionEnabled)}
        className={cn(
          'flex items-center gap-0.5 px-1.5 rounded transition-colors',
          aiCompletionEnabled
            ? 'bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]'
            : 'hover:bg-[hsl(var(--muted))]'
        )}
        title={aiCompletionEnabled ? t('aiEnabled') : t('aiDisabled')}
      >
        <Sparkles size={10} />
        <span>AI</span>
      </button>

      {/* Vector Database Status */}
      <div
        className="relative"
        onMouseEnter={() => setIsHoveringVector(true)}
        onMouseLeave={() => setIsHoveringVector(false)}
      >
        <button
          onClick={handleVectorProcess}
          disabled={isProcessing}
          className={cn(
            'flex items-center gap-0.5 px-1.5 rounded transition-colors',
            isProcessing
              ? 'opacity-50 cursor-wait'
              : 'hover:bg-[hsl(var(--muted))]'
          )}
          title={t('recalculateTitle')}
        >
          <Database size={10} className={cn(isProcessing && 'animate-spin')} />
          <span>{t('knowledgeBase')}</span>
        </button>

        {/* Hover tooltip */}
        {isHoveringVector && (
          <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1 px-2 py-0.5 bg-[hsl(var(--foreground))] text-[hsl(var(--background))] rounded text-[10px] whitespace-nowrap">
            {isProcessing
              ? t('calculating')
              : t('lastUpdated', { time: formatLastProcessTime(lastProcessTime) })}
          </div>
        )}
      </div>
    </>
  )
}

export default VectorCalc
