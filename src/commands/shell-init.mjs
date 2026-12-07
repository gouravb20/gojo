import path from 'node:path';
import { fail } from '../cli/output.mjs';
export function run(opts) {
  const shell = opts.positionals[0] || path.basename(process.env.SHELL || 'zsh');
  if (!['zsh', 'bash'].includes(shell)) fail(`unsupported shell '${shell}' (zsh|bash)`);
  process.stdout.write(`# gojo shell integration (${shell}); add to your rc file: eval "$(gojo shell-init ${shell})"
claude() {
  if [ -n "\${GOJO_NO_WRAP:-}" ]; then command claude "$@"; return; fi
  local __gojo_id
  if __gojo_id="$(gojo worktree whoami --shell 2>/dev/null)"; then
    eval "$__gojo_id"
    if [ "\${GOJO_AGENT_KIND:-}" = main ]; then
      printf 'gojo: %s/%s is a read-only main clone; start work with: gojo worktree create %s %s <task>\\n' "$GOJO_GROUP" "$GOJO_REPO" "$GOJO_GROUP" "$GOJO_REPO" >&2
    fi
    if [ "\${GOJO_AGENT_KIND:-}" = worktree ] && [ "\${GOJO_HERDR:-}" = 1 ] && [ -z "\${HERDR_SESSION:-}\${HERDR_SOCKET_PATH:-}" ] && command -v herdr >/dev/null 2>&1; then
      if gojo herdr open "$GOJO_GROUP" "$GOJO_REPO" "$GOJO_TASK"; then
        printf 'gojo: opened %s in herdr; run claude in that tab\\n' "$GOJO_AGENT" >&2
        return 0
      fi
    fi
  fi
  command claude "$@"
}
`);
}
