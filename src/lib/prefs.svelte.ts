// The viewer's preferences, kept in this browser only. 'system' (Default) means no choice stored:
// the language and theme then start from Dashboard's default, and without one the language follows
// the browser's, the theme the device's.

import { readConfig } from '../../vendor/ewo/elements/config-client.js';
import { themeFor } from './defaults';

export type LanguagePref = 'system' | 'de' | 'en';
export type ThemePref = 'system' | 'light' | 'dark';

const KEY = 'verso:settings';
const LANGUAGES: LanguagePref[] = ['system', 'de', 'en'];
const THEMES: ThemePref[] = ['system', 'light', 'dark'];
/** The tokens' page colours (--ewo-bg), for the status bar of an installed app. */
const THEME_COLOR = { light: '#f5f4f1', dark: '#09090b' };

type Stored = { language?: unknown; theme?: unknown };

function load(): Stored {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

const dark = matchMedia('(prefers-color-scheme: dark)');

/** The pick, with Default standing for Dashboard's theme: light, dark, or `system`. */
const chosen = (theme: ThemePref): ThemePref => themeFor(theme, readConfig().theme);

/** The colours a preference shows right now. */
export function resolveTheme(theme: ThemePref): 'light' | 'dark' {
  const picked = chosen(theme);
  return picked === 'system' ? (dark.matches ? 'dark' : 'light') : picked;
}

/**
 * Pins the theme through the tokens' contract (`:root[data-theme]`), or lets the device decide,
 * and keeps theme-color in step. public/boot.js does the same before first paint.
 */
export function applyTheme(theme: ThemePref) {
  const root = document.documentElement;
  const picked = chosen(theme);
  if (picked === 'system') delete root.dataset.theme;
  else root.dataset.theme = picked;
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const scheme = meta.media.includes('light') ? 'light' : 'dark';
    meta.content = THEME_COLOR[picked === 'system' ? scheme : picked];
  }
}

class Prefs {
  language = $state<LanguagePref>(LANGUAGES.find((l) => l === load().language) ?? 'system');
  theme = $state<ThemePref>(THEMES.find((t) => t === load().theme) ?? 'system');

  setLanguage(language: LanguagePref) {
    this.language = language;
    this.#save('language', language);
  }

  setTheme(theme: ThemePref) {
    this.theme = theme;
    applyTheme(theme);
    this.#save('theme', theme);
  }

  /** Another tab changed something: this one shows it, too. */
  follow() {
    const stored = load();
    this.language = LANGUAGES.find((l) => l === stored.language) ?? 'system';
    this.theme = THEMES.find((t) => t === stored.theme) ?? 'system';
    applyTheme(this.theme);
  }

  #save(key: 'language' | 'theme', value: string) {
    try {
      const stored = load();
      if (value === 'system') delete stored[key];
      else stored[key] = value;
      localStorage.setItem(KEY, JSON.stringify(stored));
    } catch {}
  }
}

export const prefs = new Prefs();
addEventListener('storage', (event) => event.key === KEY && prefs.follow());
