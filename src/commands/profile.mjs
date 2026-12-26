import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { profileRows, selectDomainProfile, selectGitProfile, updateDomain } from '../host/domain-config.mjs';
import { fail, note, say } from '../cli/output.mjs';
import { domainFile, rawDomain } from '../domain/store.mjs';
import { activeProfileDir, activeProfileInfo, activeProfileName, copyProfileContents, homeProfileDir, namedProfile, profilePackageProblems, workspaceProfileDir } from '../domain/profiles.mjs';
import { readJsonStrict, writeJson } from '../core/files.mjs';
import { maskTextUrls } from '../core/git.mjs';
export function run(opts) {
  const sub = opts.positionals[0] || 'list';
  const ws = workspaceDir();
  if (sub === 'list') {
    const rows = profileRows();
    say(`profiles (${rows.length})`);
    for (const row of rows) note(`${row.name.padEnd(26)} ${row.kind.padEnd(9)} ${row.dir}`);
    if (rawDomain(ws)) note(`selected: ${activeProfileName(ws)} (${activeProfileInfo(ws).kind})`);
    return;
  }
  if (sub === 'validate') {
    const arg = opts.positionals[1];
    let dir = activeProfileDir(ws);
    if (arg) {
      const candidate = path.resolve(arg);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) dir = candidate;
      else dir = namedProfile(ws, arg)?.dir || fail(`unknown profile '${arg}'`);
    }
    const problems = profilePackageProblems(dir);
    for (const problem of problems) note(`FAIL ${problem}`);
    if (problems.length) { process.exitCode = 1; return; }
    note(`ok   ${dir}`);
    return;
  }
  if (sub === 'use') {
    const name = opts.positionals[1];
    if (!name) fail('usage: gojo profile use <name> [--source GIT-URL [--path FOLDER] [--ref REF]]');
    if (opts.source !== undefined) {
      const info = selectGitProfile(ws, name, { source: opts.source, folder: opts.path, ref: opts.ref });
      note(`selected ${name} from ${maskTextUrls(opts.source)}${info.path ? `, folder ${info.path}` : ''} (${info.ref} @ ${info.commit.slice(0, 12)}) in ${domainFile(ws)}; run gojo sync --update-lock`);
      return;
    }
    if (opts.path !== undefined || opts.ref !== undefined) fail('--path and --ref need --source GIT-URL with gojo profile use');
    selectDomainProfile(ws, name);
    note(`selected ${name} in ${domainFile(ws)}; run gojo sync --update-lock`);
    return;
  }
  if (sub === 'create') {
    const name = opts.positionals[1];
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) fail('usage: gojo profile create <name> [--from base] [--path DIR|--in-domain]');
    const from = opts.from || 'base';
    const source = namedProfile(ws, from) || fail(`source profile '${from}' was not found`);
    const sourceProblems = profilePackageProblems(source.dir);
    if (sourceProblems.length) fail(`source profile '${from}' is invalid: ${sourceProblems.join('; ')}`);
    if (opts.inDomain && opts.path) fail('--in-domain and --path are mutually exclusive');
    if (opts.inDomain && !rawDomain(ws)) fail(`no domain.json in ${ws}`);
    const dest = opts.inDomain ? workspaceProfileDir(ws, name) : opts.path ? path.resolve(opts.path) : homeProfileDir(name);
    if (fs.existsSync(dest) && fs.readdirSync(dest).length) fail(`profile destination is not empty: ${dest}`);
    copyProfileContents(source.dir, dest);
    const manifest = readJsonStrict(path.join(dest, 'gojo.json'), {});
    manifest.name = name;
    manifest.description = `${name} gojo profile`;
    manifest.version = '0.1.0';
    writeJson(path.join(dest, 'gojo.json'), manifest, false);
    const problems = profilePackageProblems(dest);
    if (problems.length) fail(`created profile is invalid: ${problems.join('; ')}`);
    if (opts.inDomain) {
      updateDomain(ws, (domain) => {
        domain.profile = name;
        return domain;
      });
      note(`domain profile: ${name} from ${path.relative(ws, dest)} (run gojo sync --update-lock); switch with gojo profile use <name>`);
    }
    note(`created ${name} (${from}) at ${dest}`);
    return;
  }
  return fail(`unknown profile subcommand: ${sub} (list|create|validate|use)`);
}
