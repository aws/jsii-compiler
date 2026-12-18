import * as fs from 'node:fs';
import * as path from 'node:path';

import { isJsiiProject } from './jsii-checker';

/** Finds the jsii project that a file belongs to, and remembers the answer for each directory. */
export class ProjectRoots {
  private readonly rootByDirectory = new Map<string, string | undefined>();

  /** `workspaceFolders` are the directories where the search upwards stops. */
  public constructor(private readonly workspaceFolders: readonly string[]) {}

  /**
   * The directory of the nearest `package.json` above `file`, when that package is a jsii project.
   * Files in `node_modules` belong to no project.
   */
  public of(file: string): string | undefined {
    return file.includes(`${path.sep}node_modules${path.sep}`) ? undefined : this.rootOfDirectory(path.dirname(file));
  }

  private rootOfDirectory(directory: string): string | undefined {
    if (!this.rootByDirectory.has(directory)) {
      this.rootByDirectory.set(directory, this.findRoot(directory));
    }
    return this.rootByDirectory.get(directory);
  }

  private findRoot(directory: string): string | undefined {
    if (fs.existsSync(path.join(directory, 'package.json'))) {
      return isJsiiProject(directory) ? directory : undefined;
    }
    const parent = path.dirname(directory);
    const atTop = parent === directory || this.workspaceFolders.includes(directory);
    return atTop ? undefined : this.rootOfDirectory(parent);
  }
}
