# ![jsii](https://raw.githubusercontent.com/aws/jsii-compiler/main/logo/png/128.png)

[![Join the chat at https://cdk.Dev](https://img.shields.io/static/v1?label=Slack&message=cdk.dev&color=brightgreen&logo=slack)](https://cdk.dev)
[![Build Status](https://github.com/aws/jsii-compiler/workflows/build/badge.svg)](https://github.com/aws/jsii-compiler/actions?query=workflow%3Abuild+branch%3Amain)
[![npm](https://img.shields.io/npm/v/jsii?logo=npm)](https://www.npmjs.com/package/jsii)
[![docker](https://img.shields.io/badge/docker-jsii%2Fsuperchain-brightgreen?logo=docker)](https://hub.docker.com/r/jsii/superchain)

## Overview

`jsii` allows code in any language to naturally interact with JavaScript classes. It is the technology that enables the
[AWS Cloud Development Kit][cdk] to deliver polyglot libraries from a single codebase!

[cdk]: https://github.com/aws/aws-cdk

A class library written in **TypeScript** can be used in projects authored in **TypeScript** or **Javascript** (as
usual), but also in **Python**, **Java**, **C#** (and other languages from the _.NET_ family), ...

## :gear: Support & Maintenance

Head over to our [documentation website](https://aws.github.io/jsii)!

Our _Maintenance & Support policy_ can be reviewed in [SUPPORT.md](./SUPPORT.md).
The current status of `jsii` compiler releases is:

| Release | Status      | EOS        | Comment                                                                                 |
| ------- | ----------- | ---------- | --------------------------------------------------------------------------------------- |
| `7.2.x` | Current     | TBD        | ![npm](https://img.shields.io/npm/v/jsii/v7.1-latest?label=jsii%40v7.2-latest&logo=npm) |
| `7.1.x` | Maintenance | TBD        | ![npm](https://img.shields.io/npm/v/jsii/v7.1-latest?label=jsii%40v7.1-latest&logo=npm) |
| `6.0.x` | Maintenance | 2027-12-31 | ![npm](https://img.shields.io/npm/v/jsii/v6.0-latest?label=jsii%40v6.0-latest&logo=npm) |
| `5.9.x` | Maintenance | 2027-01-01 | ![npm](https://img.shields.io/npm/v/jsii/v5.9-latest?label=jsii%40v5.9-latest&logo=npm) |

### :arrow_up: Upgrading to jsii 7.2

`jsii` 7.2 compiles your library with TypeScript 7.2, the native port of the TypeScript compiler (see the
[TypeScript 7.1 announcement][ts-7.1-announcement] for its background). For a library that builds with `jsii` 6.0,
you will get mostly the same `.jsii` assembly and JavaScript output, only faster.

`jsii` 7.2 reads doc comments with a new parser. It follows the [TSDoc](https://tsdoc.org) standard, plus the tags
`jsii` adds, such as `@jsii`, `@default` and `@stability`. Check that your doc comments follow it too.

A type that you export under another name (`export { X as Z }`) is now named after the export, `pkg.Z`. `jsii` 6.0 named
it after the declaration, `pkg.X`, which other languages could not load.

`jsii --watch` works differently. The TypeScript 7 API has no watch mode and no incremental builds, so `jsii` now
watches your files itself and runs a full build after every change. On large projects, rebuilds are slower than with
`jsii` 6.0, which only checked and emitted what a change affected. We hope to make rebuilds faster again once the
TypeScript 7 API supports it.

`jsii` 7.2 needs Node.js 22.13.0 or later.

`jsii` brings its own TypeScript 7 compiler and does not use the `typescript` package of your project. You can keep
TypeScript 6 there for tools that need it, such as `typescript-eslint`.

TypeScript 7 no longer accepts the options that TypeScript 6.0 deprecates, and no longer infers `rootDir`. The
`tsconfig.json` that `jsii` generates already handles both. If you provide your own, see the
[TypeScript 7.0 announcement][ts-7.0-announcement] for what to change.

We maintain `jsii` 6.0 until 2027-12-31. Stay on it if something in your build is not ready for TypeScript 7 yet.

[ts-7.0-announcement]: https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/
[ts-7.1-announcement]: https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/

## :question: Documentation

Head over to our [documentation website](https://aws.github.io/jsii) for a comprehensive documentation for all things jsii!
The jsii toolchain is spread out on multiple repositories:

- [aws/jsii-compiler](https://github.com/aws/jsii-compiler) is where the `jsii` compiler is maintained
- [aws/jsii-rosetta](https://github.com/aws/jsii-rosetta) is where the `jsii-rosetta` sample code transliteration tool
  is maintained
- [aws/jsii](https://github.com/aws/jsii) is where the rest of the toolchain is maintained, including `jsii-pacmak` and language `runtimes`

### :book: Blog Posts

Here's a collection of blog posts (in chronological order) related to `jsii`:

- **2020-01-11:** [How to Create CDK Constructs][mbonig-2020-01-11], by [Matthew Bonig][@mbonig]
- **2020-05-27:** [Generate Python, Java, and .NET software libraries from a TypeScript source][floydpink-2020-05-27], by [Hari Pachuveetil][@floydpink]
- **2020-12-23:** [How the jsii open source framework meets developers where they are][romain-2020-12-23], by [Romain Marcadier][@RomainMuller]

[mbonig-2020-01-11]: https://www.matthewbonig.com/2020/01/11/creating-constructs/
[floydpink-2020-05-27]:
  https://aws.amazon.com/fr/blogs/opensource/generate-python-java-dotnet-software-libraries-from-typescript-source/
[romain-2020-12-23]:
  https://aws.amazon.com/blogs/opensource/how-the-jsii-open-source-framework-meets-developers-where-they-are/
[@mbonig]: http://www.matthewbonig.com/
[@floydpink]: https://harimenon.com/
[@romainmuller]: https://github.com/RomainMuller

> :information_source: If you wrote blog posts about `jsii` and would like to have them referenced here, do not hesitate
> to file a pull request to add the links here!

## :triangular_ruler: Inspecting & Validating tsconfig

When you provide your own `tsconfig.json` (via `--tsconfig`), `jsii` validates its `compilerOptions` against a
rule set (`strict` by default). Two commands let you inspect those rule sets and
validate a configuration file directly, without running a full compilation.

### `jsii rules`

Prints the validation rules for a rule set, so you can see exactly what each setting enforces:

```sh
# Print the rules for the strict rule set
jsii rules strict

# Print the rules for all rule sets (strict, generated, minimal, off)
jsii rules
```

The output lists, per `compilerOptions` field, whether it must be present and what values are allowed (or disallowed),
and whether unknown options are rejected for that rule set.

### `jsii validate-tsconfig`

Validates an existing TypeScript configuration file against a rule set and reports any violations. It exits with a
non-zero status when validation fails, which makes it suitable for use in CI or pre-commit checks:

```sh
# Validate ./tsconfig.json against the strict rule set (the default)
jsii validate-tsconfig

# Validate a specific file
jsii validate-tsconfig tsconfig.dev.json

# Validate against a different rule set (--rule-set, alias -R)
jsii validate-tsconfig tsconfig.json --rule-set generated
jsii validate-tsconfig tsconfig.json -R minimal
```

The available rule sets are `strict`, `generated`, `minimal`, and `off`. They behave exactly as the `--validate-tsconfig`
option does during compilation. Use `jsii rules` to see what each set enforces.

### Base configurations

`jsii` ships a base configuration for the `strict`, `generated` and `minimal` rule sets that you can extend from your
own `tsconfig.json`. A config that only extends one of them passes the rule set of the same name:

```json
{
  "extends": "jsii/tsconfig.strict.json"
}
```

The available base configurations are `jsii/tsconfig.strict.json`, `jsii/tsconfig.generated.json` (the base compiler
options of the `tsconfig.json` jsii generates for you, without the settings derived from `jsii.tsc` such as `types`)
and `jsii/tsconfig.minimal.json`. As `jsii/tsconfig.generated.json` enables `incremental`, also set `tsBuildInfoFile`
in your own config when you extend it.

## :mute: Silencing Warnings

The `--silence-warnings` option allows you to suppress specific warnings from the compiler output. Silenced warnings
are still emitted internally (e.g. they are still part of the assembly), but are not printed to the console. When
`--fail-on-warnings` (`--Werr`) is set, silenced warnings are not treated as errors.

Warnings can be identified by JSII code, number, or diagnostic name:

```sh
# By full JSII code
jsii --silence-warnings JSII5018

# By number only
jsii --silence-warnings 5018

# By specific diagnostic name (the part after the slash)
jsii --silence-warnings reserved-word

# By full diagnostic name
jsii --silence-warnings language-compatibility/reserved-word

# By category (silences ALL warnings in that category)
jsii --silence-warnings language-compatibility

# Multiple warnings
jsii --silence-warnings reserved-word JSII5019
```

### Inline Suppression

Individual warnings can be suppressed directly in source code using the `@jsii suppress` directive. This is useful
when you want `--fail-on-warnings` enabled globally but need to allow specific instances of a warning.

Each directive accepts a single warning identifier using the same formats as `--silence-warnings`. An optional text after
the identifier is treated as an explanation comment. Use multiple directives to suppress multiple warnings:

```ts
export class MyClass {
  /**
   * @jsii suppress JSII5019 this name is intentional
   * @jsii suppress reserved-word
   */
  public myClass(): void { }
}
```

The suppression applies to the annotated declaration and all of its members. For example, a `@jsii suppress`
directive on a class will suppress matching warnings on all methods and properties within that class.

Only warnings that reference a source code location can be suppressed inline. Warnings not tied to a specific node
(e.g. `JSII0003` for a missing README) are not affected.

## :pencil2: Editor Support (Language Server)

`jsii` ships a language server that shows jsii warnings and errors in your editor while you type, with quick fixes. It
wraps the TypeScript language server, so everything TypeScript does keeps working.

### Visual Studio Code

Add these settings to `.vscode/settings.json` to use it with the TypeScript 7 support of VS Code:

```json
{
  "js/ts.experimental.useTsgo": true,
  "js/ts.tsdk.path": "./node_modules/jsii/tsdk"
}
```

Or these ones to use it with the built-in TypeScript 6 support:

```json
{
  "js/ts.tsdk.path": "./node_modules/jsii/tsdk/ts6/lib"
}
```

Then restart the TypeScript server.

### Other editors

Start `jsii --lsp --stdio` as the language server for TypeScript files.

The server caches its results in `node_modules/.cache/jsii/language-server`. Run the `Clear jsii cache and check all`
code action, or delete that directory, to clear it.

## :balance_scale: License

**jsii** is distributed under the [Apache License, Version 2.0][apache-2.0].

See [LICENSE](./LICENSE) and [NOTICE](./NOTICE) for more information.

[apache-2.0]: https://www.apache.org/licenses/LICENSE-2.0

## :gear: Contributing

See [CONTRIBUTING](./CONTRIBUTING.md) for contribution guidelines
