// Theme preference: "light" (default), "dark", or "system" (follow the OS).
// One store shared by Settings and the sidebar toggle so both stay in sync.
// `web/index.html` applies the stored value before first paint; keep the
// storage key and the theme-color values in step with it.

import { useSyncExternalStore } from "react";

export type ThemePref = "light" | "dark" | "system";
export type Theme = "light" | "dark";

const KEY = "corral-theme";
const EVENT = "corral-theme-change";
/** Canvas colours, used for the browser chrome (`<meta name="theme-color">`). */
const THEME_COLOR: Record<Theme, string> = { light: "#f4ebe0", dark: "#0e1013" };

const darkQuery = typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function parse(value: string | null): ThemePref {
  return value === "dark" || value === "system" ? value : "light";
}

export function themePref(): ThemePref {
  try {
    return parse(localStorage.getItem(KEY));
  } catch {
    return parse(document.documentElement.dataset.theme ?? null);
  }
}

export function resolvedTheme(pref: ThemePref = themePref()): Theme {
  if (pref === "system") return darkQuery?.matches ? "dark" : "light";
  return pref;
}

function apply(pref: ThemePref): void {
  document.documentElement.dataset.theme = pref;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLOR[resolvedTheme(pref)];
}

export function setThemePref(pref: ThemePref): void {
  try {
    // Persist "system" too: a missing preference means the light default.
    localStorage.setItem(KEY, pref);
  } catch {
    /* blocked storage: still apply for this page */
  }
  apply(pref);
  window.dispatchEvent(new Event(EVENT));
}

/** One click flips what the user sees, whatever the preference was. */
export function toggleTheme(): void {
  setThemePref(resolvedTheme() === "dark" ? "light" : "dark");
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEY) return;
    apply(themePref());
    onChange();
  };
  const onSystem = () => {
    apply(themePref());
    onChange();
  };
  window.addEventListener(EVENT, onChange);
  window.addEventListener("storage", onStorage);
  darkQuery?.addEventListener("change", onSystem);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener("storage", onStorage);
    darkQuery?.removeEventListener("change", onSystem);
  };
}

/** Preference and the theme it resolves to, re-rendered on any change. */
export function useTheme(): { pref: ThemePref; theme: Theme } {
  const pref = useSyncExternalStore(subscribe, themePref);
  const theme = useSyncExternalStore(subscribe, () => resolvedTheme(themePref()));
  return { pref, theme };
}

/** Called once at boot: the inline script already set the attribute. */
export function initTheme(): void {
  apply(themePref());
}
