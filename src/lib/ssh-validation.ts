export interface SshHostProfile {
  id: string
  name: string
  host: string
  port: number
  user: string
  identityFile?: string
  jumpHost?: string
}

export interface SshHostInput {
  name: string
  host: string
  port: number | string
  user: string
  identityFile?: string
  jumpHost?: string
}

export interface SshValidationResult {
  valid: boolean
  error?: string
  normalized?: Omit<SshHostProfile, 'id'>
}

const HOST_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
const USER_PATTERN = /^[A-Za-z0-9._-]+$/

export function validateSshHostValue(raw: string): string | null {
  const host = raw.trim()
  if (!host) return 'Host SSH wajib diisi'
  if (host.length > 253) return 'Host SSH terlalu panjang (maksimal 253 karakter)'
  if (host.startsWith('-')) return 'Host SSH tidak boleh diawali hyphen (-)'
  if (host.includes(':') || host.includes('[') || host.includes(']')) {
    return 'Alamat IPv6 dengan titik dua atau kurung siku belum didukung di v1'
  }
  if (/[\s\u0000-\u001f\u007f]/.test(host)) {
    return 'Host SSH tidak boleh mengandung spasi atau karakter kontrol'
  }
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return 'Format host SSH tidak valid'
  }
  const labels = host.split('.')
  if (!labels.every((label) => HOST_LABEL_PATTERN.test(label))) {
    return 'Host SSH hanya boleh berisi huruf ASCII, angka, titik, dan hyphen'
  }
  return null
}

export function validateSshUserValue(raw: string): string | null {
  const user = raw.trim()
  if (!user) return 'User SSH wajib diisi'
  if (user.length > 64) return 'User SSH terlalu panjang (maksimal 64 karakter)'
  if (user.startsWith('-')) return 'User SSH tidak boleh diawali hyphen (-)'
  if (/[\s\u0000-\u001f\u007f]/.test(user)) {
    return 'User SSH tidak boleh mengandung spasi atau karakter kontrol'
  }
  if (!USER_PATTERN.test(user)) {
    return 'User SSH hanya boleh berisi huruf ASCII, angka, underscore, titik, dan hyphen'
  }
  return null
}

export function validateSshJumpHostValue(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  if (value.startsWith('-')) return 'Jump host tidak boleh diawali hyphen (-)'
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    return 'Jump host tidak boleh mengandung spasi atau karakter kontrol'
  }
  const atIndex = value.indexOf('@')
  if (atIndex >= 0) {
    const userPart = value.slice(0, atIndex)
    const hostPart = value.slice(atIndex + 1)
    if (hostPart.includes('@')) return 'Format jump host tidak valid'
    const userErr = validateSshUserValue(userPart)
    if (userErr) return `Jump host user tidak valid: ${userErr}`
    const hostErr = validateSshHostValue(hostPart)
    if (hostErr) return `Jump host tidak valid: ${hostErr}`
    return null
  }
  const hostErr = validateSshHostValue(value)
  return hostErr ? `Jump host tidak valid: ${hostErr}` : null
}

export function validateSshHostInput(input: SshHostInput): SshValidationResult {
  const name = input.name.trim()
  if (!name) {
    return { valid: false, error: 'Nama profil host wajib diisi' }
  }

  const host = input.host.trim()
  const hostErr = validateSshHostValue(host)
  if (hostErr) {
    return { valid: false, error: hostErr }
  }

  const parsedPort = typeof input.port === 'number' ? input.port : Number(String(input.port).trim())
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    return { valid: false, error: 'Port SSH harus berupa angka 1 sampai 65535' }
  }

  const user = input.user.trim()
  const userErr = validateSshUserValue(user)
  if (userErr) {
    return { valid: false, error: userErr }
  }

  const identityFile = input.identityFile?.trim() || undefined
  if (identityFile) {
    if (identityFile.startsWith('-')) {
      return { valid: false, error: 'Path identity file tidak boleh diawali hyphen (-)' }
    }
    if (/[\u0000-\u001f\u007f]/.test(identityFile)) {
      return { valid: false, error: 'Path identity file mengandung karakter kontrol tidak valid' }
    }
  }

  const jumpHost = input.jumpHost?.trim() || undefined
  if (jumpHost) {
    const jumpErr = validateSshJumpHostValue(jumpHost)
    if (jumpErr) {
      return { valid: false, error: jumpErr }
    }
  }

  return {
    valid: true,
    normalized: {
      name,
      host,
      port: parsedPort,
      user,
      identityFile,
      jumpHost,
    },
  }
}

export function normalizeSshHostsList(raw: unknown): SshHostProfile[] {
  if (!Array.isArray(raw)) return []
  const result: SshHostProfile[] = []
  const seenIds = new Set<string>()

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : ''
    if (!id || seenIds.has(id)) continue
    const validated = validateSshHostInput({
      name: typeof record.name === 'string' ? record.name : '',
      host: typeof record.host === 'string' ? record.host : '',
      port: typeof record.port === 'number' ? record.port : 22,
      user: typeof record.user === 'string' ? record.user : '',
      identityFile: typeof record.identityFile === 'string' ? record.identityFile : undefined,
      jumpHost: typeof record.jumpHost === 'string' ? record.jumpHost : undefined,
    })
    if (!validated.valid || !validated.normalized) continue
    seenIds.add(id)
    result.push({
      id,
      ...validated.normalized,
    })
  }

  return result
}
