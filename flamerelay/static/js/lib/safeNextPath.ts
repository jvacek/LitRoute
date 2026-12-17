/**
 * Resolve a user-controlled `?next=` value to a same-origin path, or the
 * fallback. React Router throws on external URLs, which would strand the user
 * on the login page after a successful login.
 */
export function safeNextPath(next: string | null, fallback: string): string {
  if (!next?.startsWith('/')) return fallback;
  try {
    const url = new URL(next, window.location.origin);
    // `/.//evil.example` is same-origin but normalises to `//evil.example`.
    if (
      url.origin !== window.location.origin ||
      url.pathname.startsWith('//')
    ) {
      return fallback;
    }
    return url.pathname + url.search + url.hash;
  } catch {
    return fallback;
  }
}
