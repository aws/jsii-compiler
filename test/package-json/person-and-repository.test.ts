import { compileJsiiForTest } from '../../src';

// The "author" and "repository" attributes of package.json can be strings, in the forms npm documents.

function assemblyWith(packageJson: Record<string, unknown>) {
  return compileJsiiForTest('export class Klass {}', { packageJson: packageJson as any }).assembly;
}

describe('an author string', () => {
  test.each([
    [
      'Barney Rubble <b@rubble.com> (http://barnyrubble.tumblr.com/)',
      { name: 'Barney Rubble', email: 'b@rubble.com', url: 'http://barnyrubble.tumblr.com/' },
    ],
    ['Barney Rubble <b@rubble.com>', { name: 'Barney Rubble', email: 'b@rubble.com' }],
    [
      'Barney Rubble (http://barnyrubble.tumblr.com/)',
      { name: 'Barney Rubble', url: 'http://barnyrubble.tumblr.com/' },
    ],
    ['Barney Rubble', { name: 'Barney Rubble' }],
  ])('%j is read as the npm documentation says', (author, expected) => {
    expect(assemblyWith({ author }).author).toEqual({ ...expected, roles: ['author'] });
  });
});

describe('a repository string', () => {
  test.each([
    ['npm/npm', 'https://github.com/npm/npm.git'],
    ['github:user/repo', 'https://github.com/user/repo.git'],
    ['gist:user/11081aaa281', 'https://gist.github.com/user/11081aaa281.git'],
    ['bitbucket:user/repo', 'https://bitbucket.org/user/repo.git'],
    ['gitlab:user/repo', 'https://gitlab.com/user/repo.git'],
  ])('%s is the URL %s', (repository, url) => {
    expect(assemblyWith({ repository }).repository).toEqual({ type: 'git', url });
  });

  test('that is not a shorthand is the URL as it is', () => {
    expect(assemblyWith({ repository: 'git://example.com/repo.git' }).repository).toEqual({
      type: 'git',
      url: 'git://example.com/repo.git',
    });
  });
});
