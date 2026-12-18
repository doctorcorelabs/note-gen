import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildDeepJobParamsFromText,
  buildDeterministicReplyMessageId,
  canImportChatReplyOnce,
  extractTitleFromMarkdown,
  hasForbiddenSecretContent,
  isLongMuseReply,
  MUSE_CHAT_MAX_PROMPT_BYTES,
  MUSE_CHAT_MAX_SELECTION_BYTES,
  normalizeChatHistory,
  normalizeChatList,
  resolveMessageJobStatus,
  shouldPollMuseChat,
  validateChatId,
  validateChatPrompt,
  validateChatSelection,
  type MuseChatMessage,
} from '../muse-chat.ts'
import type { MuseJobSnapshot } from '../muse-continuity.ts'

function sampleChatJob(overrides: Partial<MuseJobSnapshot> = {}): MuseJobSnapshot {
  return {
    id: 'job-chat-20261218-133000-ab12cd34',
    createdAt: '2026-12-18T06:30:00Z',
    requestedByAccountId: 'muse-utama',
    type: 'chat',
    title: 'Diskusi Sepsis',
    targetFolder: '',
    prompt: 'Ringkas kriteria qSOFA.',
    protocolVersion: 2,
    status: 'queued',
    claimedBy: null,
    claimedAt: null,
    leaseUntil: null,
    heartbeatAt: null,
    leaseExpired: false,
    leaseRemainingSeconds: null,
    canTakeOver: true,
    checkpointSummary: '',
    hasResult: false,
    resultStatus: null,
    message: null,
    importedArticlePath: null,
    jobDir: 'D:\\NoteGenJobs\\shared\\jobs\\job-chat-20261218-133000-ab12cd34',
    history: [],
    chatId: 'chat-20261218-133000-11223344',
    messageId: 'msg-20261218-133000-aabbccdd',
    ...overrides,
  }
}

function sampleMessage(overrides: Partial<MuseChatMessage> = {}): MuseChatMessage {
  return {
    seq: 1,
    messageId: 'msg-20261218-133000-aabbccdd',
    role: 'user',
    at: '2026-12-18T06:30:00Z',
    jobId: 'job-chat-20261218-133000-ab12cd34',
    accountId: 'muse-utama',
    contentMarkdown: 'Ringkas kriteria qSOFA.',
    ...overrides,
  }
}

test('Chat ID, prompt, and selection validators enforce strict security and byte limits', () => {
  assert.equal(validateChatId('chat-20261218-133000-ab12cd34'), null)
  assert.equal(validateChatId('reply-job-chat-20261218-133000-ab12cd34'), null)
  assert.notEqual(validateChatId('ab'), null)
  assert.notEqual(validateChatId('a'.repeat(97)), null)
  assert.notEqual(validateChatId('../escape'), null)
  assert.notEqual(validateChatId('chat/sub'), null)
  assert.notEqual(validateChatId('chat\\sub'), null)
  assert.notEqual(validateChatId('-leading-hyphen'), null)
  assert.notEqual(validateChatId('chat with space'), null)

  assert.equal(validateChatPrompt('Tolong bantu buat catatan ringkas.'), null)
  assert.notEqual(validateChatPrompt('   '), null)
  assert.notEqual(validateChatPrompt('abc\u0000def'), null)
  assert.notEqual(validateChatPrompt('x'.repeat(MUSE_CHAT_MAX_PROMPT_BYTES + 1)), null)

  assert.equal(validateChatSelection('Teks seleksi aman.'), null)
  assert.notEqual(validateChatSelection('abc\u0000def'), null)
  assert.notEqual(validateChatSelection('y'.repeat(MUSE_CHAT_MAX_SELECTION_BYTES + 1)), null)
})

test('Message status resolver maps queued, running, failed, and imported states honestly', () => {
  const userMsg = sampleMessage()

  const queuedStatus = resolveMessageJobStatus(userMsg, [sampleChatJob({ status: 'queued' })], [userMsg])
  assert.equal(queuedStatus?.kind, 'queued')
  assert.equal(queuedStatus?.claimedBy, null)

  const runningStatus = resolveMessageJobStatus(
    userMsg,
    [
      sampleChatJob({
        status: 'running',
        claimedBy: 'muse-cadangan',
        claimedAt: '2026-12-18T06:31:00Z',
        leaseExpired: false,
      }),
    ],
    [userMsg]
  )
  assert.equal(runningStatus?.kind, 'running')
  assert.equal(runningStatus?.claimedBy, 'muse-cadangan')
  assert.equal(runningStatus?.claimedAt, '2026-12-18T06:31:00Z')
  assert.equal(runningStatus?.leaseExpired, false)

  const failedStatus = resolveMessageJobStatus(
    userMsg,
    [
      sampleChatJob({
        status: 'failed',
        message: 'Tidak dapat membaca berkas referensi.',
      }),
    ],
    [userMsg]
  )
  assert.equal(failedStatus?.kind, 'failed')
  assert.equal(failedStatus?.message, 'Tidak dapat membaca berkas referensi.')
  assert.equal(failedStatus?.hasImportedReply, false)

  const replyMsg = sampleMessage({
    seq: 2,
    messageId: buildDeterministicReplyMessageId(userMsg.jobId),
    role: 'muse',
    inReplyTo: userMsg.messageId,
    contentMarkdown: 'Hasil ringkasan qSOFA.',
  })
  assert.equal(resolveMessageJobStatus(replyMsg, [], [userMsg, replyMsg]), null)

  const fallbackImported = resolveMessageJobStatus(userMsg, [], [userMsg, replyMsg])
  assert.equal(fallbackImported?.kind, 'imported')
  assert.equal(fallbackImported?.hasImportedReply, true)
})

test('Polling and once-only reply import gating prevent duplicate imports and skip failed jobs', () => {
  const userMsg = sampleMessage()
  const doneJob = sampleChatJob({
    status: 'done',
    hasResult: true,
    resultStatus: 'done',
  })

  // Ready to import once when no reply exists yet.
  assert.equal(canImportChatReplyOnce(doneJob, [userMsg]), true)

  // Blocked once deterministic reply ID exists in messages.
  const importedReply = sampleMessage({
    seq: 2,
    messageId: buildDeterministicReplyMessageId(doneJob.id),
    role: 'muse',
    jobId: doneJob.id,
    contentMarkdown: 'Balasan Muse',
  })
  assert.equal(canImportChatReplyOnce(doneJob, [userMsg, importedReply]), false)

  // Blocked if status already imported or failed, or non-chat job.
  assert.equal(canImportChatReplyOnce({ ...doneJob, status: 'imported' }, [userMsg]), false)
  assert.equal(
    canImportChatReplyOnce({ ...doneJob, status: 'failed', resultStatus: 'failed' }, [userMsg]),
    false
  )
  assert.equal(canImportChatReplyOnce({ ...doneJob, status: 'running', hasResult: false, resultStatus: null }, [userMsg]), false)
  assert.equal(canImportChatReplyOnce({ ...doneJob, type: 'deep' }, [userMsg]), false)

  // Polling depends on right sidebar visibility and pending chat jobs only.
  assert.equal(shouldPollMuseChat(false, [doneJob]), false)
  assert.equal(shouldPollMuseChat(true, [doneJob]), true)
  assert.equal(shouldPollMuseChat(true, [sampleChatJob({ status: 'queued' })]), true)
  assert.equal(shouldPollMuseChat(true, [sampleChatJob({ status: 'running' })]), true)
  assert.equal(shouldPollMuseChat(true, [sampleChatJob({ status: 'imported' })]), false)
  assert.equal(shouldPollMuseChat(true, [sampleChatJob({ status: 'failed' })]), false)
  assert.equal(
    shouldPollMuseChat(true, [sampleChatJob({ type: 'deep', status: 'queued' })]),
    false
  )
})

test('History normalization strips secret fields, rejects credential payloads, and validates IDs', () => {
  const synthKey = ['sk', 'unit', 'test', '99887766554433221100'].join('-')
  const synthBearer = ['Bearer', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_demo'].join(' ')
  const synthPem = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
  const synthCookieLine = ['cookie', '=', 'session_demo_99887766'].join('')

  assert.equal(hasForbiddenSecretContent(`Key: ${synthKey}`), true)
  assert.equal(hasForbiddenSecretContent(`Authorization: ${synthBearer}`), true)
  assert.equal(hasForbiddenSecretContent(synthPem), true)
  assert.equal(hasForbiddenSecretContent(synthCookieLine), true)
  assert.equal(hasForbiddenSecretContent('Penjelasan kriteria qSOFA untuk sepsis.'), false)

  const normalized = normalizeChatHistory([
    {
      seq: 2,
      messageId: 'reply-job-chat-20261218-133000-ab12cd34',
      role: 'muse',
      at: '2026-12-18T06:32:00Z',
      jobId: 'job-chat-20261218-133000-ab12cd34',
      inReplyTo: 'msg-20261218-133000-aabbccdd',
      accountId: 'muse-cadangan',
      contentMarkdown: '## Ringkasan qSOFA\n\n- RR >= 22',
      apiKey: 'must-strip',
      secret: 'must-strip',
      token: 'must-strip',
      cookie: 'must-strip',
      password: 'must-strip',
    },
    {
      seq: 1,
      messageId: 'msg-20261218-133000-aabbccdd',
      role: 'user',
      at: '2026-12-18T06:30:00Z',
      jobId: 'job-chat-20261218-133000-ab12cd34',
      contentMarkdown: 'Ringkas qSOFA.',
      context: {
        articlePath: 'Kedokteran/Sepsis.md',
        hasSelection: true,
        secret: 'nested-strip',
      },
    },
    // Duplicate messageId should be dropped.
    {
      seq: 3,
      messageId: 'msg-20261218-133000-aabbccdd',
      role: 'user',
      at: '2026-12-18T06:33:00Z',
      jobId: 'job-chat-20261218-133000-ab12cd34',
      contentMarkdown: 'Duplikat harus diabaikan.',
    },
    // Message containing credential payload must be rejected.
    {
      seq: 4,
      messageId: 'msg-20261218-133400-11223344',
      role: 'muse',
      at: '2026-12-18T06:34:00Z',
      jobId: 'job-chat-20261218-133400-11223344',
      contentMarkdown: `Jangan simpan ${synthKey} di sini`,
    },
    // Message containing Bearer header must be rejected.
    {
      seq: 5,
      messageId: 'msg-20261218-133500-55667788',
      role: 'user',
      at: '2026-12-18T06:35:00Z',
      jobId: 'job-chat-20261218-133500-55667788',
      contentMarkdown: `Header: ${synthBearer}`,
    },
    // Invalid traversal messageId must be rejected.
    {
      seq: 6,
      messageId: '../evil-id',
      role: 'user',
      at: '2026-12-18T06:36:00Z',
      jobId: 'job-chat-20261218-133600-99001122',
      contentMarkdown: 'Path traversal',
    },
  ])

  assert.equal(normalized.length, 2)
  assert.equal(normalized[0].seq, 1)
  assert.equal(normalized[1].seq, 2)

  const replyRec = normalized[1] as unknown as Record<string, unknown>
  assert.equal('apiKey' in replyRec, false)
  assert.equal('secret' in replyRec, false)
  assert.equal('token' in replyRec, false)
  assert.equal('cookie' in replyRec, false)
  assert.equal('password' in replyRec, false)

  const ctxRec = normalized[0].context as unknown as Record<string, unknown>
  assert.equal('secret' in ctxRec, false)
  assert.equal(normalized[0].context?.articlePath, 'Kedokteran/Sepsis.md')

  const chatList = normalizeChatList([
    {
      id: 'chat-20261218-133000-11223344',
      title: 'Diskusi Sepsis',
      createdAt: '2026-12-18T06:30:00Z',
      updatedAt: '2026-12-18T06:32:00Z',
      protocolVersion: 2,
      messageCount: 2,
      archived: false,
      apiKey: 'strip-me',
      cookie: 'strip-cookie',
    },
    {
      id: '../bad-chat',
      title: 'Traversal',
      createdAt: '2026-12-18T06:35:00Z',
      updatedAt: '2026-12-18T06:35:00Z',
    },
  ])
  assert.equal(chatList.length, 1)
  const chatRec = chatList[0] as unknown as Record<string, unknown>
  assert.equal('apiKey' in chatRec, false)
  assert.equal('cookie' in chatRec, false)
})

test('Markdown title extraction, deep job derivation, and long reply detection work cleanly', () => {
  assert.equal(
    extractTitleFromMarkdown('# Tata Laksana **Sepsis**\n\nDetail lengkap.', 'Fallback'),
    'Tata Laksana Sepsis'
  )

  const shortDeep = buildDeepJobParamsFromText('Sepsis dan Syok Septik')
  assert.equal(shortDeep.topic, 'Sepsis dan Syok Septik')
  assert.equal(shortDeep.notes, undefined)

  const longInput = `# Ringkasan Klinis\n\n${'Detail panjang tentang terapi cairan dan vasopresor. '.repeat(12)}`
  const longDeep = buildDeepJobParamsFromText(longInput)
  assert.equal(longDeep.topic, 'Ringkasan Klinis')
  assert.ok(longDeep.topic.length <= 200)
  assert.ok(longDeep.notes && longDeep.notes.includes('vasopresor'))

  assert.equal(isLongMuseReply('Balasan singkat.'), false)
  assert.equal(isLongMuseReply('Baris\n'.repeat(32)), true)
})
