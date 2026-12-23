import { LONG_THRESHOLD_S } from './annotation'
import { SHOW_AFTER_S } from './render'

export type Display = 'pane' | 'band' | 'statusline'

export const DISPLAYS: readonly Display[] = ['statusline', 'pane', 'band']
export const DEFAULT_DISPLAY: Display = 'statusline'

/**
 * The plugin's settings, from `userConfig`.
 */
export type Settings = { display: Display; showAfterS: number; longS: number; isEnforced: boolean; isShortSkipped: boolean }

function seconds(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * The settings from the values `register` is given, a missing or bad one at its default.
 */
export function settingsOf(options: Readonly<Record<string, unknown>>): Settings {
  const display = DISPLAYS.find(one => one === options['display']) ?? DEFAULT_DISPLAY

  return {
    display,
    showAfterS: seconds(options['showAfterSeconds'], SHOW_AFTER_S),
    longS: seconds(options['monitorAfterSeconds'], LONG_THRESHOLD_S),
    isEnforced: options['enforce'] !== false,
    isShortSkipped: options['skipShortEstimates'] === true,
  }
}
