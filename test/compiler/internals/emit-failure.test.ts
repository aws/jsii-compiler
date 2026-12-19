import * as log4js from 'log4js';

import { DiagnosticCategory } from '../../../src/diagnostic';
import { compileJsiiForTest } from '../../../src/helpers';

// What the compiler does when the emit after the assembly fails, and the timing it reports when it is asked to.

let failEmit = false;
jest.mock('../../../src/emitter', () => {
  const actual = jest.requireActual('../../../src/emitter');
  return {
    ...actual,
    emitProject: (...args: unknown[]) => {
      if (failEmit) {
        throw new Error('boom');
      }
      return actual.emitProject(...args);
    },
  };
});

function record(): () => string[] {
  log4js.configure({
    appenders: { recorded: { type: 'recording' } },
    categories: { default: { appenders: ['recorded'], level: 'info' } },
  });
  return () =>
    log4js
      .recording()
      .replay()
      .map((event) => `[${event.level.levelStr}] ${event.data.join(' ')}`);
}

afterEach(() => {
  failEmit = false;
  delete process.env.JSII_TS7_TIMING;
  log4js.recording().reset();
  log4js.configure({
    appenders: { recorded: { type: 'recording' } },
    categories: { default: { appenders: ['recorded'], level: 'off' } },
  });
});

// Compiles a project (public input); only the throw of the emit is injected: no project makes the emit pipeline fail
// with a plain error, so the mock of `emitProject` is how this path is reached.
test('reports an error when the emit pipeline throws', async () => {
  failEmit = true;
  const lines = record();

  const result = await compileJsiiForTest('export class A {}', { captureDiagnostics: true });

  expect(result.type).toBe('failure');
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      category: DiagnosticCategory.Error,
      code: 0,
      messageText: 'ts backend: emit pipeline failed: boom',
    }),
  );
  expect(lines()).toContainEqual(expect.stringMatching(/^\[ERROR\] ts backend: emit pipeline failed: Error: boom/));
  expect(lines()).toContainEqual('[ERROR] Compilation errors prevented the JSII assembly from being created');
});

test('logs the requests to the TypeScript process when asked to', async () => {
  process.env.JSII_TS7_TIMING = '1';
  const lines = record();

  await compileJsiiForTest('export class A {}');

  expect(lines()).toContainEqual(
    expect.stringMatching(/^\[INFO\] ts timing: requests=\d+ roundTripMs=\d+ serverTimeMs=/),
  );
});
