import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { discussionFixture } from './thread-fixture.mjs';

// Run only the package under test. No fallback to the user's agent directory or P4PR session.
const cli = process.argv[2];
if (!cli && process.platform === 'win32') throw new Error('Windows: node tests/demo.mjs <Pi dist/bundle/cli.js>');
const mock = await discussionFixture();
try {
  const author = process.argv[3] === '--cl';
  const root = process.argv[3] && !author ? resolve(process.argv[3]) : fileURLToPath(new URL('../', import.meta.url));
  const entry = author ? join(root, 'tests/cl-demo.js') : root;
  const env = { ...mock.env, PI_P4PR_DISABLE_P4: '1', PI_P4PR_CL_DEMO: author ? '1' : '0' };
  for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TERM', 'COLORTERM', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(cli ? process.execPath : 'pi', [...(cli ? [cli] : []), '--agent-dir', mock.dir,
    '--offline', '--no-session', '--no-approve', '-ne', '-ns', '-np', '-nc', '-nt', '--no-mcp', '--no-themes',
    '-e', entry, '--skill', join(root, 'skills/p4pr/SKILL.md')], { stdio: 'inherit', env, cwd: mock.dir });
  const [code] = await once(child, 'exit');
  process.exitCode = code ?? 1;
  console.log(`Mock: ${mock.calls.length} requests; ${mock.calls.filter(c => c.method !== 'GET').length} non-GET`);
} finally {
  await mock.close();
}
