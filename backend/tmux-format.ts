// tmux expands some of its arguments as formats before it uses them: the
// start folder of new-session (-c) and the command of pipe-pane among them.
// In a format, #{...} is replaced by a value, #(...) is a command
// substitution, and a # before a letter is a short alias (#S is the session
// name). A folder
// name is free text that someone else may have chosen (a cloned repository,
// an unpacked archive), so a value that reaches such an argument has every #
// doubled: tmux prints ## as one literal # and expands nothing.
//
// pipe-pane also runs its command through strftime (%Y is the year), which
// new-session -c does not (both checked on tmux 3.4 and 3.8), so the pipe
// command doubles % as well; the start folder must not, or "50%off" would
// arrive as "50%%off".
//
// The launch broker does the same for per-user tmux servers
// (tmux_format_literal in scripts/broker/deckterm-broker).

/** A value for a tmux argument that tmux expands as a format: every #
 *  doubled, so the value arrives literally. */
export function tmuxFormatLiteral(value: string): string {
  return value.replaceAll("#", "##");
}

/**
 * An argument given to the tmux command line (one argv entry), so that it
 * arrives as it is. tmux splits the arguments it is given into commands at
 * every argument that ends in ";" (cmd_parse_from_arguments in cmd-parse.y;
 * the manual: "Individual semicolons or trailing semicolons that should be
 * interpreted as arguments should be escaped twice", once for the shell and
 * once for tmux): it drops that ";" and ends the command there, unless the character before it
 * is a backslash, which it then replaces by the ";". So an argument that
 * ends in ";" gets one backslash put before that last ";", whatever comes
 * before it; tmux removes exactly that backslash. A ";" anywhere else in an
 * argument means nothing to tmux.
 */
export function tmuxArgumentLiteral(value: string): string {
  return value.endsWith(";") ? `${value.slice(0, -1)}\\;` : value;
}

/** The command of pipe-pane, which tmux expands as a format AND as a time
 *  format: every # and every % doubled. */
export function tmuxPipeCommandLiteral(command: string): string {
  return tmuxFormatLiteral(command.replaceAll("%", "%%"));
}
