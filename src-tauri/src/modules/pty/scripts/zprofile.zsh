# Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
# runjunction-shell-integration (zprofile)
#
# See zshenv.zsh for the rationale on the trailing `:`.
{
  _runjunction_user_zdotdir="${RUNJUNCTION_USER_ZDOTDIR:-$HOME}"
  [ -f "$_runjunction_user_zdotdir/.zprofile" ] && source "$_runjunction_user_zdotdir/.zprofile"
  unset _runjunction_user_zdotdir
}
:
