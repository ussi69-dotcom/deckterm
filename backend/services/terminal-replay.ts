/**
 * tmux capture-pane emits display rows separated by LF. A terminal interprets
 * LF as "move down" without returning to column zero, so replaying the capture
 * verbatim makes successive rows drift horizontally. PTY output can still use
 * its native control sequences; only textual tmux snapshots pass through this
 * boundary formatter.
 */
export function formatTmuxCaptureForTerminal(capture: string): string {
  return capture.replace(/\r?\n/g, "\r\n");
}

/**
 * The terminal mode a page must be told about when it connects to a
 * tmux-backed terminal: bracketed paste.
 *
 * tmux turns bracketed paste on for its own client once, when that client
 * attaches, whether or not the program in the pane asked for it, and decides
 * for each paste whether the pane gets the markers. DeckTerm's attach client
 * starts before any page is connected, and what a page gets on a reconnect is
 * a text capture of the screen, so that one sequence never reaches the page's
 * terminal: it starts with bracketed paste off and sends a pasted text as if
 * it were typed, so a shell runs every pasted line but the last at once and an
 * agent reads each line break as Enter. Sent to each page after it connects
 * and after each replay, a paste arrives between the markers again and tmux
 * hands it on as the pane asked (services/tmux-bracketed-paste.test.ts pins
 * that on the tmux in use).
 *
 * Only this mode: the others tmux sets on its client (alternate screen,
 * application keys, focus reports) change what the page shows or sends in
 * ways the page was built without.
 */
export const TMUX_CLIENT_MODE_RESTORE = "\x1b[?2004h";

/**
 * What to send a page's terminal after it connected and after each replay, so
 * that its modes match what the server side expects: TMUX_CLIENT_MODE_RESTORE
 * for a tmux-backed terminal, nothing for a terminal without tmux (there the
 * program's own mode changes reach the page as they happen).
 */
export function clientModeRestoreFor(terminal: { tmuxBacked: boolean }): string {
  return terminal.tmuxBacked ? TMUX_CLIENT_MODE_RESTORE : "";
}
