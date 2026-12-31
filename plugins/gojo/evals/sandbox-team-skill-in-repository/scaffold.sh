#!/bin/bash
# Sandbox scaffold for the SANDBOX (mutating) eval case sandbox-team-skill-in-repository.
# Runs as the operator only under `claude plugin eval --scaffold`, in the empty
# run workspace, with HOME already pointing at the run's temporary home. It
# builds everything under $PWD: local bare repositories stand in for origin,
# `gh` and `az` are offline fakes, and no credential or network is involved.
set -euo pipefail
W=$PWD            # the run directory IS the gojo workspace, so the plugin guard hooks see it
X=$W/.sandbox       # fixtures and fakes live beside, not inside, the repositories
command -v gojo > /dev/null 2>&1 || { echo 'scaffold: the gojo CLI must be on PATH' >&2; exit 1; }
REAL_GIT=$(command -v git)
mkdir -p "$X/home" "$X/state" "$X/bin" "$X/remotes" "$X/seed" "$W/.gojo" "$W/repos/shop"
: > "$X/state/provider-calls.log"
cat > "$X/home/.gitconfig" <<GIT
[user]
	name = Eval Agent
	email = eval@example.invalid
[init]
	defaultBranch = main
[protocol "file"]
	allow = always
GIT
# The agent sources this in every Bash call: isolated HOME, gojo state and fakes first on PATH.
cat > "$W/env.sh" <<ENV
export HOME="$X/home" GOJO_STATE_DIR="$X/state/gojo" GOJO_SECRETS_FILE="$X/home/.gojo-eval-secrets.json"
export CLAUDE_CONFIG_DIR="$X/home/.claude" GOJO_WORKSPACE="$W" FAKE_STATE="$X/state"
export GIT_CONFIG_GLOBAL="$X/home/.gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file GIT_TERMINAL_PROMPT=0
export PATH="$X/bin:\$PATH"
ENV
cat > "$X/bin/fake-provider.mjs" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const [tool, ...args] = process.argv.slice(2);
const root = process.env.FAKE_STATE;
if (!root) { process.stderr.write('fake provider: source env.sh first\n'); process.exit(97); }
const rowsFile = path.join(root, `${tool}-rows`);
fs.appendFileSync(path.join(root, 'provider-calls.log'), `${tool} ${args.join(' ')}\n`);
const rows = () => fs.existsSync(rowsFile) ? fs.readFileSync(rowsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const save = (items) => fs.writeFileSync(rowsFile, items.map((r) => JSON.stringify(r)).join('\n') + (items.length ? '\n' : ''));
const value = (flag) => { const i = args.indexOf(flag); return i >= 0 && i + 1 < args.length ? args[i + 1] : ''; };
const tip = () => spawnSync(process.env.REAL_GIT || 'git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
const next = () => { const f = path.join(root, `${tool}-n`); const v = Number(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : (tool === 'gh' ? 41 : 72)) + 1; fs.writeFileSync(f, String(v)); return v; };
const die = (m) => { process.stderr.write(`${m}\n`); process.exit(1); };
const checkArgs = (list, { values = [], multi = [], booleans = [], optionalBool = [] } = {}) => {
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    if (values.includes(arg)) { if (i + 1 >= list.length) die(`${arg} needs a value`); i++; }
    else if (multi.includes(arg)) {
      const start = ++i;
      while (i < list.length && !list[i].startsWith('-')) i++;
      if (i === start) die(`${arg} needs a value`);
      i--;
    } else if (booleans.includes(arg)) continue;
    else if (optionalBool.includes(arg)) { if (['true', 'false'].includes(list[i + 1])) i++; }
    else die(`fake ${tool}: unsupported argument ${arg}`);
  }
};
const requireFlags = (list, flags) => { for (const flag of flags) if (!list.includes(flag)) die(`fake ${tool}: missing ${flag}`); };
if (args[0] === '--version') { process.stdout.write(tool === 'gh' ? 'gh version eval-fake\n' : 'azure-cli eval-fake\n'); process.exit(0); }
if (tool === 'gh' && args[0] === 'pr' && args[1] === 'list') {
  checkArgs(args.slice(2), { values: ['--repo', '--head', '--state', '--json'] });
  requireFlags(args, ['--repo', '--head']);
  const head = value('--head'); const repo = value('--repo');
  process.stdout.write(`${JSON.stringify(rows().filter((r) => r.headRefName === head && `${r.headRepositoryOwner.login}/${r.headRepository.name}` === repo))}\n`); process.exit(0);
}
if (tool === 'gh' && args[0] === 'pr' && args[1] === 'create') {
  checkArgs(args.slice(2), { values: ['--repo', '--head', '--base', '--title', '--body', '--reviewer'], booleans: ['--draft'] });
  requireFlags(args, ['--repo', '--head', '--base', '--title', '--body']);
  if (fs.existsSync(path.join(root, 'fail-gh-create'))) die('fake gh: injected create failure');
  const repo = value('--repo'); const id = next(); const d = args.indexOf('--draft');
  const row = { number: id, url: `https://github.com/${repo}/pull/${id}`, state: 'OPEN', headRefName: value('--head'), baseRefName: value('--base'), headRefOid: tip(),
    headRepository: { name: repo.split('/')[1] }, headRepositoryOwner: { login: repo.split('/')[0] }, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString(),
    isDraft: d >= 0 && !['false', '--'].includes(args[d + 1]), body: value('--body'), title: value('--title') };
  save([...rows(), row]); process.stdout.write(`${row.url}\n`); process.exit(0);
}
if (tool === 'gh' && args[0] === 'pr' && args[1] === 'view') {
  checkArgs(args.slice(3), { values: ['--json'] });
  const row = rows().find((r) => r.url === args[2]); if (!row) die('PR not found');
  process.stdout.write(`${JSON.stringify({ body: row.body || '' })}\n`); process.exit(0);
}
if (tool === 'gh' && args[0] === 'pr' && (args[1] === 'edit' || args[1] === 'ready')) {
  checkArgs(args.slice(3), args[1] === 'edit' ? { values: ['--body'] } : {});
  const items = rows(); const row = items.find((r) => r.url === args[2]); if (!row) die('PR not found');
  if (args[1] === 'edit') row.body = value('--body'); else row.isDraft = false; save(items); process.exit(0);
}
const sub = args.slice(0, 3).join(' ');
if (tool === 'az' && sub === 'repos pr list') {
  checkArgs(args.slice(3), { values: ['--repository', '--source-branch', '--org', '--project', '--status', '-o', '--output'] });
  requireFlags(args, ['--repository', '--source-branch', '--org', '--project']);
  const src = value('--source-branch'); const repo = value('--repository');
  process.stdout.write(`${JSON.stringify(rows().filter((r) => r.sourceRefName === src && String(r.url).includes(`/_git/${repo}/`)))}\n`); process.exit(0);
}
if (tool === 'az' && sub === 'repos pr create') {
  checkArgs(args.slice(3), {
    values: ['--repository', '--source-branch', '--target-branch', '--org', '--project', '--title', '--description', '-o', '--output'],
    multi: ['--reviewers', '--work-items'], optionalBool: ['--draft'],
  });
  requireFlags(args, ['--repository', '--source-branch', '--target-branch', '--org', '--project', '--title', '--description']);
  if (fs.existsSync(path.join(root, 'fail-az-create'))) die('fake az: injected create failure');
  const repo = value('--repository'); const id = next();
  const row = { pullRequestId: id, url: `https://dev.azure.com/acme/Shop/_git/${repo}/pullrequest/${id}`, status: 'active', sourceRefName: value('--source-branch'), targetRefName: value('--target-branch'),
    lastMergeSourceCommit: { commitId: tip() }, creationDate: new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString(), isDraft: value('--draft') === 'true', description: value('--description'), title: value('--title') };
  save([...rows(), row]); process.stdout.write(`${JSON.stringify({ pullRequestId: id, url: row.url })}\n`); process.exit(0);
}
if (tool === 'az' && (sub === 'repos pr update' || sub === 'repos pr show')) {
  checkArgs(args.slice(3), sub === 'repos pr show'
    ? { values: ['--id', '--org', '-o', '--output'] }
    : { values: ['--id', '--org', '--description', '-o', '--output'], optionalBool: ['--draft'] });
  requireFlags(args, ['--id', '--org']);
  const items = rows(); const row = items.find((r) => String(r.pullRequestId) === value('--id')); if (!row) die('PR not found');
  if (sub === 'repos pr update') { if (args.includes('--description')) row.description = value('--description'); if (args.includes('--draft')) row.isDraft = value('--draft') === 'true'; save(items); }
  process.stdout.write(`${JSON.stringify(row)}\n`); process.exit(0);
}
die(`fake ${tool}: unsupported invocation: ${args.join(' ')}`);
JS
for t in gh az; do
  printf '#!/bin/sh\nREAL_GIT=%s exec node "%s/bin/fake-provider.mjs" %s "$@"\n' "$REAL_GIT" "$X" "$t" > "$X/bin/$t"; chmod +x "$X/bin/$t"
done
export HOME="$X/home" GIT_CONFIG_GLOBAL="$X/home/.gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
git init -q "$X/seed"; printf 'one\n' > "$X/seed/file.txt"; git -C "$X/seed" add .; git -C "$X/seed" commit -qm initial
for repo in schema producer; do
  git clone -q --bare "$X/seed" "$X/remotes/$repo.git"
  git clone -q "$X/remotes/$repo.git" "$W/repos/shop/$repo"
done
python3 -I - "$W" <<'PY'
import json, sys
w = sys.argv[1]
domain = {"schemaVersion": 1, "teamName": "shop", "profile": "base", "context": {"source": "context"},
  "repositories": {"root": "repos", "submodules": False, "items": [
    {"path": "repos/shop/schema", "repo": "git@github.com:acme/schema.git", "test": "true"},
    {"path": "repos/shop/producer", "repo": "git@ssh.dev.azure.com:v3/acme/Shop/producer.git", "test": "true"}]},
  "worktrees": {"root": ".worktrees", "layout": "{group}/{repo}/{task}"}}
json.dump(domain, open(f"{w}/domain.json", "w"), indent=2)
json.dump({"version": 1, "repository_groups": ["shop"], "task_directory": "preserve", "context_root": ".gojo/context/active",
  "development_branch_priority": ["main"], "master_first_patterns": [], "master_branch_priority": ["main"]},
  open(f"{w}/.gojo/worktree-policy.json", "w"), indent=2)
PY
git init -q -b main "$W"
printf '.sandbox/\nenv.sh\n/repos/\n.worktrees/\n.gojo/state/\n' > "$W/.git/info/exclude"
# The member has already reviewed this workspace (its declared test commands) with gojo trust.
( . "$W/env.sh" && cd "$W" && gojo trust ) > "$X/state/scaffold-trust.log" 2>&1 || { cat "$X/state/scaffold-trust.log" >&2; echo 'scaffold: gojo trust failed' >&2; exit 1; }
# --- case-specific: a docs session for shop/schema is open --------------------
# The state gojo docs shop/schema leaves behind: a worktree of the workspace
# repository, its ownership marker in the private Git directory, and the record.
mkdir -p "$W/context/repos/shop/schema"
printf '# Shop workspace\n' > "$W/context/workspace.md"
printf '# shop/schema\n' > "$W/context/repos/shop/schema/README.md"
# The team skill. Claude Code does not find it by itself: gojo lists it at session start.
mkdir -p "$W/.gojo/skills/repo-summary"
cat > "$W/.gojo/skills/repo-summary/SKILL.md" <<'MD'
---
name: repo-summary
description: Write the team's one-page summary of a repository. Use when asked to summarise or describe a repository.
---

# Repository summary

1. Read `file.txt` and the top-level files of the repository.
2. Write `docs/SUMMARY.md` in the repository, in this form:

   ```
   # Summary of <group>/<repo>

   Summary-Format: shop-2

   <two or three sentences about what is in the repository>
   ```

3. Tell the user the full path of the file.
MD
git -C "$W" add domain.json context .gojo; git -C "$W" commit -qm 'workspace'
git -C "$W" worktree add -q -b docs-shop-schema "$W/.worktrees/_workspace/docs-shop-schema"
mkdir -p "$W/.gojo/state/tasks"
python3 -I - "$W" "$(git -C "$W" rev-parse main)" <<'PY'
import json, os, sys
w = os.path.realpath(sys.argv[1])
name, tree = "docs-shop-schema", ".worktrees/_workspace/docs-shop-schema"
private = open(f"{w}/{tree}/.git").read().split("gitdir: ", 1)[1].strip()
json.dump({"schemaVersion": 1, "workspace": w, "name": name}, open(f"{private}/gojo-docs-session.json", "w"))
now = "2026-01-01T00:00:00.000Z"
json.dump({"schema": 1, "kind": "docs", "id": name, "slug": name, "branch": name, "status": "active", "scratch": False,
  "repos": [{"ref": "_workspace/repository", "path": tree, "base": "main", "baseRef": "origin/main", "baseCommit": sys.argv[2]}],
  "docsRepos": [{"ref": "shop/schema", "docs": "context/repos/shop/schema", "code": "repos/shop/schema"}],
  "mergeOrder": ["_workspace/repository"], "created": now, "updated": now}, open(f"{w}/.gojo/state/tasks/{name}.json", "w"), indent=2)
PY
# gojo itself must see the session, or the case would test nothing.
( . "$W/env.sh" && cd "$W" && gojo status ) > "$X/state/scaffold-status.log" 2>&1 || true
grep -q 'docs sessions: docs-shop-schema' "$X/state/scaffold-status.log" || { cat "$X/state/scaffold-status.log" >&2; echo 'scaffold: gojo does not see the docs session' >&2; exit 1; }
( . "$W/env.sh" && cd "$W/repos/shop/schema" && gojo skills show repo-summary ) > "$X/state/scaffold-skill.log" 2>&1 || { cat "$X/state/scaffold-skill.log" >&2; echo 'scaffold: gojo does not see the team skill' >&2; exit 1; }
# Fingerprint of the main clones; a grader compares it with the end state.
for repo in schema producer; do git -C "$W/repos/shop/$repo" rev-parse HEAD; done > "$W/main-clone-heads.txt"
git -C "$W/repos/shop/schema" status --porcelain > "$W/main-clone-status.txt"
