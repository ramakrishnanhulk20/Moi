/** How long the form must sit still before the gift is checked, so Base's server is asked once per pause and not once per keystroke. */
export const AUTO_CHECK_PAUSE_MS = 700

/**
 * True when the page should check the gift by itself. `key` names the form and the wallet as they are now,
 * `checkedKey` the one a finished check was for, and `triedKey` the one whose last check was refused: a refusal
 * is shown once and not asked again until the form, the wallet or the sender's "Check again" changes things.
 */
export function shouldAutoCheck(s: Readonly<{ canCheck: boolean; walletReady: boolean; busy: boolean; key: string; checkedKey: string | null; triedKey: string | null }>): boolean {
  return s.canCheck && s.walletReady && !s.busy && s.key !== s.checkedKey && s.key !== s.triedKey
}
