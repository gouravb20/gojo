import { UserError } from './errors.mjs';

// Only provenance notices are informational. Missing/unknown codes stay actionable.
const INFORMATIONAL_WARNING_CODES = new Set(['local-git-source', 'local-bundle-source']);
const MAX_WARNING_RECORDS = 50;
const actionableWarnings = [];
let actionableWarningTotal = 0;

function record(code, fallbackCode, message) {
  actionableWarningTotal += 1;
  if (actionableWarnings.length < MAX_WARNING_RECORDS) {
    actionableWarnings.push({
      code: String(code || fallbackCode),
      message: String(message || code || fallbackCode).split(/\r?\n/, 1)[0],
    });
  }
  return actionableWarningTotal;
}

export function recordWarning(code, message = '') {
  return INFORMATIONAL_WARNING_CODES.has(code) ? actionableWarningTotal : record(code, 'warning', message);
}

// Environment checks retain their note-shaped output but still fail strict mode.
export function recordActionableNote(code, message = '') {
  return record(code, 'environment-check', message);
}

export const actionableWarningCount = () => actionableWarningTotal;
export const actionableWarningRecords = () => actionableWarnings.map((warning) => ({ ...warning }));
export const actionableWarningMessages = () => actionableWarnings.map((warning) => warning.message);
export const actionableWarningOverflow = () => actionableWarningTotal - actionableWarnings.length;

export function strictRequested(opts = {}, readEnvValue = (name) => (
  Object.hasOwn(process.env, name) ? process.env[name] : undefined
)) {
  const value = readEnvValue('GOJO_STRICT');
  if (value !== undefined && value !== '' && value !== '0' && value !== '1') {
    throw new UserError(`invalid GOJO_STRICT value ${JSON.stringify(String(value))}; use 1, 0, or empty`);
  }
  return opts.strict === true || value === '1';
}

export function finishStrict(opts = {}) {
  const count = actionableWarningCount();
  if (!opts.strict || count === 0 || process.exitCode) return count;
  process.exitCode = 1;
  const details = actionableWarningRecords().map((warning) => `strict:   - [${warning.code}] ${warning.message}`);
  const overflow = actionableWarningOverflow();
  if (overflow) details.push(`strict:   - ... ${overflow} more actionable warning${overflow === 1 ? '' : 's'}`);
  process.stderr.write(`strict: ${count} actionable warning${count === 1 ? '' : 's'}; exiting 1\n${details.join('\n')}\n`);
  return count;
}

export const offlineRequested = (opts = {}) => opts.offline === true;
export const offlineSkipText = (subject) => `SKIP ${subject} (offline)`;
