import { compileJsiiForTest } from '../../src';

// The "author" and "repository" attributes of package.json can be strings, in the forms npm documents.

async function assemblyWith(packageJson: Record<string, unknown>) {
  return (await compileJsiiForTest('export class Klass {}', { packageJson: packageJson as any })).assembly;
}

describe('an author string', () => {
  test.each([
    [
      'Jane Doe <jsii@amazon.com> (http://aws.amazon.com/)',
      { name: 'Jane Doe', email: 'jsii@amazon.com', url: 'http://aws.amazon.com/' },
    ],
    ['Jane Doe <jsii@amazon.com>', { name: 'Jane Doe', email: 'jsii@amazon.com' }],
    ['Jane Doe (http://aws.amazon.com/)', { name: 'Jane Doe', url: 'http://aws.amazon.com/' }],
    ['Jane Doe', { name: 'Jane Doe' }],
  ])('%j is read as the npm documentation says', async (author, expected) => {
    expect((await assemblyWith({ author })).author).toEqual({ ...expected, roles: ['author'] });
  });
});

// The host of a shorthand is fixed by jsii (src/utils.ts, parseRepository): bitbucket.org and gitlab.com are what
// "bitbucket:" and "gitlab:" stand for.
describe('a repository string', () => {
  test.each([
    ['aws/jsii-compiler', 'https://github.com/aws/jsii-compiler.git'],
    ['github:aws/jsii-compiler', 'https://github.com/aws/jsii-compiler.git'],
    ['gist:aws/11081aaa281', 'https://gist.github.com/aws/11081aaa281.git'],
    ['bitbucket:aws/jsii-compiler', 'https://bitbucket.org/aws/jsii-compiler.git'],
    ['gitlab:aws/jsii-compiler', 'https://gitlab.com/aws/jsii-compiler.git'],
  ])('%s is the URL %s', async (repository, url) => {
    expect((await assemblyWith({ repository })).repository).toEqual({ type: 'git', url });
  });

  test('that is not a shorthand is the URL as it is', async () => {
    expect(
      (await assemblyWith({ repository: 'git://git-codecommit.us-east-1.amazonaws.com/v1/repos/jsii' })).repository,
    ).toEqual({
      type: 'git',
      url: 'git://git-codecommit.us-east-1.amazonaws.com/v1/repos/jsii',
    });
  });
});
