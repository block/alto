import type { ComponentType, ReactNode } from 'react'
import type { Options as ReactMarkdownOptions } from 'react-markdown'

export interface MarkdownCodeBlockProps {
  code: string
  language?: string
  label?: string
  headerActions?: ReactNode
  wrap?: boolean
}

export interface MarkdownCodeBlockRenderer {
  id: string
  component: ComponentType<MarkdownCodeBlockProps>
  /** Lowercase fenced-code languages handled by this renderer. Omit to match every language. */
  languages?: readonly string[]
  priority?: number
}

export interface MarkdownCodeBlockRegistration {
  dispose(): Promise<void>
}

export interface MarkdownMathProps {
  formula: string
  display: boolean
}

export interface MarkdownMathRenderer {
  id: string
  component: ComponentType<MarkdownMathProps>
  remarkPlugins: NonNullable<ReactMarkdownOptions['remarkPlugins']>
  preprocess?: (source: string) => string
  priority?: number
}

export interface MarkdownMathRegistration {
  dispose(): Promise<void>
}

export interface MarkdownFileLinkDetails {
  label: string
  path: string
  purpose?: string
  line?: number
  endLine?: number
  column?: number
}

export interface MarkdownFileLinkHandler {
  id: string
  /** Lowercase filename extensions, including the leading dot. */
  extensions?: readonly string[]
  /** Handles extensionless or otherwise feature-specific filenames. */
  matches?: (filePath: string) => boolean
  priority?: number
  /** Return false to let the next matching handler open the link. */
  open(details: MarkdownFileLinkDetails, origin: HTMLElement): void | boolean
}

export interface MarkdownFileLinkRegistration {
  dispose(): Promise<void>
}

export interface MarkdownLinkDetails {
  href: string
  text?: string
  children: ReactNode
  className?: string
  hasInlineCode: boolean
}

export interface MarkdownLinkPresentation {
  /** Replaces the link body when provided (for example, a compact label for bare URLs). */
  label?: ReactNode
  /** Optional leading icon rendered inside the smart link. */
  icon?: ReactNode
  /** Hover/focus tooltip preview text. Defaults to href; pass false to suppress. */
  preview?: string | false
  /** Additional CSS class names appended alongside `smart-link`. */
  className?: string
  /** Optional native title attribute. */
  title?: string
}

export interface MarkdownLinkHandler {
  id: string
  /**
   * Lowercase custom URL schemes without a trailing colon (for example `['obsidian']`).
   * Enables autolinking bare `<scheme>://...` URLs in Markdown text and preserving
   * matching `href` values past `react-markdown`'s default URL sanitizer.
   */
  schemes?: readonly string[]
  /** Return true when this handler recognizes the URL. */
  matches(href: string): boolean
  priority?: number
  /** Optional custom presentation rendered inside Alto's standard Markdown link wrapper. */
  present?(details: MarkdownLinkDetails): MarkdownLinkPresentation | undefined
  /**
   * Handle an unmodified primary click on a matching link.
   * Return false to let the next matching handler or default anchor behavior run.
   */
  open?(details: { href: string; text?: string }, origin: HTMLElement): void | boolean
}

export interface MarkdownLinkRegistration {
  dispose(): Promise<void>
}

export interface ClientMarkdownSnapshot {
  revision: number
  codeBlocks: readonly MarkdownCodeBlockRenderer[]
  fileLinks: readonly MarkdownFileLinkHandler[]
  links: readonly MarkdownLinkHandler[]
  math?: MarkdownMathRenderer
}

export function normalizeMarkdownLanguage(language: string | undefined): string {
  return language?.trim().toLocaleLowerCase() ?? ''
}

export function resolveMarkdownCodeBlock(
  renderers: readonly MarkdownCodeBlockRenderer[],
  language: string | undefined,
): MarkdownCodeBlockRenderer | undefined {
  const normalized = normalizeMarkdownLanguage(language)
  return renderers.find((renderer) => (
    !renderer.languages?.length
    || renderer.languages.some((candidate) => normalizeMarkdownLanguage(candidate) === normalized)
  ))
}

export function resolveMarkdownFileLink(
  handlers: readonly MarkdownFileLinkHandler[],
  filePath: string,
): MarkdownFileLinkHandler | undefined {
  const normalized = filePath.trim().toLocaleLowerCase()
  return handlers.find((handler) => (
    handler.matches?.(filePath) === true
    || handler.extensions?.some((extension) => (
      normalized.endsWith(extension.trim().toLocaleLowerCase())
    )) === true
  ))
}

/** Resolve at click time: an editor can open or close after a link renders. */
export function openMarkdownFileLink(
  handlers: readonly MarkdownFileLinkHandler[],
  details: MarkdownFileLinkDetails,
  origin: HTMLElement,
): boolean {
  for (const handler of handlers) {
    if (resolveMarkdownFileLink([handler], details.path) && handler.open(details, origin) !== false) return true
  }
  return false
}

const FORBIDDEN_LINK_SCHEMES = new Set(['javascript', 'vbscript', 'data'])
const LINK_SCHEME_NAME = /^[a-z][a-z\d+.-]*$/u

export function normalizeMarkdownLinkScheme(scheme: string): string | undefined {
  const normalized = scheme.trim().replace(/:$/u, '').toLowerCase()
  if (!normalized || !LINK_SCHEME_NAME.test(normalized) || FORBIDDEN_LINK_SCHEMES.has(normalized)) {
    return undefined
  }
  return normalized
}

export function markdownLinkScheme(href: string): string | undefined {
  const match = /^([a-zA-Z][a-zA-Z\d+.-]*):/u.exec(href.trim())
  if (!match?.[1]) return undefined
  const scheme = match[1].toLowerCase()
  return FORBIDDEN_LINK_SCHEMES.has(scheme) ? undefined : scheme
}

export function markdownLinkSchemes(handlers: readonly MarkdownLinkHandler[]): readonly string[] {
  const schemes = new Set<string>()
  for (const handler of handlers) {
    for (const scheme of handler.schemes ?? []) {
      const normalized = normalizeMarkdownLinkScheme(scheme)
      if (normalized) schemes.add(normalized)
    }
  }
  return [...schemes]
}

function linkHandlerMatches(handler: MarkdownLinkHandler, trimmedHref: string, scheme: string): boolean {
  if (handler.schemes?.length) {
    const allowed = handler.schemes.some((candidate) => normalizeMarkdownLinkScheme(candidate) === scheme)
    if (!allowed) return false
  }
  return handler.matches(trimmedHref)
}

export function resolveMarkdownLink(
  handlers: readonly MarkdownLinkHandler[],
  href: string,
): MarkdownLinkHandler | undefined {
  const trimmed = href.trim()
  if (!trimmed) return undefined
  const scheme = markdownLinkScheme(trimmed)
  if (!scheme) return undefined
  return handlers.find((handler) => linkHandlerMatches(handler, trimmed, scheme))
}

export function openMarkdownLink(
  handlers: readonly MarkdownLinkHandler[],
  details: { href: string; text?: string },
  origin: HTMLElement,
): boolean {
  const trimmed = details.href.trim()
  if (!trimmed) return false
  const scheme = markdownLinkScheme(trimmed)
  if (!scheme) return false
  for (const handler of handlers) {
    if (!linkHandlerMatches(handler, trimmed, scheme)) continue
    if (handler.open && handler.open({ ...details, href: trimmed }, origin) !== false) return true
  }
  return false
}

export interface ClientMarkdownService {
  subscribe(listener: () => void): () => void
  snapshot(): ClientMarkdownSnapshot
  registerCodeBlock(
    owner: import('cordis').Context,
    renderer: MarkdownCodeBlockRenderer,
  ): MarkdownCodeBlockRegistration
  registerMath(
    owner: import('cordis').Context,
    renderer: MarkdownMathRenderer,
  ): MarkdownMathRegistration
  registerFileLink(
    owner: import('cordis').Context,
    handler: MarkdownFileLinkHandler,
  ): MarkdownFileLinkRegistration
  registerLink(
    owner: import('cordis').Context,
    handler: MarkdownLinkHandler,
  ): MarkdownLinkRegistration
}

declare module 'cordis' {
  interface Context {
    clientMarkdown: ClientMarkdownService
  }
}
