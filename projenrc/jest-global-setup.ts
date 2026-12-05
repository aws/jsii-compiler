// The tests load the compiler from src/, so they need no build. They do need the generated src/version.ts and the
// fixture packages linked under fixtures/node_modules, which the build would otherwise make.
import '../build-tools/code-gen';
import './prepare-fixtures';

export default function setup(): void {}
