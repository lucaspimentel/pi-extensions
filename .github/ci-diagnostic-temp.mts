import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { boundedExec, cwdInsideToplevel } from '../extensions/shared/bounded-spawn.ts';
import { buildChildEnv } from '../extensions/git-read/spawn.ts';
import { GLOBAL_OPTIONS } from '../extensions/git-read/validate.ts';
import { fixtureContext } from '../tests/guard-shell-fixture-policy.mts';
import { analyzeHostCommand } from '../extensions/guard/policy/shellast.ts';
import { explainHostShellCommand } from '../extensions/guard/policy/decision.ts';

const root = mkdtempSync(join(tmpdir(), 'ci-diag-'));
try {
  console.log('TEMP ROOT', root, 'REAL', realpathSync(root), 'NATIVE', realpathSync.native(root));
  console.log('GIT LOCATION', spawnSync('where.exe', ['git'], { encoding: 'utf8' }).stdout);
  console.log('GIT VERSION', spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout);
  const init = spawnSync('git', ['init', root], { encoding: 'utf8' });
  console.log('GIT INIT', init.status, init.stderr);
  const result = await boundedExec('git', [...GLOBAL_OPTIONS, 'rev-parse', '--show-toplevel'], buildChildEnv(), root);
  console.log('GIT GATE', JSON.stringify(result));
  console.log('GIT PATH CHECK', result.stdout.trim(), cwdInsideToplevel(root, result.stdout.trim()));
  const { config, replacements, expand } = fixtureContext(root);
  for (const key of ['{{CWD}}', '{{READ}}', '{{WRITE}}', '{{OUTSIDE}}']) mkdirSync(replacements[key], { recursive: true });
  for (const source of ['fixture-write x > {{OUTSIDE}}/approved', 'fixture-write x > {{WRITE}}/file']) {
    const command = expand(source);
    const analysis = await analyzeHostCommand(command);
    const policy = { profile: 'default', config, cwd: config.cwd, sandboxMode: 'full', interactive: true, workspaceLocked: false };
    console.log('SHELL DIAGNOSTIC', JSON.stringify({ command, cwd: config.cwd, writeRoots: config.writeRoots, rules: config.hostBash, analysis, explanation: explainHostShellCommand({ kind: 'host-shell', shell: 'host-bash', command }, policy, analysis) }));
  }
} finally { rmSync(root, { recursive: true, force: true }); }
