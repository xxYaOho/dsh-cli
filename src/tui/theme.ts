import {
  indexedColor,
  parseColor,
  styleText,
  type Color,
  type EditorTheme,
  type MarkdownTheme,
  type SelectListTheme,
  type TerminalColorMode,
  visibleWidth,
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

export function paintUserBand(line: string, width: number): string {
  const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1))
  return visibleWidth(line) > w ? line : line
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
