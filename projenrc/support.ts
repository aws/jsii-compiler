import { JsonFile, Project } from 'projen';
import type { ReleasesDocument } from '../src/support-types';

export const SUPPORT_POLICY: ReleasesDocument = {
  current: '7.1',
  maintenance: {
    // version: End-of-support date
    '5.0': new Date('2024-01-31'),
    '5.1': new Date('2024-02-28'),
    '5.2': new Date('2024-06-30'),
    '5.3': new Date('2024-10-15'),
    '5.4': new Date('2025-02-28'),
    '5.5': new Date('2025-05-15'),
    '5.6': new Date('2025-07-01'),
    '5.7': new Date('2025-09-15'),
    '5.8': new Date('2026-02-15'),
    '5.9': new Date('2027-01-01'),
    '6.0': new Date('2027-12-31'),
  },
};

/**
 * Release lines integrated on a `preview/vX.Y` branch ahead of becoming
 * current. They only get `dev` pre-releases, never full releases.
 */
export const PREVIEW_RELEASES: readonly string[] = ['7.2'];

export class SupportPolicy {
  /**
   * The branches for preview release lines.
   */
  public get previewBranches(): {
    [version: string]: string;
  } {
    return Object.fromEntries(PREVIEW_RELEASES.map((version) => [version, `preview/v${version}`]));
  }

  public get branches(): {
    [version: string]: string;
  } {
    const branches = {
      [SUPPORT_POLICY.current]: 'main',
    };

    for (const version of Object.keys(SUPPORT_POLICY.maintenance)) {
      branches[version] = `maintenance/v${version}`;
    }

    return branches;
  }

  public constructor(project: Project) {
    new JsonFile(project, 'releases.json', {
      allowComments: false,
      editGitignore: false,
      obj: SUPPORT_POLICY,
      readonly: true,
    });
  }

  /**
   * Get all actively maintained branches
   */
  public activeBranches(includeCurrent = true): {
    [version: string]: string;
  } {
    return Object.fromEntries(
      Object.entries(this.branches).filter(([version]) => {
        if (includeCurrent && version === SUPPORT_POLICY.current) {
          return true;
        }

        // check if branch is still maintained
        return Date.now() <= SUPPORT_POLICY.maintenance[version as any]?.getTime();
      }),
    );
  }
}
