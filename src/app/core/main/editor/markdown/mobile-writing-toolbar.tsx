'use client'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  CheckSquare,
  ChevronLeft,
  Code2,
  Database,
  Heading1,
  Heading2,
  Heading3,
  ImagePlus,
  GitBranch,
  GitCommit,
  Calendar,
  Layers,
  List,
  ListOrdered,
  Map,
  Minus,
  MoreHorizontal,
  Pilcrow,
  PieChart,
  Plus,
  Quote,
  Sigma,
  Sparkles,
  Table2,
  Workflow,
} from 'lucide-react'
import { useState, type MouseEvent, type PointerEvent } from 'react'
import { useTranslations } from 'next-intl'

type MobileWritingToolbarMenu = 'root' | 'ai' | 'title' | 'list' | 'block' | 'math' | 'diagram'

type MobileWritingToolbarAction =
  | 'insert-heading-2'
  | 'insert-task-list'
  | 'insert-blockquote'
  | 'insert-bullet-list'
  | 'insert-ordered-list'
  | 'insert-code-block'
  | 'insert-horizontal-rule'
  | 'insert-image'
  | 'insert-table'
  | 'format-paragraph'
  | 'format-heading-1'
  | 'format-heading-2'
  | 'format-heading-3'
  | 'format-bold'
  | 'format-italic'
  | 'format-highlight'
  | 'ai-continue'
  | 'ai-generate-section'
  | 'ai-generate-summary'
  | 'open-ai-custom'
  | 'open-mobile-more'
  | 'open-search-replace'
  | 'toggle-outline'
  | 'undo'
  | 'redo'
  | 'insert-inline-math'
  | 'insert-block-math'
  | 'insert-mermaid-flowchart'
  | 'insert-mermaid-sequence'
  | 'insert-mermaid-gantt'
  | 'insert-mermaid-class'
  | 'insert-mermaid-state'
  | 'insert-mermaid-pie'
  | 'insert-mermaid-er'
  | 'insert-mermaid-journey'

interface MobileWritingToolbarProps {
  activeActions?: string[]
  onAction: (action: MobileWritingToolbarAction) => void
}

type ToolbarItem =
  | {
      kind: 'menu'
      menu: Exclude<MobileWritingToolbarMenu, 'root'>
      labelKey: string
      icon: typeof Plus
    }
  | {
      kind: 'action'
      action: MobileWritingToolbarAction
      labelKey: string
      icon: typeof Plus
    }

const ROOT_ITEMS: ToolbarItem[] = [
  { kind: 'menu', menu: 'ai', labelKey: 'menuAi', icon: Sparkles },
  { kind: 'menu', menu: 'title', labelKey: 'menuTitle', icon: Heading2 },
  { kind: 'menu', menu: 'list', labelKey: 'menuList', icon: List },
  { kind: 'menu', menu: 'block', labelKey: 'menuBlock', icon: Quote },
  { kind: 'menu', menu: 'math', labelKey: 'menuMath', icon: Sigma },
  { kind: 'menu', menu: 'diagram', labelKey: 'menuDiagram', icon: Workflow },
  { kind: 'action', action: 'open-mobile-more', labelKey: 'more', icon: MoreHorizontal },
]

const MENU_LABEL_KEYS: Record<Exclude<MobileWritingToolbarMenu, 'root'>, string> = {
  ai: 'menuAi',
  title: 'menuTitle',
  list: 'menuList',
  block: 'menuBlock',
  math: 'menuMath',
  diagram: 'menuDiagram',
}

const SECONDARY_ITEMS: Record<Exclude<MobileWritingToolbarMenu, 'root'>, ToolbarItem[]> = {
  ai: [
    { kind: 'action', action: 'ai-continue', labelKey: 'aiContinue', icon: Sparkles },
    { kind: 'action', action: 'ai-generate-section', labelKey: 'aiGenerateSection', icon: Sparkles },
    { kind: 'action', action: 'ai-generate-summary', labelKey: 'aiSummarize', icon: Sparkles },
    { kind: 'action', action: 'open-ai-custom', labelKey: 'aiCustom', icon: Sparkles },
  ],
  title: [
    { kind: 'action', action: 'format-paragraph', labelKey: 'formatParagraph', icon: Pilcrow },
    { kind: 'action', action: 'format-heading-1', labelKey: 'formatHeading1', icon: Heading1 },
    { kind: 'action', action: 'format-heading-2', labelKey: 'formatHeading2', icon: Heading2 },
    { kind: 'action', action: 'format-heading-3', labelKey: 'formatHeading3', icon: Heading3 },
  ],
  list: [
    { kind: 'action', action: 'insert-bullet-list', labelKey: 'insertBulletList', icon: List },
    { kind: 'action', action: 'insert-ordered-list', labelKey: 'insertOrderedList', icon: ListOrdered },
    { kind: 'action', action: 'insert-task-list', labelKey: 'insertTaskList', icon: CheckSquare },
  ],
  block: [
    { kind: 'action', action: 'insert-blockquote', labelKey: 'insertBlockquote', icon: Quote },
    { kind: 'action', action: 'insert-code-block', labelKey: 'insertCodeBlock', icon: Code2 },
    { kind: 'action', action: 'insert-horizontal-rule', labelKey: 'insertHorizontalRule', icon: Minus },
    { kind: 'action', action: 'insert-image', labelKey: 'insertImage', icon: ImagePlus },
    { kind: 'action', action: 'insert-table', labelKey: 'insertTable', icon: Table2 },
  ],
  math: [
    { kind: 'action', action: 'insert-inline-math', labelKey: 'insertInlineMath', icon: Sigma },
    { kind: 'action', action: 'insert-block-math', labelKey: 'insertBlockMath', icon: Sigma },
  ],
  diagram: [
    { kind: 'action', action: 'insert-mermaid-flowchart', labelKey: 'mermaidFlowchart', icon: GitBranch },
    { kind: 'action', action: 'insert-mermaid-sequence', labelKey: 'mermaidSequence', icon: GitCommit },
    { kind: 'action', action: 'insert-mermaid-gantt', labelKey: 'mermaidGantt', icon: Calendar },
    { kind: 'action', action: 'insert-mermaid-class', labelKey: 'mermaidClass', icon: Layers },
    { kind: 'action', action: 'insert-mermaid-state', labelKey: 'mermaidState', icon: Workflow },
    { kind: 'action', action: 'insert-mermaid-pie', labelKey: 'mermaidPie', icon: PieChart },
    { kind: 'action', action: 'insert-mermaid-er', labelKey: 'mermaidEr', icon: Database },
    { kind: 'action', action: 'insert-mermaid-journey', labelKey: 'mermaidJourney', icon: Map },
  ],
}

export function MobileWritingToolbar({
  activeActions = [],
  onAction,
}: MobileWritingToolbarProps) {
  const t = useTranslations('editor.mobile.toolbar')
  const [activeMenu, setActiveMenu] = useState<MobileWritingToolbarMenu>('root')
  const items = activeMenu === 'root'
    ? ROOT_ITEMS
    : SECONDARY_ITEMS[activeMenu]

  const preventFocusSteal = (event: PointerEvent<HTMLButtonElement> | MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
  }

  return (
    <div className="mobile-writing-toolbar border-t border-border bg-background/95 py-1 backdrop-blur supports-[backdrop-filter]:bg-background/80">
      <div key={activeMenu} className="mobile-writing-toolbar-track flex items-center gap-1 overflow-x-auto overflow-y-hidden px-2 scrollbar-hide">
        {activeMenu !== 'root' && (
          <Button
            type="button"
            aria-label={t('backToRootMenu')}
            title={t('backToRootMenu')}
            variant="default"
            size="sm"
            className="h-9 min-w-9 shrink-0 rounded-full px-2.5 text-xs"
            onPointerDown={preventFocusSteal}
            onMouseDown={preventFocusSteal}
            onClick={() => setActiveMenu('root')}
          >
            <ChevronLeft className="size-4" />
            <span>{t(MENU_LABEL_KEYS[activeMenu])}</span>
          </Button>
        )}

        {items.map((item) => {
          const Icon = item.icon
          const isActive = item.kind === 'action' && activeActions.includes(item.action)
          const label = t(item.labelKey)

          return (
            <Button
              key={item.kind === 'menu' ? item.menu : item.action}
              type="button"
              aria-label={label}
              title={label}
              variant="ghost"
              size="sm"
              className={cn(
                'h-9 min-w-9 shrink-0 rounded-full px-2.5 text-xs',
                'text-muted-foreground hover:bg-muted/80 hover:text-foreground',
                isActive && 'bg-muted text-foreground',
              )}
              onPointerDown={preventFocusSteal}
              onMouseDown={preventFocusSteal}
              onClick={() => {
                if (item.kind === 'menu') {
                  setActiveMenu(item.menu)
                  return
                }

                onAction(item.action)
                setActiveMenu('root')
              }}
            >
              <Icon className="size-4" />
              <span>{label}</span>
            </Button>
          )
        })}
      </div>
    </div>
  )
}

export default MobileWritingToolbar
