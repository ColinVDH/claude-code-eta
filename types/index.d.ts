/**
 * One command, as a display draws it. Times are milliseconds since the epoch.
 * `ended` is set on a finished command while its row stays a moment; `ended`
 * as its outcome is an end that gave no exit code.
 */
export type Row = {
  id: string
  title: string | null
  startedAt: number
  agentId?: string
  // the estimate in seconds
  estimateS: number
  // the monitor's last figure, if it had one, and how much of the command that says is done
  reading: { count?: { done: number; total: number; isPercent?: true }; fraction?: number; at: number } | null
  ended?: { at: number; outcome: Outcome }
}

export type Outcome = 'done' | 'failed' | 'stopped' | 'ended'

/**
 * The commands to draw as of `at`.
 */
export type DisplayFrame = { at: number; rows: Row[] }

declare module 'claude-code' {
  interface PluginState {
    eta: {
      display: DisplayFrame
      isPaneDismissed: boolean
      // the hooks module's own record of the commands it follows, kept across a reload
      running: unknown
    }
  }
}
