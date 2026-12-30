export type Locale = 'ru' | 'en'
export type Theme = 'dark' | 'light'

const LOCALE_KEY = 'mediachat-locale'
const THEME_KEY = 'mediachat-theme'

export function loadLocale(): Locale {
  try {
    const saved = localStorage.getItem(LOCALE_KEY)
    if (saved === 'en' || saved === 'ru') return saved
  } catch {}
  return 'ru'
}

export function saveLocale(locale: Locale) {
  try { localStorage.setItem(LOCALE_KEY, locale) } catch {}
}

export function loadTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {}
  return 'dark'
}

export function saveTheme(theme: Theme) {
  try { localStorage.setItem(THEME_KEY, theme) } catch {}
}

export function formatLocaleDate(iso: string, locale: Locale, options?: Intl.DateTimeFormatOptions): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(locale === 'en' ? 'en-US' : 'ru-RU', options ?? { dateStyle: 'medium', timeStyle: 'short' })
}

export function formatLocaleTime(iso: string, locale: Locale, options?: Intl.DateTimeFormatOptions): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString(locale === 'en' ? 'en-US' : 'ru-RU', options ?? { hour: '2-digit', minute: '2-digit' })
}

export function intlLocale(locale: Locale): string {
  return locale === 'en' ? 'en-US' : 'ru-RU'
}
