import * as fs from 'node:fs';
import * as path from 'node:path';
import * as log4js from 'log4js';
import { Diagnostic, DiagnosticCategory, formatDiagnosticWithColorAndContext } from './diagnostic';

import { Code, JsiiDiagnostic } from './jsii-diagnostic';
import { isSilenced } from './warnings';

/**
 * Name of the logger for cli errors
 */
export const CLI_LOGGER = 'jsii/cli';
/**
 * Name of the logger for diagnostics information
 */
export const DIAGNOSTICS = 'diagnostics';
/**
 * Diagnostic code for JSII-generated messages.
 */
export const JSII_DIAGNOSTICS_CODE = 9999;

/**
 * Obtains the relevant logger to be used for a given diagnostic message.
 *
 * @param logger     the ``log4js.Logger`` to use for emitting the message.
 * @param diagnostic the message for which a logger is requested.
 *
 * @returns a logger method of the ``logger`` for the appropriate level.
 */
export function diagnosticsLogger(
  logger: log4js.Logger,
  diagnostic: Diagnostic,
): ((message: any, ...args: any[]) => void) | undefined {
  switch (diagnostic.category) {
    case DiagnosticCategory.Error:
      if (!logger.isErrorEnabled()) {
        return undefined;
      }
      return logger.error.bind(logger);
    case DiagnosticCategory.Warning:
      if (!logger.isWarnEnabled()) {
        return undefined;
      }
      return logger.warn.bind(logger);
    case DiagnosticCategory.Message:
      if (!logger.isDebugEnabled()) {
        return undefined;
      }
      return logger.debug.bind(logger);
    case DiagnosticCategory.Suggestion:
    default:
      if (!logger.isTraceEnabled()) {
        return undefined;
      }
      return logger.trace.bind(logger);
  }
}

/**
 * Formats a diagnostic message with color and context, if possible.
 *
 * @param diagnostic  the diagnostic message ot be formatted.
 * @param projectRoot the root of the TypeScript project.
 *
 * @returns a formatted string.
 */
export function formatDiagnostic(diagnostic: Diagnostic, projectRoot: string) {
  if (JsiiDiagnostic.isJsiiDiagnostic(diagnostic)) {
    // Ensure we leverage pre-rendered diagnostics where available.
    return diagnostic.format(projectRoot);
  }
  return _formatDiagnostic(diagnostic, projectRoot);
}

/**
 * Formats a diagnostic message with color and context, if possible. Users
 * should use `formatDiagnostic` instead, as this implementation is intended for
 * internal usafe only.
 *
 * @param diagnostic  the diagnostic message ot be formatted.
 * @param projectRoot the root of the TypeScript project.
 *
 * @returns a formatted string.
 */
export function _formatDiagnostic(diagnostic: Diagnostic, projectRoot: string) {
  const message = formatDiagnosticWithColorAndContext(diagnostic, projectRoot);

  if (!JsiiDiagnostic.isJsiiDiagnostic(diagnostic)) {
    return message;
  }

  // This is our own diagnostics, so we'll format appropriately (replacing TS#### with JSII####).
  const formatted = message.replace(
    ` TS${JSII_DIAGNOSTICS_CODE}: `,
    ` JSII${String(diagnostic.jsiiCode).padStart(4, '0')}: `,
  );
  const diagName = Code.lookup(diagnostic.jsiiCode)?.name;
  if (diagName) {
    // Insert the diagnostic name after the message text on the first line
    const firstNewline = formatted.indexOf('\n');
    if (firstNewline !== -1) {
      return `${formatted.slice(0, firstNewline)} [${diagName}]${formatted.slice(firstNewline)}`;
    }
    return formatted.trimEnd() + ` [${diagName}]\n`;
  }
  return formatted;
}

export function logDiagnostic(diagnostic: Diagnostic, projectRoot: string) {
  if (isSilenced(diagnostic)) {
    return;
  }
  const logFunc = diagnosticsLogger(log4js.getLogger(DIAGNOSTICS), diagnostic);
  if (!logFunc) {
    return;
  }
  logFunc(formatDiagnostic(diagnostic, projectRoot).trim());
}

/**
 * Format a compilation summary with status line and counts line.
 */
export function formatCompilationSummary(
  diagnostics: readonly Diagnostic[],
  emitSkipped: boolean,
  elapsedMs: number,
): string {
  let errors = 0;
  let warnings = 0;
  let silenced = 0;
  for (const d of diagnostics) {
    if (d.category === DiagnosticCategory.Error) {
      errors++;
    } else if (d.category === DiagnosticCategory.Warning) {
      if (isSilenced(d)) {
        silenced++;
      } else {
        warnings++;
      }
    }
  }

  let status: string;
  if (!emitSkipped) {
    status = warnings > 0 ? '✨ Successful with warnings' : '✨ Successful';
  } else if (errors === 0 && warnings > 0) {
    // Without errors, the build failed because --fail-on-warnings treats the warnings as errors.
    status = '❌ Failed with warnings treated as errors';
  } else {
    status = '❌ Failed with errors';
  }

  const parts = [`Errors: ${errors}`, `Warnings: ${warnings}${silenced > 0 ? ` (+${silenced} silenced)` : ''}`];
  parts.push(`Time: ${(elapsedMs / 1000).toFixed(2)}s`);

  return `\n${status}\n${parts.join(' | ')}`;
}

const PERSON_REGEX = /^\s*(.+?)(?:\s*<([^>]+)>)?(?:\s*\(([^)]+)\))?\s*$/;
/**
 * Parses a string-formatted person entry from `package.json`.
 * @param value the string-formatted person entry.
 *
 * @example
 *  parsePerson("Barney Rubble <b@rubble.com> (http://barnyrubble.tumblr.com/)");
 *  // => { name: "Barney Rubble", email: "b@rubble.com", url: "http://barnyrubble.tumblr.com/" }
 */
export function parsePerson(value: string) {
  const match = PERSON_REGEX.exec(value);
  if (!match) {
    throw new JsiiError(`Invalid stringified "person" value: ${value}`);
  }
  const [, name, email, url] = match;
  const result: { name: string; email?: string; url?: string } = {
    name: name.trim(),
  };
  if (email) {
    result.email = email.trim();
  }
  if (url) {
    result.url = url.trim();
  }
  return result;
}

const REPOSITORY_REGEX = /^(?:(github|gist|bitbucket|gitlab):)?([A-Za-z\d_-]+\/[A-Za-z\d_-]+)$/;
export function parseRepository(value: string): { url: string } {
  const match = REPOSITORY_REGEX.exec(value);
  if (!match) {
    return { url: value };
  }
  const [, host, slug] = match;
  switch (host ?? 'github') {
    case 'github':
      return { url: `https://github.com/${slug}.git` };
    case 'gist':
      return { url: `https://gist.github.com/${slug}.git` };
    case 'bitbucket':
      return { url: `https://bitbucket.org/${slug}.git` };
    case 'gitlab':
      return { url: `https://gitlab.com/${slug}.git` };
    default:
      throw new JsiiError(`Unknown repository hosting service: ${host}`);
  }
}

const ANSI_REGEX =
  // eslint-disable-next-line no-control-regex
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

export function stripAnsi(x: string): string {
  return x.replace(ANSI_REGEX, '');
}

/**
 * Maps the provided type to stip all `readonly` modifiers from its properties.
 */
export type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

/**
 * Throws an error that is intended as CLI output.
 */
export class JsiiError extends Error {
  /**
   * An expected error that can be nicely formatted where needed (e.g. in CLI output)
   * This should only be used for errors that a user can fix themselves.
   *
   * @param message The error message to be printed to the user.
   * @param showHelp Print the help before the error.
   */
  constructor(public override readonly message: string, public readonly showHelp = false) {
    super(message);
    Object.setPrototypeOf(this, JsiiError.prototype);
  }
}

/**
 * Returns the parent namespace of a fully qualified name.
 * E.g. "aws-cdk-lib.aws_s3.Bucket" returns "aws-cdk-lib.aws_s3".
 */
export function parentFqn(fqn: string): string {
  return fqn.substring(0, fqn.lastIndexOf('.'));
}

/**
 * A file path with `/` separators. jsii writes paths with `/` into assemblies, generated files and messages on every
 * platform, so that they are the same on Windows as elsewhere.
 */
export function posixPath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

/**
 * The path from `from` to `to`, with `/` separators, compared as real paths. The same directory can have several
 * absolute paths (through a symlink such as macOS' `/var`, or a Windows 8.3 short name such as `RUNNER~1`), and the
 * relative path between two spellings of it goes all the way up to the file system root. Neither path has to exist.
 */
export function relativeRealPath(from: string, to: string): string {
  return posixPath(path.relative(realPathOfExisting(from), realPathOfExisting(to)));
}

/**
 * The real path of `p`, also when `p` does not exist (yet): the real path of its closest existing ancestor, followed by
 * the rest of `p`.
 */
function realPathOfExisting(p: string): string {
  const rest: string[] = [];
  let current = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(p);
      }
      rest.push(path.basename(current));
      current = parent;
    }
  }
}
