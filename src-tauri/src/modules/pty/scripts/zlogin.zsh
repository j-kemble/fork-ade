# Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
# fork-ade-shell-integration (zlogin)
#
# This is the LAST init file zsh runs before entering the prompt loop, so its
# exit status becomes `$?` for the very first prompt. Without the trailing `:`,
# users without a personal ~/.zlogin (the common case) hit a non-zero $? on
# first render — themes that condition prompt color on `%?` (robbyrussell etc.)
# show a red error indicator on a clean shell start.
{
  _fork_ade_user_zdotdir="${FORK_ADE_USER_ZDOTDIR:-$HOME}"
  [ -f "$_fork_ade_user_zdotdir/.zlogin" ] && source "$_fork_ade_user_zdotdir/.zlogin"
  unset _fork_ade_user_zdotdir
}
:
