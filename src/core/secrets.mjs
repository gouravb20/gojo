// The local credential store (~/.gojo.json by default), outside any workspace,
// mode 0600. Values are never printed.
import { fail } from '../cli/output.mjs';
import { secretsFile } from './env.mjs';
import { readJsonStrict, withFileLock, writeJson } from './files.mjs';

/** The local credential store (~/.gojo.json): a flat object of string values. */
export function readSecrets() {
  const doc = readJsonStrict(secretsFile(), {});
  for (const [k, v] of Object.entries(doc)) {
    if (typeof v !== 'string') fail(`${secretsFile()}: value of ${k} must be a string`);
  }
  return doc;
}

/** Locked read-modify-write of the credential store; written atomically at 0600. */
export function updateSecrets(mutate) {
  const file = secretsFile();
  return withFileLock(file, () => {
    const store = readSecrets();
    const result = mutate(store);
    writeJson(file, store, false, { mode: 0o600 });
    return result;
  });
}

/** Secrets from ~/.gojo.json, merged over the current environment. */
export function secretEnv() {
  return { ...process.env, ...readSecrets() };
}
