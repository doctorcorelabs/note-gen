import { Store } from '@tauri-apps/plugin-store'
import { v4 as uuidv4 } from 'uuid'
import { create } from 'zustand'
import {
  normalizeSshHostsList,
  validateSshHostInput,
  type SshHostInput,
  type SshHostProfile,
} from '@/lib/ssh-validation'

const SSH_HOSTS_STORE_FILE = 'ssh-hosts.json'
const SSH_HOSTS_KEY = 'hosts'

interface SshHostsState {
  hosts: SshHostProfile[]
  loaded: boolean
  loadHosts: () => Promise<void>
  addHost: (input: SshHostInput) => Promise<SshHostProfile>
  updateHost: (id: string, input: SshHostInput) => Promise<SshHostProfile>
  removeHost: (id: string) => Promise<void>
}

async function persistHosts(hosts: SshHostProfile[]): Promise<void> {
  const store = await Store.load(SSH_HOSTS_STORE_FILE)
  await store.set(SSH_HOSTS_KEY, hosts)
  await store.save()
}

export const useSshHostsStore = create<SshHostsState>((set, get) => ({
  hosts: [],
  loaded: false,

  loadHosts: async () => {
    try {
      const store = await Store.load(SSH_HOSTS_STORE_FILE)
      const stored = await store.get<unknown>(SSH_HOSTS_KEY)
      const hosts = normalizeSshHostsList(stored)
      set({ hosts, loaded: true })
    } catch (error) {
      console.error('Failed to load ssh-hosts.json:', error)
      set({ hosts: [], loaded: true })
    }
  },

  addHost: async (input) => {
    const validated = validateSshHostInput(input)
    if (!validated.valid || !validated.normalized) {
      throw new Error(validated.error || 'Konfigurasi host SSH tidak valid')
    }
    const created: SshHostProfile = {
      id: uuidv4(),
      ...validated.normalized,
    }
    const nextHosts = [...get().hosts, created]
    await persistHosts(nextHosts)
    set({ hosts: nextHosts, loaded: true })
    return created
  },

  updateHost: async (id, input) => {
    const validated = validateSshHostInput(input)
    if (!validated.valid || !validated.normalized) {
      throw new Error(validated.error || 'Konfigurasi host SSH tidak valid')
    }
    const existing = get().hosts.find((item) => item.id === id)
    if (!existing) {
      throw new Error('Profil host SSH tidak ditemukan')
    }
    const updated: SshHostProfile = {
      id,
      ...validated.normalized,
    }
    const nextHosts = get().hosts.map((item) => (item.id === id ? updated : item))
    await persistHosts(nextHosts)
    set({ hosts: nextHosts })
    return updated
  },

  removeHost: async (id) => {
    const nextHosts = get().hosts.filter((item) => item.id !== id)
    await persistHosts(nextHosts)
    set({ hosts: nextHosts })
  },
}))
