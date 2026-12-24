# Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
# fork-ade-shell-integration (zprofile)
#
# See zshenv.zsh for the rationale on the trailing `:`.
{
  _fork_ade_user_zdotdir="${FORK_ADE_USER_ZDOTDIR:-$HOME}"
  [ -f "$_fork_ade_user_zdotdir/.zprofile" ] && source "$_fork_ade_user_zdotdir/.zprofile"
  unset _fork_ade_user_zdotdir
}
:
