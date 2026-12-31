// Repository names on the command line: group/repo, or the short name when only one repository has it.
import { declaredRepositories } from '../domain/load.mjs';
import { fail } from '../cli/output.mjs';

const REF_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Every declared repository as `group/repo`: a short name must be unambiguous. */
function declaredRefs(domain) {
  const root = String(domain.repositories.root || '').replace(/\/+$/, '');
  const refs = [];
  for (const item of declaredRepositories(domain)) {
    const relative = String(item.path).replace(/^\/+/, '');
    if (!relative.startsWith(`${root}/`)) continue;
    const ref = relative.slice(root.length + 1);
    if (REF_RE.test(ref)) refs.push(ref);
  }
  return refs;
}

export function resolveRef(domain, name) {
  const refs = declaredRefs(domain);
  if (!refs.length) fail('no repositories are declared in domain.json; gojo repo add, then gojo start');
  const matches = name.includes('/')
    ? refs.filter((ref) => ref === name)
    : refs.filter((ref) => ref.split('/')[1] === name);
  if (!matches.length) fail(`'${name}' is not declared in domain.json (gojo repo list shows what is)`);
  if (matches.length > 1) fail(`'${name}' is ambiguous: ${matches.join(', ')}`);
  return matches[0];
}
