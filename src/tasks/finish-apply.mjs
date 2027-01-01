// Resumable apply phase for gojo finish. Every declared test passes before the
// first push, PR mutation or record checkpoint; every successful mutation is
// then checkpointed so a later run can reuse it. This module never force-pushes
// or merges a PR.
//
// Two invariants matter more than the happy path:
//   * A failed test, a worktree that moved during the tests, or a failed
//     post-test checkpoint leaves every branch, pull request and the task
//     record exactly as they were.
//   * A no-op apply writes nothing. Checkpoints compare the record content
//     (ignoring its `updated` timestamp) instead of writing unconditionally.
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gitText, maskTextUrls } from '../core/git.mjs';
import { writeTaskRecord } from './record.mjs';
import { baseBranch } from './finish-plan.mjs';
import { createPr, mergeManagedPrSections, readPrBody, readyPr, renderInitialPrBody, updatePrBody } from './pull-requests.mjs';
import { fail, softly } from '../cli/output.mjs';
import { stateDir } from '../core/env.mjs';
import { readSecrets } from '../core/secrets.mjs';
import { untrustedTestCommands } from '../trust.mjs';

const clean = (value) => maskTextUrls(String(value || '').trim()).slice(-600);
const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const comparable = (record) => {
  const { updated, ...rest } = record;
  return JSON.stringify(rest);
};
const NO_MUTATION = 'no branches were pushed, no pull requests were changed, and the task record was not changed';

function savedRepository(record, ref) {
  const saved = record.repos.find((item) => item.ref === ref);
  if (!saved) fail(`${ref}: the task record no longer contains this repository`);
  return saved;
}

function rawExistingPr(row) {
  const pr = row.pr;
  if (row.recordedPr && (row.recordedPr.number === pr.id || row.recordedPr.pullRequestId === pr.id)) return row.recordedPr;
  if (row.provider.kind === 'github') {
    return { number: pr.id, url: pr.url, state: 'OPEN', headRefName: row.branch, baseRefName: pr.baseRefName,
      headRefOid: pr.headRefOid, isDraft: pr.draft, createdAt: pr.createdAt,
      headRepository: { name: row.provider.repository.split('/')[1] },
      headRepositoryOwner: { login: row.provider.repository.split('/')[0] } };
  }
  return { pullRequestId: pr.id, url: pr.url, status: 'active', sourceRefName: `refs/heads/${row.branch}`,
    targetRefName: pr.baseRefName, lastMergeSourceCommit: { commitId: pr.headRefOid },
    isDraft: pr.draft, creationDate: pr.createdAt };
}

function existingParticipant(row) {
  if (row.pr?.state !== 'open') return null;
  return { provider: row.provider.kind, id: row.pr.id, url: row.pr.url, ref: row.ref,
    path: row.path, org: row.provider.org || null, project: row.provider.project || null,
    row, pr: rawExistingPr(row), draft: row.pr.draft, createdAt: row.pr.createdAt };
}

const siblingDigest = (plan, siblings) => digest(JSON.stringify(siblings.map((sibling) => [sibling.ref, sibling.url || null])));
const activeRows = (plan) => plan.repositories.filter((row) => row.status !== 'cleaned');

function testFailureReason(result, seconds = DEFAULT_TEST_TIMEOUT_SECONDS) {
  const code = result?.error?.code;
  if (code === 'ETIMEDOUT') return `timeout after ${seconds} s; raise testTimeoutSeconds in domain.json`;
  if (code === 'ENOBUFS') return 'spawn error (test output exceeded the 10 MiB limit)';
  if (result?.error && result?.status === null && !result?.signal) return 'spawn error';
  if (result?.signal) return `signal ${result.signal}`;
  return `exit ${result?.status ?? 'unknown'}`;
}

/** Default limit for one declared test command; domain.json testTimeoutSeconds overrides it per repository. */
export const DEFAULT_TEST_TIMEOUT_SECONDS = 120;

/**
 * Declared test commands come from shared domain.json and run through a shell,
 * so each must be one the user accepted with gojo trust (or a trust prompt).
 * Never prompts: a non-interactive agent must not be able to accept it.
 */
function assertTestsTrusted(plan, ws, check) {
  const tests = activeRows(plan).filter((row) => row.test).map((row) => ({ ref: row.ref, path: row.testPath || row.ref, command: row.test }));
  const result = check({ stateDir: stateDir(), workspace: ws, tests, secrets: Object.values(readSecrets()) });
  if (!result) return;
  const names = result.untrusted.map((t) => {
    const ref = tests.find((x) => (x.path || '').replace(/^\/+|\/+$/g, '') === t.path)?.ref || t.path;
    return `${ref} (${t.command})`;
  });
  fail(`test command${names.length === 1 ? '' : 's'} not trusted: ${names.join(', ')}; ${result.reason}. Review with gojo trust --show, then run gojo trust; nothing was run, and ${NO_MUTATION}`);
}

/**
 * Run every declared test, in merge order, writing nothing. The first failure
 * stops later tests and aborts before any branch, PR or record mutation.
 */
function runDeclaredTests(plan, run, warnings) {
  const outcomes = new Map();
  for (const row of plan.repositories) {
    if (row.status === 'cleaned') {
      const outcome = { command: null, status: 'skipped-cleaned' };
      outcomes.set(row.ref, outcome);
      row.testResult = outcome;
      continue;
    }
    if (!row.test) {
      const outcome = { command: null, status: 'not-run' };
      outcomes.set(row.ref, outcome);
      row.testResult = outcome;
      if (!row.docs) warnings.push(`${row.ref}: tests not run; no test command is declared in domain.json`);
      continue;
    }
    const seconds = row.testTimeoutSeconds || DEFAULT_TEST_TIMEOUT_SECONDS;
    const result = run(row.test, [], {
      cwd: row.path, shell: true, env: process.env, encoding: 'utf8',
      timeout: seconds * 1000, maxBuffer: 10 * 1024 * 1024, windowsHide: true,
    });
    // Test output belongs to the user, never to the JSON result or the record.
    if (result?.stdout) process.stderr.write(String(result.stdout));
    if (result?.stderr) process.stderr.write(String(result.stderr));
    if (result?.error || result?.status !== 0) {
      fail(`${row.ref}: test command failed (${row.test}; ${testFailureReason(result, seconds)}); ${NO_MUTATION}`);
    }
    const outcome = { command: row.test, status: 'passed', ranAt: new Date().toISOString() };
    outcomes.set(row.ref, outcome);
    row.testResult = outcome;
  }
  return outcomes;
}

/** A test command may commit, switch branches or leave files behind: none of that may be pushed. */
function assertWorktreesUnchanged(plan) {
  for (const row of activeRows(plan)) {
    if (!row.trusted) continue;
    const head = gitText(row.path, ['rev-parse', '--verify', 'HEAD']);
    const branch = gitText(row.path, ['branch', '--show-current']);
    if (head === null || branch === null) fail(`${row.ref}: could not re-read the worktree state after tests; ${NO_MUTATION}`);
    if (head !== row.head) fail(`${row.ref}: the test command changed the worktree (HEAD moved while tests ran); ${NO_MUTATION}`);
    if (branch !== row.branch) fail(`${row.ref}: the test command changed the worktree (switched to ${branch || 'a detached HEAD'}); ${NO_MUTATION}`);
    const dirty = gitText(row.path, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--no-renames']);
    if (dirty === null) fail(`${row.ref}: could not re-read the worktree state after tests; ${NO_MUTATION}`);
    if (dirty) fail(`${row.ref}: the test command changed the worktree (it left uncommitted changes); ${NO_MUTATION}`);
  }
}

/** New work invalidates an older merge observation; clear it only after tests pass. */
function clearStaleMergeObservations(plan, record) {
  for (const row of activeRows(plan)) {
    const saved = savedRepository(record, row.ref);
    if (!saved.mergedPr?.head || saved.mergedPr.head === row.head) continue;
    delete saved.mergedPr;
    if (saved.finish) delete saved.finish.mergedAt;
  }
}

/** Record the passing tests (and drop a declaration that disappeared) before the first push. */
function checkpointTests(plan, record, outcomes, checkpoint) {
  for (const row of activeRows(plan)) {
    const saved = savedRepository(record, row.ref);
    saved.finish ||= { head: row.head };
    saved.finish.head = row.head;
    const outcome = outcomes.get(row.ref);
    // A passing run is recorded; an undeclared test is recorded as not-run so a
    // stale earlier success is never presented as current.
    saved.finish.test = outcome?.status === 'passed' ? outcome : { command: null, status: 'not-run' };
  }
  checkpoint();
}

function finishFor(saved, row) {
  saved.finish ||= { head: row.head };
  saved.finish.head = row.head;
  return saved.finish;
}

/** A newly pushed or created PR supersedes the branch's earlier merge observation. */
function clearMergedObservation(saved) {
  delete saved.mergedPr;
  if (saved.finish && typeof saved.finish === 'object' && !Array.isArray(saved.finish)) {
    delete saved.finish.mergedAt;
  }
}

/**
 * Apply/PR activity counters (lifecycle.mjs and metrics read them). They are
 * touched only once the mutation phase begins, so a no-op apply or a failed
 * test gate leaves the record byte-identical. repeatApplies counts every
 * mutating apply after a task's first, including retries and review fixes; it
 * does not claim to identify interrupted-run recovery. A non-object value
 * written by something else is left alone rather than overwritten.
 */
function beginActivity(record) {
  if (record.activity === undefined || record.activity === null) record.activity = {};
  const activity = record.activity;
  if (typeof activity !== 'object' || Array.isArray(activity)) return null;
  const now = new Date().toISOString();
  activity.applyAttempts = (Number(activity.applyAttempts) || 0) + 1;
  activity.firstApplyAt ||= now;
  activity.lastApplyAt = now;
  if (activity.applyAttempts > 1) activity.repeatApplies = (Number(activity.repeatApplies ?? activity.resumes) || 0) + 1;
  return activity;
}

const bump = (activity, key) => { if (activity) activity[key] = (Number(activity[key]) || 0) + 1; };

/** draftReason is decided when the PR is created and never rewritten on reuse. */
function createdDraftReason(plan) {
  if (plan.draft) return 'requested';
  return plan.mergeOrder.length > 1 ? 'multi-repo' : null;
}

function isAutomaticDraft(record, participant) {
  const finish = savedRepository(record, participant.ref).finish;
  return participant.draft === true && finish?.draftReason === 'multi-repo';
}

function isUnknownOriginDraft(record, participant) {
  const finish = savedRepository(record, participant.ref).finish;
  return participant.draft === true && finish?.draftReason == null;
}

/**
 * Execute a fresh, unblocked plan. Provider reads and all local validation are
 * completed first; if no write is needed this is a true no-op. Otherwise every
 * declared test passes before any push/create/edit/ready/record transition.
 */
export function applyFinishPlan(plan, record, ws, { run = spawnSync, trustCheck = untrustedTestCommands } = {}) {
  if (!plan.ok) fail(`refusing to apply a blocked plan:\n  - ${plan.problems.join('\n  - ')}`);
  const warnings = [];
  // Write-if-changed: the baseline is the record as loaded, and only real
  // content changes (never the `updated` timestamp alone) reach the disk.
  let baseline = comparable(record);
  const checkpoint = () => {
    if (comparable(record) === baseline) return false;
    record.updated = new Date().toISOString();
    writeTaskRecord(ws, record);
    baseline = comparable(record);
    return true;
  };

  // Full defensive preflight: nothing below may discover a problem after a push.
  for (const row of plan.repositories) {
    if (row.status === 'cleaned') continue;
    if (!row.trusted) fail(`${row.ref}: the recorded worktree is not trusted; nothing was applied`);
    const types = new Set(row.actions.map((action) => action.type));
    if (types.has('reconcile')) fail(`${row.ref}: origin/${row.branch} diverged; reconcile before applying`);
    if (types.has('manual-pr')) fail(`${row.ref}: this Git host has no supported PR tool; open the PR manually`);
    if (types.has('create-pr') && !baseBranch(row.baseRef)) fail(`${row.ref}: the task record has no base branch, so no PR can be opened`);
    // createPr re-checks reviewers, but only after pushes: refuse a bad
    // declaration here, before any test or mutation.
    for (const reviewer of row.reviewers || []) {
      if (typeof reviewer !== 'string' || !reviewer.trim() || reviewer.startsWith('-') || /[\0\r\n]/.test(reviewer)) {
        fail(`${row.ref}: unusable reviewer ${JSON.stringify(reviewer)} in domain.json; ${NO_MUTATION}`);
      }
    }
    row.testResult = savedRepository(record, row.ref).finish?.test || null;
  }

  const participants = new Map();
  const currentBodies = new Map();
  const created = [];
  const pushed = [];
  const pendingCreates = [];
  for (const row of plan.repositories) {
    const existing = existingParticipant(row);
    if (existing) participants.set(row.ref, existing);
    if (row.actions.some((action) => action.type === 'create-pr')) pendingCreates.push(row);
  }
  // Sibling sections name every selected open or merged PR in merge order;
  // abandoned or missing repositories never appear.
  const siblings = () => plan.mergeOrder.map((ref) => {
    const participant = participants.get(ref);
    if (participant) return { ref, url: participant.url };
    const row = plan.repositories.find((item) => item.ref === ref);
    if (row?.pr && ['open', 'merged'].includes(row.pr.state)) return { ref, url: row.pr.url };
    if (row?.status === 'cleaned') {
      // A cleaned repository's PR merged earlier; keep linking to it.
      const saved = record.repos.find((item) => item.ref === ref);
      const url = saved?.mergedPr?.url || saved?.pr?.url || null;
      if (url) return { ref, url };
    }
    return { ref, url: null };
  });

  // Read every reused description before deciding whether tests/mutations are
  // needed. This catches human edits and managed sections removed out of band.
  const linkFailures = [];
  const desiredBodies = new Map();
  for (const participant of participants.values()) {
    const body = readPrBody({ run, row: participant.row, pr: participant });
    currentBodies.set(participant.ref, body);
    const merged = mergeManagedPrSections(body, {
      changes: participant.row.changeSummary, tests: participant.row.testResult, siblings: siblings(),
    });
    desiredBodies.set(participant.ref, merged.body);
    if (merged.warning) {
      warnings.push(`${participant.ref}: ${merged.warning}`);
      linkFailures.push(participant.ref);
    }
  }

  const needsPush = plan.repositories.some((row) => row.actions.some((action) => action.type === 'push'));
  const needsBodyEdit = [...participants.keys()].some((ref) => desiredBodies.get(ref) !== currentBodies.get(ref));
  const automaticDrafts = plan.mergeOrder.length > 1 && !plan.draft;
  const needsReady = automaticDrafts && [...participants.values()].some((participant) => isAutomaticDraft(record, participant));
  for (const participant of participants.values()) {
    if (isUnknownOriginDraft(record, participant)) {
      warnings.push(`${participant.ref}: PR ${participant.id} remains a draft because its origin is unknown; review it and mark it ready manually`);
    }
  }
  const noOpTests = activeRows(plan).map((row) => ({
    repo: row.ref, command: row.test || row.testResult?.command || null,
    status: row.testResult?.status || 'not-run', ranAt: row.testResult?.ranAt,
  }));
  if (!needsPush && !pendingCreates.length && !needsBodyEdit && !needsReady) {
    return {
      schema: 1, applied: true, pushed: [], pullRequests: [], linkedPullRequests: [], warnings,
      testsRun: false, testsComplete: noOpTests.every((test) => test.status === 'passed'),
      tests: noOpTests, testResults: noOpTests,
    };
  }

  // The test gate: no record write, push or provider edit happens before this
  // whole block has succeeded, including the post-test worktree re-read.
  assertTestsTrusted(plan, ws, trustCheck);
  const outcomes = runDeclaredTests(plan, run, warnings);
  assertWorktreesUnchanged(plan);

  // Mutation phase. Provider and Git failures throw (softly) so the attempt
  // can be counted and checkpointed before the error is reported.
  const activity = beginActivity(record);
  let creating = false;
  try {
    softly(() => mutate());
  } catch (e) {
    bump(activity, 'applyFailures');
    if (creating) bump(activity, 'prCreateFailures');
    try { checkpoint(); } catch { /* report the original failure */ }
    throw e;
  }

  function mutate() {
    clearStaleMergeObservations(plan, record);
    checkpointTests(plan, record, outcomes, checkpoint);

    for (const row of plan.repositories) {
      if (!currentBodies.has(row.ref)) continue;
      const merged = mergeManagedPrSections(currentBodies.get(row.ref), {
        changes: row.changeSummary, tests: outcomes.get(row.ref), siblings: siblings(),
      });
      desiredBodies.set(row.ref, merged.body);
    }

    for (const row of plan.repositories) {
      if (row.status === 'cleaned') continue;
      const saved = savedRepository(record, row.ref);
      const types = new Set(row.actions.map((action) => action.type));
      if (types.has('push')) {
        const result = run('git', ['-C', row.path, 'push', '-u', 'origin', row.branch], { encoding: 'utf8', timeout: 120000 });
        if (result.error || result.status !== 0) fail(`git push for ${row.ref} failed: ${clean(result.stderr || result.error?.message || `exit ${result.status}`)}`);
        pushed.push(row.ref);
        row.unpushed = 0;
        clearMergedObservation(saved);
        finishFor(saved, row).pushedAt = new Date().toISOString();
        checkpoint();
      }
      if (types.has('create-pr')) {
        const draft = Boolean(plan.draft || plan.mergeOrder.length > 1);
        const body = renderInitialPrBody({ plan, row: { ...row, testResult: outcomes.get(row.ref) }, siblings: siblings() });
        bump(activity, 'prCreateAttempts');
        creating = true;
        const made = createPr({ run, plan, row, body, draft });
        creating = false;
        bump(activity, 'prCreateSuccesses');
        made.row = row;
        made.draft = draft;
        made.createdAt = made.pr.createdAt || made.pr.creationDate || new Date().toISOString();
        participants.set(row.ref, made);
        currentBodies.set(row.ref, body);
        saved.pr = made.pr;
        clearMergedObservation(saved);
        const finish = finishFor(saved, row);
        finish.prCreatedAt = new Date().toISOString();
        finish.draftReason = createdDraftReason(plan);
        finish.isDraft = draft;
        created.push(made);
        checkpoint();
      }
    }

    // Link existing and new siblings, including those reused from earlier runs.
    for (const participant of participants.values()) {
      const row = participant.row;
      const saved = savedRepository(record, row.ref);
      const body = mergeManagedPrSections(currentBodies.get(row.ref), {
        changes: row.changeSummary, tests: outcomes.get(row.ref), siblings: siblings(),
      });
      if (body.warning) {
        warnings.push(`${row.ref}: ${body.warning}`);
        linkFailures.push(row.ref);
        continue;
      }
      const finish = finishFor(saved, row);
      if (participant.draft !== null && participant.draft !== undefined) finish.isDraft = participant.draft === true;
      // A PR created by an earlier run whose create checkpoint was lost is
      // reused here: backfill when it was opened (never its draftReason).
      finish.prCreatedAt ||= participant.createdAt || participant.pr?.createdAt || participant.pr?.creationDate || new Date().toISOString();
      if (body.body !== currentBodies.get(row.ref)) {
        try {
          updatePrBody({ run, row, pr: participant, body: body.body });
        } catch (e) {
          warnings.push(`${row.ref}: PR ${participant.id} exists but its managed sections could not be updated: ${clean(e.message)}`);
          linkFailures.push(row.ref);
          continue;
        }
        currentBodies.set(row.ref, body.body);
        finish.linkedAt = new Date().toISOString();
        finish.bodyDigest = digest(body.body);
        finish.siblingDigest = siblingDigest(plan, siblings());
        saved.pr = participant.pr;
        checkpoint();
      } else if (!finish.linkedAt || finish.siblingDigest !== siblingDigest(plan, siblings()) || finish.bodyDigest !== digest(body.body)) {
        // Backfill checkpoints for an already-correct reused PR without issuing
        // a provider edit. This still follows the test gate above.
        finish.linkedAt ||= new Date().toISOString();
        finish.bodyDigest = digest(body.body);
        finish.siblingDigest = siblingDigest(plan, siblings());
        saved.pr = participant.pr;
        checkpoint();
      }
    }

    // Persist any backfill above (write-if-changed, so this is free otherwise).
    checkpoint();

    // Automatic multi-repo drafts become ready only once every sibling exists and
    // every managed update in this run succeeded. Explicitly requested drafts and
    // drafts of unknown provenance are never readied, and --draft never demotes.
    // A sibling is satisfied by an open PR, a merged one, or by having nothing to
  // ship at all (no commits ahead, no PR): it must not hold the others in
  // draft. Cleaned repositories are already excluded from activeRows.
  const everySiblingPresent = activeRows(plan).every((row) => participants.has(row.ref)
    || row.pr?.state === 'merged' || (row.status === 'nothing-to-ship' && !row.pr));
    if (automaticDrafts && everySiblingPresent && !linkFailures.length) {
      for (const participant of participants.values()) {
        if (!isAutomaticDraft(record, participant)) continue;
        const saved = savedRepository(record, participant.ref);
        const finish = finishFor(saved, participant.row);
        if (!finish.linkedAt) {
          warnings.push(`${participant.ref}: PR ${participant.id} remains a draft because its sibling links are not complete`);
          continue;
        }
        try {
          readyPr({ run, row: participant.row, pr: participant });
        } catch (e) {
          warnings.push(`${participant.ref}: PR ${participant.id} could not be marked ready (re-run gojo finish --apply to retry): ${clean(e.message)}`);
          continue;
        }
        participant.draft = false;
        participant.pr.isDraft = false;
        finish.isDraft = false;
        finish.readyAt = new Date().toISOString();
        saved.pr = participant.pr;
        checkpoint();
      }
    } else if (automaticDrafts && [...participants.values()].some((participant) => isAutomaticDraft(record, participant))) {
      for (const participant of participants.values()) {
        if (isAutomaticDraft(record, participant)) {
          warnings.push(`${participant.ref}: PR ${participant.id} remains a draft until every sibling pull request exists and all managed sections are linked`);
        }
      }
    }

  }

  const tests = activeRows(plan).map((row) => ({ repo: row.ref, ...(outcomes.get(row.ref) || { command: null, status: 'not-run' }) }));
  return {
    schema: 1, applied: true, pushed,
    pullRequests: created.map((pr) => ({ repo: pr.ref, provider: pr.provider, id: pr.id, url: pr.url, draft: pr.draft })),
    linkedPullRequests: [...participants.values()].map((pr) => ({ repo: pr.ref, provider: pr.provider, id: pr.id, url: pr.url, draft: pr.draft })),
    warnings,
    testsRun: tests.some((test) => test.status === 'passed'),
    testsComplete: tests.every((test) => test.status === 'passed'),
    tests, testResults: tests,
  };
}
