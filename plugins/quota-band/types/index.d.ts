/** One provider's meters, parsed from quota-meters' output. */
export type Meter = { label: string; percent: number; isStale: boolean }
export type Provider = { name: string; meters: Meter[]; ageMin?: number; takenAt?: number }
export type Quota = {
  providers: Provider[]
  takenAt: number
  text?: string
  jobs?: string
  refreshError?: string
  refreshFailed?: boolean
  updateNotice?: string
} | null

declare module 'claude-code' {
  interface PluginState {
    'quota-band': { quota: Quota; isHidden: boolean }
  }
}
