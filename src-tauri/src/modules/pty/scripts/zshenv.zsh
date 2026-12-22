# Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
# one-terminal-shell-integration (zshenv)
#
# Trailing `:` is load-bearing — without it, a missing user .zshenv leaves $?=1,
# which propagates through the rest of init and ultimately into the first
# prompt's `%?` (rendering robbyrussell's `➜` red on a clean shell start).
{
  _one_terminal_user_zdotdir="${ONE_TERMINAL_USER_ZDOTDIR:-$HOME}"
  [ -f "$_one_terminal_user_zdotdir/.zshenv" ] && source "$_one_terminal_user_zdotdir/.zshenv"
  unset _one_terminal_user_zdotdir
}
:
