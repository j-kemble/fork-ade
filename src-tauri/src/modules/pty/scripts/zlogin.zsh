# Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
# one-terminal-shell-integration (zlogin)
#
# This is the LAST init file zsh runs before entering the prompt loop, so its
# exit status becomes `$?` for the very first prompt. Without the trailing `:`,
# users without a personal ~/.zlogin (the common case) hit a non-zero $? on
# first render — themes that condition prompt color on `%?` (robbyrussell etc.)
# show a red error indicator on a clean shell start.
{
  _one_terminal_user_zdotdir="${ONE_TERMINAL_USER_ZDOTDIR:-$HOME}"
  [ -f "$_one_terminal_user_zdotdir/.zlogin" ] && source "$_one_terminal_user_zdotdir/.zlogin"
  unset _one_terminal_user_zdotdir
}
:
