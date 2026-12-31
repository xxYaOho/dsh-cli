import {
  indexedColor,
  parseColor,
  styleText,
  type Color,
  type EditorTheme,
  type MarkdownTheme,
  type SelectListTheme,
  type TerminalColorMode,
  type TextAttributes,
} from '@earendil-works/pi-tui'

export type { EditorTheme, MarkdownTheme, SelectListTheme } from '@earendil-works/pi-tui'

export type ThemeColorInput = number | string

export interface SemanticStyleOptions extends TextAttributes {
  color?: ThemeColorInput
  bg?: ThemeColorInput
  mode?: TerminalColorMode
}

function toColor(input: ThemeColorInput): Color {
  if (typeof input === 'number') {
    if (!Number.isInteger(input) || input < 0 || input > 255) {
      throw new Error(`Invalid indexed color: ${input}`)
    }
    return indexedColor(input)
  }
  if (!input.startsWith('#')) {
    throw new Error(`Theme color strings must be hex (#rrggbb), got: ${input}`)
  }
  return parseColor(input)
}

export function paint(text: string, options: SemanticStyleOptions = {}): string {
  const { color, bg, mode, ...attrs } = options
  return styleText(
    text,
    {
      ...attrs,
      ...(color !== undefined ? { fg: toColor(color) } : {}),
      ...(bg !== undefined ? { bg: toColor(bg) } : {}),
    },
    mode ?? '256color',
  )
}

export function paintTruecolor(text: string, options: Omit<SemanticStyleOptions, 'mode'> = {}): string {
  return paint(text, { ...options, mode: 'truecolor' })
}

export const BRAND_PRIMARY_HEX = '#3377ff'
export const BRAND_BLUE_HEX = BRAND_PRIMARY_HEX
export const BRAND_CYAN_HEX = '#58a6ff'
export const EFFORT_MAX_HEX = '#c084fc'
export const PLAN_PURPLE_HEX = EFFORT_MAX_HEX
export const AUTO_AMBER_HEX = '#f0b429'
export const WHITE_HEX = '#ffffff'

export type AppAppearance = 'dark' | 'light'

// Akira magenta tokens for the `!` shell input frame, tuned separately for
// dark and light terminal surfaces so the full border stays legible.
export const akiraMagenta: Record<
  AppAppearance,
  { border: string; titleFg: string; titleBg: string }
> = {
  dark: { border: '#ff2e88', titleFg: '#1b0b14', titleBg: '#ff2e88' },
  light: { border: '#c9186e', titleFg: '#ffffff', titleBg: '#c9186e' },
}

export interface RgbColor {
  r: number
  g: number
  b: number
}

export interface TerminalSurfaceColors {
  background?: RgbColor
  foreground?: RgbColor
}

const DEFAULT_SURFACE_COLORS: Record<AppAppearance, { background: RgbColor; foreground: RgbColor }> = {
  dark: {
    background: { r: 30, g: 31, b: 34 },
    foreground: { r: 230, g: 230, b: 230 },
  },
  light: {
    background: { r: 251, g: 246, b: 238 },
    foreground: { r: 43, g: 42, b: 39 },
  },
}

/** Alpha ratio for mixing terminal foreground into terminal background for neutral selection highlights. */
export const DRAWER_SELECTION_BLEND_ALPHA = 0.11

/** Alpha ratio for subtle neutral band behind user messages in the main transcript. */
export const USER_MESSAGE_BG_BLEND_ALPHA = 0.045

/** Appearance-tuned brand blue foreground for user messages so both light and dark surfaces stay crisp. */
export const USER_MESSAGE_FG_HEX: Record<AppAppearance, string> = {
  light: '#1b52c4',
  dark: '#6ea4ff',
}

export function blendRgb(base: RgbColor, overlay: RgbColor, alpha: number): RgbColor {
  const t = Math.max(0, Math.min(1, alpha))
  return {
    r: Math.round(base.r * (1 - t) + overlay.r * t),
    g: Math.round(base.g * (1 - t) + overlay.g * t),
    b: Math.round(base.b * (1 - t) + overlay.b * t),
  }
}

export function drawerSelectionBgRgb(
  appearance: AppAppearance,
  surface?: TerminalSurfaceColors,
): RgbColor {
  const fallback = DEFAULT_SURFACE_COLORS[appearance]
  const bg = surface?.background ?? fallback.background
  const fg = surface?.foreground ?? fallback.foreground
  return blendRgb(bg, fg, DRAWER_SELECTION_BLEND_ALPHA)
}

export function drawerSelectionBgAnsi(
  appearance: AppAppearance,
  surface?: TerminalSurfaceColors,
): string {
  const { r, g, b } = drawerSelectionBgRgb(appearance, surface)
  return `\x1b[48;2;${r};${g};${b}m`
}

export function userMessageBgRgb(
  appearance: AppAppearance,
  surface?: TerminalSurfaceColors,
): RgbColor {
  const fallback = DEFAULT_SURFACE_COLORS[appearance]
  const bg = surface?.background ?? fallback.background
  const fg = surface?.foreground ?? fallback.foreground
  return blendRgb(bg, fg, USER_MESSAGE_BG_BLEND_ALPHA)
}

export function userMessageBgAnsi(
  appearance: AppAppearance,
  surface?: TerminalSurfaceColors,
): string {
  const { r, g, b } = userMessageBgRgb(appearance, surface)
  return `\x1b[48;2;${r};${g};${b}m`
}

export function userMessageFgAnsi(appearance: AppAppearance): string {
  const hex = USER_MESSAGE_FG_HEX[appearance]
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `\x1b[38;2;${r};${g};${b}m`
}

const SGR_RESET = '\x1b[0m'

// Keep a row highlight background alive across segment resets inside a rendered line.
export function paintRowBackground(line: string, bgAnsi: string): string {
  const withBg = line.split(SGR_RESET).join(`${SGR_RESET}${bgAnsi}`)
  return `${bgAnsi}${withBg}${SGR_RESET}`
}

export function linearizeSrgbChannel(channel255: number): number {
  const s = channel255 / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

export function srgbRelativeLuminance(color: RgbColor): number {
  return (
    0.2126 * linearizeSrgbChannel(color.r) +
    0.7152 * linearizeSrgbChannel(color.g) +
    0.0722 * linearizeSrgbChannel(color.b)
  )
}

export function inferAppearanceFromBackground(
  background: RgbColor | undefined,
): AppAppearance | undefined {
  if (!background) return undefined
  return srgbRelativeLuminance(background) > 0.5 ? 'light' : 'dark'
}

export const semantic = {
  primary: (s: string) => paintTruecolor(s, { color: BRAND_PRIMARY_HEX }),
  primaryBold: (s: string) => paintTruecolor(s, { color: BRAND_PRIMARY_HEX, bold: true }),
  accent: (s: string) => paint(s, { color: 6 }),
  accentBold: (s: string) => paint(s, { color: 6, bold: true }),
  info: (s: string) => paint(s, { color: 4 }),
  success: (s: string) => paint(s, { color: 2 }),
  warning: (s: string) => paint(s, { color: 3 }),
  error: (s: string) => paint(s, { color: 1 }),
  muted: (s: string) => paint(s, { color: 8 }),
  bold: (s: string) => paint(s, { bold: true }),
  cyanHex: (s: string) => paint(s, { color: BRAND_CYAN_HEX }),
  userPrefix: (s: string) => paintTruecolor(s, { color: BRAND_PRIMARY_HEX, bold: true }),
  processMuted: (s: string) => paint(s, { color: 8 }),
}

export const markdownTheme: MarkdownTheme = {
  heading: (s) => paint(s, { color: 6, bold: true }),
  link: (s) => paint(s, { color: 4, underline: true }),
  linkUrl: (s) => paint(s, { color: 8 }),
  code: (s) => paint(s, { color: 3 }),
  codeBlock: (s) => s,
  codeBlockBorder: (s) => paint(s, { color: 8 }),
  quote: (s) => paint(s, { color: 8 }),
  quoteBorder: (s) => paint(s, { color: 2 }),
  hr: (s) => paint(s, { color: 8 }),
  listBullet: (s) => paint(s, { color: 6 }),
  bold: (s) => paint(s, { bold: true }),
  italic: (s) => paint(s, { italic: true }),
  strikethrough: (s) => paint(s, { strikethrough: true }),
  underline: (s) => paint(s, { underline: true }),
}

export const selectListTheme: SelectListTheme = {
  selectedPrefix: (s) => paint(s, { color: 6 }),
  selectedText: (s) => paint(s, { color: 6, bold: true }),
  description: (s) => paint(s, { color: 8 }),
  scrollInfo: (s) => paint(s, { color: 8 }),
  noMatch: (s) => paint(s, { color: 8 }),
}

export const editorTheme: EditorTheme = {
  borderColor: (s) => paint(s, { color: 8 }),
  selectList: selectListTheme,
}
