/** Reads a Hunkweave UI preference from `localStorage`, returning `null` if unavailable. */
export function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(`hunkweave:${key}`);
  } catch {
    return null;
  }
}

/** Writes a Hunkweave UI preference to `localStorage`, ignoring restricted-storage errors. */
export function writePref(key: string, value: string): void {
  try {
    window.localStorage.setItem(`hunkweave:${key}`, value);
  } catch {
    // Storage can be unavailable (private mode / restricted webviews); prefs last for this session.
  }
}
