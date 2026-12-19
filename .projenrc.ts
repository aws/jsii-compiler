import { javascript, JsonFile, JsonPatch, github, typescript, YamlFile } from 'projen';
import { BuildWorkflow } from './projenrc/build-workflow';
import { JsiiCalcFixtures } from './projenrc/fixtures';
import { ReleaseWorkflow } from './projenrc/release';
import { PREVIEW_RELEASES, SUPPORT_POLICY, SupportPolicy } from './projenrc/support';
import { UpdateIntegPackage } from './projenrc/update-integ-package';
import { UpgradeDependencies } from './projenrc/upgrade-dependencies';
import { BASE_COMPILER_OPTIONS, convertForJson } from './src/tsconfig/compiler-options';
import generated from './src/tsconfig/rulesets/generated.public';
import minimal from './src/tsconfig/rulesets/minimal.public';
import strict from './src/tsconfig/rulesets/strict.public';

//  See 'projenrc/support.ts' for TypeScript versions we are tracking.
//  To add a new TypeScript version, follow the complete process documented in:
//  .kiro/steering/new-typescript-release.md

const workflowNodeVersion = 'lts/*';

const project = new typescript.TypeScriptProject({
  name: 'jsii',
  license: 'Apache-2.0',
  authorName: 'Amazon Web Services',
  authorUrl: 'https://aws.amazon.com',
  homepage: 'https://aws.github.io/jsii',
  repository: 'https://github.com/aws/jsii-compiler.git',

  projenrcTs: true,
  runner: typescript.TypeScriptRunner.tsx({ typeCheck: true }),

  packageManager: javascript.NodePackageManager.YARN_BERRY,
  yarnBerryOptions: {
    // Yarn patches `typescript` on install to support Plug'n'Play. Before 4.17.1, that patch fails on TypeScript 7,
    // which no longer ships the JavaScript compiler files the patch edits.
    version: '4.18.1',
    yarnRcOptions: {
      nodeLinker: javascript.YarnNodeLinker.NODE_MODULES,
    },
  },

  pullRequestTemplateContents: [
    '',
    '',
    '---',
    '',
    'By submitting this pull request, I confirm that my contribution is made under the terms of the [Apache 2.0 license].',
    '',
    '[Apache 2.0 license]: https://www.apache.org/licenses/LICENSE-2.0',
  ],

  autoDetectBin: true,

  minNodeVersion: '22.13.0', // Node.js 22 LTS
  tsconfig: {
    compilerOptions: {
      // @see https://github.com/microsoft/TypeScript/wiki/Node-Target-Mapping
      lib: ['es2023'],
      target: 'ES2023',

      noImplicitOverride: true,
      skipLibCheck: true,
      moduleResolution: javascript.TypeScriptModuleResolution.NODE_NEXT,
      module: 'node20',
      isolatedModules: true,

      sourceMap: true,
      inlineSourceMap: false,
      inlineSources: true,
    },
  },
  tsconfigDev: {
    compilerOptions: {
      moduleResolution: 'nodenext' as javascript.TypeScriptModuleResolution,
      module: 'node20',
    },
  },

  prettier: true,
  prettierOptions: {
    ignoreFile: false,
    settings: {
      bracketSpacing: true,
      printWidth: 120,
      quoteProps: javascript.QuoteProps.CONSISTENT,
      semi: true,
      singleQuote: true,
      tabWidth: 2,
      trailingComma: javascript.TrailingComma.ALL,
    },
  },

  jestOptions: {
    configFilePath: 'jest.config.json',
    jestConfig: {
      moduleFileExtensions: ['ts', 'tsx', 'js', 'json'],
      globalSetup: '<rootDir>/projenrc/jest-global-setup.ts',
      setupFilesAfterEnv: ['<rootDir>/projenrc/jest-setup.ts'],
      // Count every file in src/, including the ones no test loads.
      collectCoverageFrom: ['src/**/*.ts'],
      // Set a little below the measured values (v8 provider), so a real drop fails the tests.
      // TypeScript 7: measured on preview/v7.1, src/ only, on Node 26: statements 97.45, branches 92.08, functions 99.2.
      // Branches are set 1 lower, as the CI jobs (node 22, 24 and 26) differ in branches.
      coverageThreshold: { statements: 97, lines: 97, functions: 98.5, branches: 91 },
      watchPathIgnorePatterns: [
        // NB: Those are regexes...
        '<rootDir>/fixtures/\\..*',
        '<rootDir>/fixtures/node_modules',
        '<rootDir>/fixtures/.*\\.d\\.ts',
        '<rootDir>/fixtures/.*\\.js',
        '<rootDir>/fixtures/.*\\.map',
      ],
    },
    junitReporting: false,
  },
  typecheckTests: true,

  buildWorkflow: false, // We have our own build workflow (need matrix test)
  release: false, // We have our own release workflow
  defaultReleaseBranch: 'main',
  workflowNodeVersion,

  autoApproveUpgrades: true,
  autoApproveOptions: {
    allowedUsernames: ['aws-cdk-automation', 'github-bot'],
  },

  depsUpgrade: false, // We have our own custom upgrade workflow

  vscode: true,
});

// PR validation should run on merge group, too...
(project.tryFindFile('.github/workflows/pull-request-lint.yml')! as YamlFile).patch(
  JsonPatch.add('/on/merge_group', {}),
  JsonPatch.add(
    '/jobs/validate/steps/0/if',
    "github.event == 'pull_request' || github.event_name == 'pull_request_target'",
  ),
);

new UpgradeDependencies(project, {
  cooldown: 3,
  workflowOptions: {
    branches: [
      'main',
      ...Object.entries(SUPPORT_POLICY.maintenance).flatMap(([version, until]) => {
        if (Date.now() > until.getTime()) {
          return [];
        }
        return [`maintenance/v${version}`];
      }),
      ...PREVIEW_RELEASES.map((version) => `preview/v${version}`),
    ],
    labels: ['auto-approve'],
  },
});

project.tsconfig?.file?.patch(
  JsonPatch.add('/compilerOptions/composite', true),
  JsonPatch.add('/compilerOptions/declarationMap', true),
);
project.tryFindObjectFile('projenrc/tsconfig.json')?.patch(
  // projenrc/support.ts needs these files
  JsonPatch.add('/include/-', '../src/support-types.ts'),
  // the base tsconfigs are generated from the tsconfig rule sets
  JsonPatch.add('/include/-', '../src/case.ts'),
  JsonPatch.add('/include/-', '../src/tsconfig/compiler-options.ts'),
  JsonPatch.add('/include/-', '../src/tsconfig/validator.ts'),
  JsonPatch.add('/include/-', '../src/tsconfig/rulesets/*.ts'),
  JsonPatch.add('/include/-', '../src/compiler-host.ts'),
  JsonPatch.add('/include/-', '../src/pipe-transport.ts'),
  JsonPatch.add('/include/-', '../src/tsconfig/index.ts'),
  // projenrc/jest-global-setup.ts runs the code generator
  JsonPatch.add('/include/-', '../build-tools/code-gen.ts'),
);

// Don't show .gitignore'd files in the VSCode explorer
project.vscode!.settings.addSetting('explorer.excludeGitIgnore', true);
// Use the TypeScript SDK from the project dependencies
project.vscode!.settings.addSetting('typescript.tsdk', 'node_modules/typescript/lib');
// Format-on-save using ESLint
project.vscode!.extensions.addRecommendations('dbaeumer.vscode-eslint');
project.vscode!.settings.addSetting('editor.codeActionsOnSave', { 'source.fixAll.eslint': 'explicit' });
project.vscode!.settings.addSetting('eslint.validate', ['typescript']);

// Base tsconfigs for the `extends` option of a user-provided tsconfig, generated from the validation rule sets.
const baseTsconfigs = { strict, generated, minimal };
const baseTsconfigPath = (name: string) => `tsconfig-bases/tsconfig.${name}.json`;

// Exports map...
project.package.addField('exports', {
  '.': `./${project.package.entrypoint}`,
  './bin/jsii': './bin/jsii',
  './package.json': './package.json',
  './common': './lib/common/index.js',
  ...Object.fromEntries(
    Object.keys(baseTsconfigs).map((name) => [`./tsconfig.${name}.json`, `./${baseTsconfigPath(name)}`]),
  ),
});

// Code imports TypeScript as `#typescript`, so switching it back to the plain `typescript` package later only needs
// a change here.
project.package.addField('imports', {
  '#typescript': '@typescript/native',
  '#typescript/*': '@typescript/native/*',
});

// The compiler depends on TypeScript 7 under the `@typescript/native` alias. The plain `typescript` dev dependency is
// TypeScript 6, for typescript-eslint, which needs the TypeScript 6 compiler API.
project.addDevDeps('typescript@~6.0');

// Both TypeScript packages provide a `tsc` binary, and which one a bare `tsc` resolves to depends on how the task is
// started: `npx projen` gets TypeScript 7, but `yarn build` and `yarn release` get TypeScript 6. Point every `tsc` step
// at the TypeScript 7 binary so all of them compile with the same version.
const TSC = 'node_modules/@typescript/native/bin/tsc';

// Each base tsconfig sets the options its rule set requires, with the values of the tsconfig jsii generates.
const generatedCompilerOptions = convertForJson(BASE_COMPILER_OPTIONS);
for (const [name, ruleSet] of Object.entries(baseTsconfigs)) {
  const fields = new Set(ruleSet.requiredFields);
  const missing = [...fields].filter((field) => !(field in generatedCompilerOptions));
  if (missing.length > 0) {
    throw new Error(`${baseTsconfigPath(name)}: no generated value for required option(s) ${missing.join(', ')}`);
  }
  new JsonFile(project, baseTsconfigPath(name), {
    editGitignore: false,
    marker: false,
    obj: {
      compilerOptions: Object.fromEntries(
        Object.entries(generatedCompilerOptions).filter(([field]) => fields.has(field)),
      ),
    },
  });
}

// Run tests with swc instead of ts-jest. swc doesn't type-check, so the test suite is type-checked with `tsc` before
// the tests run (see `typecheckTests`).
project.deps.removeDependency('ts-jest');
project.addDevDeps('@swc/core', '@swc/jest');
if (project.jest?.config) {
  project.jest.config.transform ??= {};
  project.jest.config.transform['^.+\\.[t]sx?$'] = [
    '@swc/jest',
    {
      jsc: {
        parser: { syntax: 'typescript' },
        target: 'es2023',
      },
    },
  ];
}

// Add fixtures & other exemptions to npmignore
project.npmignore?.addPatterns(
  '/.*',
  '/AGENTS.md',
  '/CODE_OF_CONDUCT.md',
  '/CONTRIBUTING.md',
  '/build-tools/',
  '/fixtures/',
  '/logo/',
  '/projenrc/',
  '*.tsbuildinfo',
  '*.d.ts.map', // Declarations map aren't useful in published packages.
);

project.addDeps(
  '@jsii/check-node',
  '@jsii/spec',
  '@microsoft/tsdoc',
  'case',
  'chalk@^4',
  'fast-deep-equal',
  'log4js',
  'semver',
  'semver-intersect',
  'spdx-license-list',
  '@typescript/native@npm:typescript@7.1.2',
  'yargs',
);

project.addDevDeps(
  '@actions/core',
  '@actions/github',
  '@types/clone',
  '@types/deep-equal',
  '@types/lockfile',
  '@types/semver',
  'clone',
  'eslint-plugin-unicorn',
  'fast-check',
  'jsii-1.x@npm:jsii@1',
  'lockfile',
  'tsx',
  'glob',
);

project.preCompileTask.exec('tsx build-tools/code-gen.ts', {
  name: 'code-gen',
});
project.gitignore.addPatterns('/src/version.ts', '/jsii-outdir/', '/test/negatives/.*');
project.gitignore.exclude('.DS_Store', '.lock');

// Exclude negatives from tsconfig and eslint...
// (paths in the test tsconfig are relative to test/)
project.tsconfigDev.addExclude('negatives/**/*.ts');
// The root tsconfig is composite, so the test project must list the src files that tests import
project.tsconfigDev.addInclude('../src/**/*.ts');
project.eslint?.addIgnorePattern('test/negatives/**/*.ts');
// Treat `#typescript` as internal. It resolves to the TypeScript 7 package, which is named `typescript` and would be
// mistaken for the TypeScript 6 dev dependency.
project.tryFindObjectFile('.eslintrc.json')?.patch(JsonPatch.add('/settings/import~1internal-regex', '^#'));

// Customize ESLint rules
project.tsconfigDev.addInclude('build-tools/**/*.ts');
// build-tools/*.ts are loose files not owned by a tsconfig project; allow the
// typescript-eslint project service to lint them via the default project
// (projen 0.101 switched eslint to `parserOptions.projectService`).
project.eslint?.allowDefaultProjectFiles('build-tools/code-gen.ts');
project.eslint!.rules!['no-bitwise'] = ['off']; // The TypeScript compiler API leverages some bit-flags.
project.eslint!.rules!.quotes = ['error', 'single', { avoidEscape: true, allowTemplateLiterals: true }];

// Add Unicorn rules (https://github.com/sindresorhus/eslint-plugin-unicorn#rules)
project.eslint?.addPlugins('unicorn');
project.eslint?.addRules({
  'unicorn/prefer-node-protocol': ['error'],
  'unicorn/no-array-for-each': ['error'],
  'unicorn/no-unnecessary-await': ['error'],
});

// Register jsii-calc stuff in the work stream
new JsiiCalcFixtures(project);

// Add Node.js version matrix test
new BuildWorkflow(project);

// Add support policy documents & release workflows
const supported = new SupportPolicy(project);
const releases = new ReleaseWorkflow(project, { workflowNodeVersion })
  .autoTag({
    releaseLine: SUPPORT_POLICY.current,
    preReleaseId: 'dev',
    runName: 'Auto-Tag Prerelease (default branch)',
    schedule: '0 0 * * 0,2-6', // Tuesday though sundays at midnight
  })
  .autoTag({
    releaseLine: SUPPORT_POLICY.current,
    runName: 'Auto-Tag Release (default branch)',
    schedule: '0 0 * * 1', // Mondays at midnight
  });

// We'll stagger release schedules so as to avoid everything going out at once.
let hour = 0;
for (const [version, branch] of Object.entries(supported.activeBranches(false))) {
  // Stagger schedules every 5 hours, rolling. 5 was selected because it's co-prime to 24.
  hour = (hour + 5) % 24;
  const tag = `v${version}`;
  releases
    .autoTag({
      releaseLine: version,
      preReleaseId: 'dev',
      runName: `Auto-Tag Prerelease (${tag})`,
      schedule: `0 ${hour} * * 0,2-6`, // Tuesday though sundays
      branch,
      nameSuffix: tag,
    })
    .autoTag({
      releaseLine: version,
      runName: `Auto-Tag Release (${tag})`,
      schedule: `0 ${hour} * * 1`, // Mondays
      branch,
      nameSuffix: tag,
    });
}

// Preview release lines only get dev pre-releases, never full releases.
for (const [version, branch] of Object.entries(supported.previewBranches)) {
  hour = (hour + 5) % 24;
  const tag = `v${version}`;
  releases.autoTag({
    releaseLine: version,
    preReleaseId: 'dev',
    runName: `Auto-Tag Prerelease (${tag} preview)`,
    schedule: `0 ${hour} * * 0,2-6`, // Tuesday though sundays
    branch,
    nameSuffix: tag,
  });
}

// Allow PR backports to all maintained versions
new github.PullRequestBackport(project, {
  branches: Object.values(supported.activeBranches()),
});

new UpdateIntegPackage(project);

for (const task of project.tasks.all) {
  for (const [index, step] of task.steps.entries()) {
    if (step.execArgs?.[0] === 'tsc') {
      // Run the script with `node`, as Windows can't run it by its shebang.
      task.updateStep(index, { ...step, execArgs: ['node', TSC, ...step.execArgs.slice(1)] });
    }
  }
}

project.synth();
