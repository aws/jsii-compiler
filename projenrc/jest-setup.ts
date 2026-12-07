// Runs before each test file, in that file's own module registry.
import * as log4js from 'log4js';

// log4js listens for cluster messages every time it is loaded. Jest loads it again for each test file, so a worker that
// runs more than ten files warns about a memory leak. jsii never logs through a cluster, so turn the listener off.
log4js.configure({
  appenders: { out: { type: 'stdout' } },
  categories: { default: { appenders: ['out'], level: 'OFF' } },
  disableClustering: true,
});

// The watch-mode build summary goes to `console.log`. Keep test output clean; a test that checks the output spies again.
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
