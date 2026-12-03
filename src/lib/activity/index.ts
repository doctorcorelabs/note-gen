import dayjs from 'dayjs'

import { getAllActivityEvents } from '@/db/activity'
import { buildActivityHeatmap, summarizeActivityEntries } from './aggregate'
import type { ActivityCalendarData, ActivityDaySummary, ActivityEntry, ActivityHeatmapWeek } from './types'

const ACTIVITY_HEATMAP_HISTORY_WEEKS = 260

function getBrowserTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function getDefaultRange() {
  const today = new Date()
  const startDate = dayjs(today).subtract(ACTIVITY_HEATMAP_HISTORY_WEEKS - 1, 'week').startOf('week')
  const endDate = dayjs(today).endOf('week')

  return {
    startDate: startDate.format('YYYY-MM-DD'),
    endDate: endDate.format('YYYY-MM-DD'),
  }
}

async function loadActivityEntries(): Promise<ActivityEntry[]> {
  const events = await getAllActivityEvents()

  return events.map(event => ({
    id: `${event.source}-${event.id}`,
    source: event.source,
    timestamp: event.createdAt,
    title: event.title,
    description: event.description ?? undefined,
    path: event.path ?? undefined,
    tagId: event.tagId ?? undefined,
  }))
}

function buildTotals(days: ActivityDaySummary[]) {
  return days.reduce((totals, day) => {
    totals.totalCount += day.totalCount
    totals.recordCount += day.counts.record
    totals.chatCount += day.counts.chat
    totals.writingCount += day.counts.writing
    totals.canvasCount += day.counts.canvas
    if (day.totalCount > 0) {
      totals.activeDays += 1
    }
    return totals
  }, {
    totalCount: 0,
    activeDays: 0,
    recordCount: 0,
    chatCount: 0,
    writingCount: 0,
    canvasCount: 0,
  })
}

export async function loadActivityCalendarData(): Promise<ActivityCalendarData> {
  const timeZone = getBrowserTimeZone()
  const { startDate, endDate } = getDefaultRange()

  // DA-2 (BUG-08): a load failure must propagate to the caller
  // as an error state; returning zeroed data here made a failed
  // load indistinguishable from "no activity yet".
  const entries = await loadActivityEntries()

  const days = summarizeActivityEntries(entries, { timeZone }) as ActivityDaySummary[]
  const heatmap = buildActivityHeatmap(days, { startDate, endDate }) as {
    weeks: ActivityHeatmapWeek[]
  }

  return {
    timeZone,
    startDate,
    endDate,
    generatedAt: Date.now(),
    totals: buildTotals(days),
    days,
    weeks: heatmap.weeks,
  }
}
