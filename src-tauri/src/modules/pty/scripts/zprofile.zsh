# Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
# one-terminal-shell-integration (zprofile)
#
# See zshenv.zsh for the rationale on the trailing `:`.
{
  _one_terminal_user_zdotdir="${ONE_TERMINAL_USER_ZDOTDIR:-$HOME}"
  [ -f "$_one_terminal_user_zdotdir/.zprofile" ] && source "$_one_terminal_user_zdotdir/.zprofile"
  unset _one_terminal_user_zdotdir
}
:
