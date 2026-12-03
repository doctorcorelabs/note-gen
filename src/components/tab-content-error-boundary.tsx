'use client'

import { Component, type ErrorInfo, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  BugIcon,
  CircleAlertIcon,
  ClipboardIcon,
  RefreshCwIcon,
  XIcon,
} from 'lucide-react'
import { platform } from '@/lib/platform'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'

const GITHUB_BUG_REPORT_URL = 'https://github.com/codexu/note-gen/issues/new'

// Strings live in the catalog (DA-16-06, G-F2-6 W8): tabContext.tabError.*.
// The class below cannot call the next-intl hook itself, so the function
// wrapper at the bottom of this file resolves the translator and passes
// it down as a prop. The raw error.message stays untranslated on purpose:
// it is diagnostic content, and whether the boundary shows a generic
// cataloged message plus the raw detail only in diagnostics is an open
// coordinator decision (audit-string-ui 4.7). The diagnostic copy text
// (Tab / Error / Time lines) uses cataloged labels with the raw values.

type TabTranslator = ReturnType<typeof useTranslations>

interface TabContentErrorBoundaryProps {
  children: ReactNode
  tabName: string
  onClose: () => void
  t: TabTranslator
}

interface TabContentErrorBoundaryState {
  error: Error | null
  copied: boolean
  actionError: string
}

class TabContentErrorBoundaryInner extends Component<
  TabContentErrorBoundaryProps,
  TabContentErrorBoundaryState
> {
  state: TabContentErrorBoundaryState = {
    error: null,
    copied: false,
    actionError: '',
  }

  static getDerivedStateFromError(error: Error): Partial<TabContentErrorBoundaryState> {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('标签页内容渲染失败:', error, info.componentStack)
  }

  private getErrorDetails() {
    const { error } = this.state
    const { t } = this.props
    return [
      t('detailsTab', { tabName: this.props.tabName }),
      t('detailsError', { message: error?.message || t('unknownError') }),
      t('detailsTime', { time: new Date().toISOString() }),
      error?.stack ? `\n${error.stack}` : '',
    ].filter(Boolean).join('\n')
  }

  private retry = () => {
    this.setState({
      error: null,
      copied: false,
      actionError: '',
    })
  }

  private copyErrorDetails = async () => {
    try {
      await navigator.clipboard.writeText(this.getErrorDetails())
      this.setState({ copied: true, actionError: '' })
      window.setTimeout(() => this.setState({ copied: false }), 2000)
    } catch (error) {
      console.error('复制标签页错误信息失败:', error)
      this.setState({ actionError: this.props.t('copyFailed') })
    }
  }

  private reportGitHubIssue = async () => {
    const { t } = this.props
    let diagnosticsCopied = false
    try {
      await navigator.clipboard.writeText(this.getErrorDetails())
      diagnosticsCopied = true
    } catch (error) {
      console.error('复制 GitHub 反馈信息失败:', error)
    }

    try {
      const issueUrl = new URL(GITHUB_BUG_REPORT_URL)
      issueUrl.searchParams.set('template', 'bug_report.yml')
      issueUrl.searchParams.set('title', t('issueTitle'))
      await platform.opener.openUrl(issueUrl)
      this.setState({
        actionError: diagnosticsCopied ? '' : t('githubCopyFailed'),
      })
    } catch (error) {
      console.error('打开 GitHub 反馈页面失败:', error)
      this.setState({ actionError: t('githubOpenFailed') })
    }
  }

  render() {
    const { children, onClose, t } = this.props
    const { actionError, copied, error } = this.state

    if (!error) return children

    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted/30 p-4">
        <Card className="w-full max-w-xl">
          <CardHeader>
            <CardTitle>{t('title')}</CardTitle>
            <CardDescription>
              {t('description')}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertTitle>{t('detailsTitle')}</AlertTitle>
              <AlertDescription className="max-h-24 overflow-auto break-words font-mono text-xs">
                {error.message || t('unknownError')}
              </AlertDescription>
            </Alert>
            {actionError ? (
              <Alert variant="destructive">
                <CircleAlertIcon />
                <AlertTitle>{t('actionFailedTitle')}</AlertTitle>
                <AlertDescription>{actionError}</AlertDescription>
              </Alert>
            ) : null}
          </CardContent>
          <CardFooter className="flex flex-wrap justify-between gap-2">
            <div className="flex flex-wrap gap-2">
              <Button onClick={this.retry}>
                <RefreshCwIcon data-icon="inline-start" />
                {t('retry')}
              </Button>
              <Button variant="outline" onClick={onClose}>
                <XIcon data-icon="inline-start" />
                {t('closeTab')}
              </Button>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost" size="sm" onClick={() => void this.copyErrorDetails()}>
                <ClipboardIcon data-icon="inline-start" />
                {copied ? t('copied') : t('copyErrorDetails')}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => void this.reportGitHubIssue()}>
                <BugIcon data-icon="inline-start" />
                {t('feedbackGithub')}
              </Button>
            </div>
          </CardFooter>
        </Card>
      </div>
    )
  }
}

export function TabContentErrorBoundary({
  children,
  tabName,
  onClose,
}: {
  children: ReactNode
  tabName: string
  onClose: () => void
}) {
  const t = useTranslations('tabContext.tabError')
  return (
    <TabContentErrorBoundaryInner tabName={tabName} onClose={onClose} t={t}>
      {children}
    </TabContentErrorBoundaryInner>
  )
}
