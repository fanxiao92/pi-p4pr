// Offline Pi entry for the CL walkthrough. Production never imports this file.
import { registerP4pr } from '../src/index.js';
import { p4Fixture } from './p4-fixture.mjs';

export default function demo(pi) {
  if (process.env.PI_P4PR_DISABLE_P4 !== '1' || process.env.PI_P4PR_CL_DEMO !== '1') {
    throw new Error('Start this fixture with tests/demo.mjs <cli> --cl.');
  }
  let fixture, cleanup;
  registerP4pr(pi, async (_cwd, options) => {
    fixture ??= p4Fixture({ after(fn) { cleanup = fn; } });
    return (await fixture).open(options);
  });
  pi.on('session_shutdown', async () => {
    await fixture;
    await cleanup?.();
    cleanup = fixture = undefined;
  });
}
