// Set "js/ts.tsdk.path" to the directory of this file, and VS Code's built-in TypeScript support starts it as its
// TypeScript server. It runs the tsserver.js of TypeScript 6 (the project's own, else VS Code's) and adds the
// diagnostics of jsii to those of TypeScript. VS Code shows the version of ../package.json.
require('../../../lib/language-server/tsserver-main.js').main(process.argv.slice(2));
