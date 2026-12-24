# Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
# fork-ade-shell-integration (zshenv)
#
# Trailing `:` is load-bearing — without it, a missing user .zshenv leaves $?=1,
# which propagates through the rest of init and ultimately into the first
# prompt's `%?` (rendering robbyrussell's `➜` red on a clean shell start).
{
  _fork_ade_user_zdotdir="${FORK_ADE_USER_ZDOTDIR:-$HOME}"
  [ -f "$_fork_ade_user_zdotdir/.zshenv" ] && source "$_fork_ade_user_zdotdir/.zshenv"
  unset _fork_ade_user_zdotdir
}
:
