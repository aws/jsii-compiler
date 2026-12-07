import { loadAssemblyFromPath } from '@jsii/spec';
import type { Compiler, NonBlockingWatchOptions } from '../src/compiler';

/** What the compiler reports when a build is complete. */
type Build = Parameters<NonNullable<NonBlockingWatchOptions['compilationComplete']>>[0];

const RETRY_EVERY_MS = 1_000;
const GIVE_UP_AFTER_MS = 30_000;

export interface WatchedCompiler {
  /**
   * Resolves with the first build, from the very start of the watch, that `accept`s.
   *
   * With `change`, only builds that finish after this call count. The change is made once and made again every second
   * until a build is accepted, because a file system may drop or delay the event of a change made right after the watch
   * started. Changes must therefore be safe to repeat.
   */
  nextBuild(accept?: (build: Build) => boolean, change?: () => void): Promise<Build>;
  /** Stops the watch and every wait still pending. Call it before the directory is removed. */
  close(): void;
}

export async function watchCompiler(compiler: Compiler): Promise<WatchedCompiler> {
  const builds: Build[] = [];
  const onBuild = new Set<() => void>();
  const stopWaiting = new Set<() => void>();

  const watch = await compiler.watch({
    nonBlocking: true,
    // Keep the console of the tests quiet.
    reportDiagnostics: () => undefined,
    reportWatchStatus: () => undefined,
    compilationComplete: (build) => {
      builds.push(build);
      for (const listener of onBuild) listener();
    },
  });

  return {
    nextBuild: (accept = () => true, change) =>
      new Promise((resolve, reject) => {
        let checked = change ? builds.length : 0;
        const check = () => {
          while (checked < builds.length) {
            const build = builds[checked++];
            if (accept(build)) {
              stop();
              resolve(build);
              return;
            }
          }
        };
        const retry = change && setInterval(change, RETRY_EVERY_MS);
        const giveUp = setTimeout(() => {
          stop();
          reject(new Error(`No accepted build in ${GIVE_UP_AFTER_MS / 1000}s; ${builds.length} builds were seen`));
        }, GIVE_UP_AFTER_MS);
        function stop() {
          clearInterval(retry);
          clearTimeout(giveUp);
          onBuild.delete(check);
          stopWaiting.delete(stop);
        }
        onBuild.add(check);
        stopWaiting.add(stop);
        change?.();
        check();
      }),
    close: () => {
      watch.close();
      for (const stop of stopWaiting) stop();
    },
  };
}

/** Whether the assembly in the directory has the type. An assembly that is being written counts as not there yet. */
export function assemblyHasType(directory: string, fqn: string): boolean {
  try {
    return fqn in loadAssemblyFromPath(directory).types!;
  } catch {
    return false;
  }
}
