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

// Drawer surface tokens: a subtle shift from the common terminal background in both
// schemes, so the overlay reads as a layer without fighting the terminal palette.
export const drawerBg: Record<AppAppearance, string> = {
  dark: '#23272e',
  light: '#e9edf2',
}

// Drawer header tokens: muted keycap and count badge that sit on the drawer surface
// with enough contrast in both schemes.
export const drawerHeaderTones: Record<
  AppAppearance,
  { keycapBg: string; keycapFg: string; badgeBg: string; badgeFg: string }
> = {
  dark: { keycapBg: '#303743', keycapFg: '#b8c1ce', badgeBg: '#283d66', badgeFg: '#a9c6ff' },
  light: { keycapBg: '#d5dce6', keycapFg: '#4a5666', badgeBg: '#cfe0ff', badgeFg: '#1a56db' },
}

export function drawerBackgroundAnsi(appearance: AppAppearance): string {
  const hex = drawerBg[appearance]
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `\x1b[48;2;${r};${g};${b}m`
}

const SGR_RESET = '\x1b[0m'

// Keep the drawer background alive across segment resets inside a rendered line.
export function paintDrawerBackground(line: string, bgAnsi: string): string {
  const withBg = line.split(SGR_RESET).join(`${SGR_RESET}${bgAnsi}`)
  return `${bgAnsi}${withBg}${SGR_RESET}`
}

export function inferAppearanceFromBackground(
  background: { r: number; g: number; b: number } | undefined,
): AppAppearance | undefined {
  if (!background) return undefined
  const channel = (value: number): number => {
    const s = value / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  const luminance = 0.2126 * channel(background.r) + 0.7152 * channel(background.g) + 0.0722 * channel(background.b)
  return luminance > 0.5 ? 'light' : 'dark'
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
  cyanHex: (s: string) => paint(s, { color: '#58a6ff' }),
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
