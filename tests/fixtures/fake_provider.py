#!/usr/bin/env python3
"""Stateful fake `gh` / `az` for the provider smoke suite.

It honors the flags that matter: without `--state all` (gh) or `--status all`
(az), list returns only open/active pull requests, exactly like the real CLIs,
so a lookup that forgets the flag loses closed/abandoned PRs. FAKE_DROP_ALL=1
simulates that regression by ignoring the flag.
"""
import json, os, subprocess, sys

tool = os.path.basename(sys.argv[0])
a = sys.argv[1:]
db = os.environ['FAKE_PROVIDER_DB']
state = json.load(open(db)) if os.path.exists(db) else {'prs': []}
with open(os.environ['FAKE_PROVIDER_LOG'], 'a') as log:
    log.write(json.dumps([tool] + a) + '\n')


def opt(name, default=None):
    return a[a.index(name) + 1] if name in a else default


def save():
    with open(db, 'w') as f:
        json.dump(state, f)


def bare_sha(branch):
    out = subprocess.run(['git', '--git-dir', os.environ['FAKE_BARE'], 'rev-parse', '--verify', '-q', 'refs/heads/' + branch],
                         capture_output=True, text=True)
    return out.stdout.strip()


def find(ref):
    for p in state['prs']:
        if str(ref) in (str(p['id']), p['url']):
            return p
    sys.exit(f'fake {tool}: no such pull request {ref}')


def wants_all(flag):
    return opt(flag) == 'all' and os.environ.get('FAKE_DROP_ALL') != '1'


def validate(rest, values=(), booleans=(), multi=(), optional_bool=()):
    """Reject unknown flags and missing values instead of silently ignoring them."""
    i = 0
    while i < len(rest):
        arg = rest[i]
        if arg in values:
            if i + 1 >= len(rest):
                sys.exit(f'fake {tool}: {arg} needs a value')
            i += 2
        elif arg in multi:
            i += 1
            start = i
            while i < len(rest) and not rest[i].startswith('-'):
                i += 1
            if i == start:
                sys.exit(f'fake {tool}: {arg} needs a value')
        elif arg in booleans:
            i += 1
        elif arg in optional_bool:
            i += 2 if i + 1 < len(rest) and rest[i + 1] in ('true', 'false') else 1
        else:
            sys.exit(f'fake {tool}: unsupported argument {arg}')


def require(*flags):
    for flag in flags:
        if flag not in a:
            sys.exit(f'fake {tool}: missing {flag}')


if a == ['--version']:
    print(f'{tool} 0.0.0 (fake)')
elif tool == 'gh' and a[:2] == ['pr', 'list']:
    validate(a[2:], values=('--repo', '--head', '--state', '--json'))
    require('--repo', '--head')
    rows = [p for p in state['prs'] if p['head'] == opt('--head') and (wants_all('--state') or p['state'] == 'open')]
    print(json.dumps([{'number': p['id'], 'url': p['url'], 'state': p['state'].upper(), 'headRefName': p['head'],
                       'baseRefName': p['base'], 'headRefOid': p['sha'], 'body': p['body'], 'isDraft': p['draft'],
                       'createdAt': p['created'], 'mergedAt': None,
                       'headRepository': {'name': p['repo'].split('/')[1]},
                       'headRepositoryOwner': {'login': p['repo'].split('/')[0]}} for p in rows]))
elif tool == 'gh' and a[:2] == ['pr', 'create']:
    validate(a[2:], values=('--repo', '--head', '--base', '--title', '--body', '--reviewer'), booleans=('--draft',))
    require('--repo', '--head', '--base', '--title', '--body')
    n = len(state['prs']) + 1
    repo = opt('--repo')
    state['prs'].append({'id': n, 'url': f'https://github.com/{repo}/pull/{n}', 'state': 'open', 'head': opt('--head'),
                         'base': opt('--base'), 'sha': bare_sha(opt('--head')), 'body': opt('--body'), 'draft': '--draft' in a,
                         'created': f'2026-12-16T00:00:{n:02d}Z', 'repo': repo})
    save()
    print(state['prs'][-1]['url'])
elif tool == 'gh' and a[:2] == ['pr', 'view']:
    validate(a[3:], values=('--json',))
    print(json.dumps({'body': find(a[2])['body']}))
elif tool == 'gh' and a[:2] == ['pr', 'edit']:
    validate(a[3:], values=('--body',))
    find(a[2])['body'] = opt('--body'); save()
elif tool == 'gh' and a[:2] == ['pr', 'ready']:
    validate(a[3:])
    find(a[2])['draft'] = False; save()
elif tool == 'gh' and a[:2] == ['pr', 'close']:
    validate(a[3:], values=('--repo',), booleans=('--delete-branch',))
    p = find(a[2]); p['state'] = 'closed'; save()
    if '--delete-branch' in a:
        subprocess.run(['git', '--git-dir', os.environ['FAKE_BARE'], 'update-ref', '-d', 'refs/heads/' + p['head']], check=True)
elif tool == 'az' and a[:3] == ['repos', 'pr', 'list']:
    validate(a[3:], values=('--repository', '--source-branch', '--target-branch', '--org', '--project', '--status', '-o', '--output'))
    require('--repository', '--source-branch', '--org', '--project')
    head = opt('--source-branch', '').removeprefix('refs/heads/')
    rows = [p for p in state['prs'] if p['head'] == head and (wants_all('--status') or p['state'] == 'open')]
    status = {'open': 'active', 'closed': 'abandoned', 'merged': 'completed'}
    print(json.dumps([{'pullRequestId': p['id'], 'url': p['url'], 'status': status[p['state']],
                       'sourceRefName': 'refs/heads/' + p['head'], 'targetRefName': 'refs/heads/' + p['base'],
                       'lastMergeSourceCommit': {'commitId': p['sha']}, 'description': p['body'], 'isDraft': p['draft'],
                       'creationDate': p['created']} for p in rows]))
elif tool == 'az' and a[:3] == ['repos', 'pr', 'create']:
    validate(a[3:], values=('--repository', '--source-branch', '--target-branch', '--org', '--project', '--title', '--description', '-o', '--output'),
             multi=('--reviewers', '--work-items'), optional_bool=('--draft',))
    require('--repository', '--source-branch', '--target-branch', '--org', '--project', '--title', '--description')
    n = len(state['prs']) + 1
    head = opt('--source-branch').removeprefix('refs/heads/')
    state['prs'].append({'id': n, 'url': f'https://dev.azure.com/fake/_apis/git/pullRequests/{n}', 'state': 'open', 'head': head,
                         'base': opt('--target-branch').removeprefix('refs/heads/'), 'sha': bare_sha(head),
                         'body': opt('--description'), 'draft': opt('--draft') == 'true',
                         'created': f'2026-12-16T00:00:{n:02d}Z', 'repo': opt('--repository')})
    save()
    print(json.dumps({'pullRequestId': n, 'status': 'active'}))
elif tool == 'az' and a[:3] == ['repos', 'pr', 'show']:
    validate(a[3:], values=('--id', '--org', '-o', '--output'))
    require('--id', '--org')
    print(json.dumps({'pullRequestId': int(opt('--id')), 'description': find(opt('--id'))['body']}))
elif tool == 'az' and a[:3] == ['repos', 'pr', 'update']:
    validate(a[3:], values=('--id', '--org', '--description', '--status', '-o', '--output'), optional_bool=('--draft',))
    require('--id', '--org')
    p = find(opt('--id'))
    if '--description' in a: p['body'] = opt('--description')
    if opt('--draft') == 'false': p['draft'] = False
    if opt('--status') == 'abandoned': p['state'] = 'closed'
    save()
    print(json.dumps({'pullRequestId': p['id']}))
elif tool == 'az' and a[:3] == ['repos', 'ref', 'list']:
    validate(a[3:], values=('--repository', '--project', '--org', '--filter', '--query', '-o', '--output'))
    require('--repository', '--project', '--org')
    branch = opt('--filter', '').removeprefix('heads/')
    sha = bare_sha(branch)
    print(sha if sha and opt('--output') == 'tsv' else json.dumps([{'objectId': sha}] if sha else []))
elif tool == 'az' and a[:3] == ['repos', 'ref', 'delete']:
    validate(a[3:], values=('--name', '--object-id', '--repository', '--project', '--org', '-o', '--output'))
    require('--name', '--object-id', '--repository', '--project', '--org')
    subprocess.run(['git', '--git-dir', os.environ['FAKE_BARE'], 'update-ref', '-d', 'refs/' + opt('--name')], check=True)
else:
    sys.exit(f'fake {tool}: unsupported call: {" ".join(a)}')
