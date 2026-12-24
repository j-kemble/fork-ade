# Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
# fork-ade-shell-integration (fish)
# Emits OSC 7 (cwd) + OSC 133 A/B/C/D so the host tracks cwd and prompt
# boundaries without re-parsing the prompt. fish 4.0+ writes its own OSC 133
# A/B (the `mark-prompt` feature); Fork ADE disables it at spawn via
# fish_features=no-mark-prompt so these markers aren't emitted twice.

# Installed into conf.d, which every fish session sources; only Fork ADE-spawned
# shells (FORK_ADE_TERMINAL=1) may get their prompt wrapped.
if not set -q FORK_ADE_TERMINAL
    exit 0
end
if set -q __FORK_ADE_HOOKS_LOADED
    exit 0
end
set -g __FORK_ADE_HOOKS_LOADED 1

if set -q FORK_ADE_CLI; and test -x "$FORK_ADE_CLI"
    function fork-ade
        command "$FORK_ADE_CLI" $argv
    end
end

# Fork ADE is a clean terminal; drop fish's default startup greeting. A user who
# sets their own in config.fish (sourced after this) keeps it.
function fish_greeting
end

set -g __FORK_ADE_HOST (uname -n 2>/dev/null; or echo localhost)

# URL-encode a path keeping `/` intact so it stays valid inside file://.
function __fork_ade_urlencode_path
    set -l parts (string split '/' -- $argv[1])
    set -l out
    for p in $parts
        if test -n "$p"
            set out $out (string escape --style=url -- $p)
        else
            set out $out ""
        end
    end
    string join '/' $out
end

function __fork_ade_restore_status
    return $argv[1]
end

function __fork_ade_capture_user_prompt
    if not functions -q fish_prompt
        return
    end
    if functions fish_prompt | string match -q '*__fork_ade_user_prompt*'
        return
    end
    functions -e __fork_ade_user_prompt 2>/dev/null
    functions -c fish_prompt __fork_ade_user_prompt
end

# Wrapped so `fish -C __fork_ade_install_prompt` can re-run it AFTER config.fish,
# where a framework prompt (starship etc.) would otherwise override fish_prompt
# and drop our markers.
function __fork_ade_install_prompt
    # ponytail: cover Conda's named wrapper; generalize if another prompt
    # framework preserves Fork ADE indirectly.
    if not set -q FORK_ADE_BLOCKS
        and functions -q __fish_prompt_orig
        and functions fish_prompt | string match -q '*__fish_prompt_orig*'
        and functions __fish_prompt_orig | string match -q '*__fork_ade_user_prompt*'
        return
    end
    __fork_ade_capture_user_prompt
    if set -q FORK_ADE_BLOCKS
        function fish_right_prompt
        end
        function fish_greeting
        end
    end
    function fish_prompt
        set -l __fork_ade_status $status
        printf '\e]133;D;%d\e\\' $__fork_ade_status
        printf '\e]7;file://%s%s\e\\' "$__FORK_ADE_HOST" (__fork_ade_urlencode_path "$PWD")
        printf '\e]133;A\e\\'
        # Block mode: host renders its own input bar, so suppress the shell prompt
        # (B marker only) and reserve header/gap rows, mirroring zsh.
        if set -q FORK_ADE_BLOCKS
            if set -q __fork_ade_block_seen
                printf '\n\n'
            else
                printf '\n'
            end
            printf '\e]133;B\e\\'
            return
        end
        __fork_ade_restore_status $__fork_ade_status
        if functions -q __fork_ade_user_prompt
            __fork_ade_user_prompt
        else
            printf '%s > ' (prompt_pwd)
        end
        printf '\e]133;B\e\\'
    end
end
__fork_ade_install_prompt

function __fork_ade_preexec --on-event fish_preexec
    set -g __fork_ade_block_seen 1
    set -l cmd (string replace -ra '[\x00-\x1f\x7f]' ' ' -- "$argv")
    printf '\e]133;C;%s\e\\' (string sub -l 256 -- "$cmd")
end
