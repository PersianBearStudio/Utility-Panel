'use client'

/**
 * Minimal, dependency-free internationalization.
 *
 *  - Two locales: English ('en') and Persian ('fa'), flat type-checked
 *    dictionaries in ./en.ts and ./fa.ts (the fa dictionary is typed as
 *    Messages, so the build fails if a translation is missing).
 *  - t('key', { param }) interpolates {param} placeholders.
 *  - The active language persists in localStorage ('panel-lang') and is
 *    applied to <html lang> + <html dir> so the whole layout flips to RTL
 *    for Persian. Tailwind logical classes (ms-/me-/ps-/pe-/text-start/...)
 *    follow the dir attribute automatically.
 *  - Language switching is pure UI state: no navigation, no reload, no
 *    effect on auth/session/section state.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { en, type Messages } from './en'
import { fa } from './fa'

export type Lang = 'en' | 'fa'

const DICTS: Record<Lang, Messages> = { en, fa }
const STORAGE_KEY = 'panel-lang'

function detectInitialLang(): Lang {
  if (typeof window === 'undefined') return 'en'
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY)
    if (saved === 'en' || saved === 'fa') return saved
    // no saved preference: follow the browser
    const nav = window.navigator.language?.toLowerCase() ?? 'en'
    return nav.startsWith('fa') ? 'fa' : 'en'
  } catch {
    return 'en'
  }
}

export type I18n = {
  lang: Lang
  dir: 'ltr' | 'rtl'
  isRTL: boolean
  /** Translate a key, interpolating {param} placeholders. */
  t: (key: keyof Messages, params?: Record<string, string | number>) => string
  setLang: (lang: Lang) => void
}

const I18nContext = createContext<I18n | null>(null)

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<Lang>(detectInitialLang)

  const setLang = useCallback((next: Lang) => {
    setLangState(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      /* private mode etc. */
    }
  }, [])

  // apply lang + dir to the root element (also fixes screen-reader direction)
  useEffect(() => {
    document.documentElement.lang = lang
    document.documentElement.dir = lang === 'fa' ? 'rtl' : 'ltr'
  }, [lang])

  const t = useCallback(
    (key: keyof Messages, params?: Record<string, string | number>) => {
      let msg: string = (DICTS[lang]?.[key] ?? en[key] ?? String(key)) as string
      if (params) {
        for (const [name, value] of Object.entries(params)) {
          msg = msg.split(`{${name}}`).join(String(value))
        }
      }
      return msg
    },
    [lang],
  )

  const value = useMemo<I18n>(
    () => ({ lang, dir: lang === 'fa' ? 'rtl' : 'ltr', isRTL: lang === 'fa', t, setLang }),
    [lang, t, setLang],
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18n {
  const ctx = useContext(I18nContext)
  if (!ctx) throw new Error('useI18n must be used inside <I18nProvider>')
  return ctx
}

/**
 * Localize a raw server error string for display. Server routes return
 * English strings; the most common operational errors are mapped to
 * translated messages here. Anything technical/unmatched is returned as-is
 * (it usually contains precise recovery guidance that should not be
 * guessed at). Used by toasts across the app.
 */
export function localizeApiError(message: string, i18n: I18n): string {
  const m = String(message ?? '')
  const { t } = i18n
  if (i18n.lang === 'en') return m
  if (/failed to fetch|networkerror|load failed/i.test(m)) return t('errors.network')
  if (m.includes('Invalid request body.')) return m // technical
  return m
}
