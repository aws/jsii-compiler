import * as ts from 'typescript';
import { parseTsconfigJson } from '../../../src/tsconfig/read';

// jsii on TypeScript 6 reads these files with `ts.readConfigFile`, which parses them with
// `ts.parseConfigFileTextToJson`. The TypeScript 6 package is a dev dependency, so the results are compared directly.
describe('parseTsconfigJson', () => {
  test.each([
    ['a string with ",}" in it', '{ "compilerOptions": { "outDir": "a,}b" } }'],
    ['a string with ",]" in it', '{ "include": ["x,]y"] }'],
    ['a string with "//" and "/*" in it', '{ "a": "// not a comment", "b": "/* nor this */" }'],
    ['an escaped quote in a string', '{ "a": "say \\"hi\\",}" }'],
    ['trailing commas', '{ "a": [1, 2, ], "b": { "c": true, }, }'],
    ['comments', '{ // line\n "a": 1, /* block */ "b": [2 /* in */, ] }'],
    ['a trailing comma after a comment', '{ "a": [1, // last\n ] }'],
  ])('reads %s as TypeScript does', (_name, text) => {
    expect(parseTsconfigJson(text, 'tsconfig.json')).toEqual(
      ts.parseConfigFileTextToJson('tsconfig.json', text).config,
    );
  });
});
