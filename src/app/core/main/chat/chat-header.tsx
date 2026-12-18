'use client'

import { MessageSquareDashed, MessageSquarePlus, Sparkles } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { TooltipButton } from '@/components/tooltip-button'
import useChatStore from '@/stores/chat'
import { useMuseChatStore } from '@/stores/muse-chat'
import { ConversationHistory } from './conversation-history'
import { ScheduleMenu, useVisibleConversation } from './conversation-schedule'

export function ChatHeader() {
  const t = useTranslations('record.chat.input')
  const tMuseChat = useTranslations('museChat.header')
  const museChatbarEnabled = useMuseChatStore(state => state.museChatbarEnabled)
  const setMuseChatbarEnabled = useMuseChatStore(state => state.setMuseChatbarEnabled)
  const startNewConversation = useChatStore(state => state.startNewConversation)
  const startTemporaryConversation = useChatStore(state => state.startTemporaryConversation)
  const temporary = useChatStore(state => state.isTemporaryConversation)
  const loading = useChatStore(state => state.loading)
  const current = useVisibleConversation()

  return (
    <header className="flex h-12 w-full shrink-0 items-center justify-between gap-2 border-b px-2">
      <div className="@container flex min-w-0 flex-1 items-center gap-1">
        <ConversationHistory />
        <ScheduleMenu />
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!museChatbarEnabled ? (
          <TooltipButton
            icon={<Sparkles />}
            tooltipText={tMuseChat('switchToMuse')}
            side="bottom"
            onClick={() => void setMuseChatbarEnabled(true)}
          />
        ) : null}
        <TooltipButton
          icon={<MessageSquareDashed />}
          tooltipText={t('temporaryChat')}
          side="bottom"
          onClick={startTemporaryConversation}
          disabled={loading || temporary}
          variant={temporary ? 'secondary' : 'ghost'}
        />
        <TooltipButton
          icon={<MessageSquarePlus />}
          tooltipText={t('newChat')}
          side="bottom"
          onClick={() => void startNewConversation()}
          disabled={temporary ? loading : !current}
        />
      </div>
    </header>
  )
}
