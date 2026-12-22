type ErrorSummary = { type: string; code?: string; frames: string[] };
export type FailureRecord = {
  time: string;
  level: 'error';
  event: 'request_failed';
  requestId: string;
  method: string;
  /** The route pattern, never the requested URL: URLs carry preview tokens and record IDs. */
  route: string;
  error: ErrorSummary;
};
export type FailureLog = (record: FailureRecord) => void;

export const logFailure: FailureLog = (record) => {
  process.stderr.write(`${JSON.stringify(record)}\n`);
};

/**
 * Describes an unexpected error without its message. Messages from PostgreSQL, schemas, and libraries can quote
 * stored content, connection details, or credentials, so only the type, a symbolic code, and code locations are kept.
 */
export function describeError(error: unknown): ErrorSummary {
  if (!(error instanceof Error)) return { type: 'NonError', frames: [] };
  const type = error.constructor.name;
  const code =
    'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : undefined;
  return { type: /^\w{1,64}$/.test(type) ? type : 'Error', ...(code ? { code } : {}), frames: stackFrames(error) };
}

function stackFrames(error: Error) {
  const stack = typeof error.stack === 'string' ? error.stack : '';
  // Skip past the message: it may contain lines that look like frames. If it cannot be located, trust nothing.
  const start = stack.indexOf(error.message);
  if (start < 0) return [];
  return stack
    .slice(start + error.message.length)
    .split('\n')
    .flatMap((line) => {
      const frame =
        /^\s+at (?:(?:async )?([\w$.<> ]{1,120}) (?:\[as [\w$.]+\] )?\()?(?:async )?((?:file:\/\/|node:|\/)[^()]*?):(\d+):(\d+)\)?$/.exec(
          line,
        );
      if (!frame) return [];
      const [, name, file = '', row, column] = frame;
      return [`${name ? `${name} ` : ''}${sourceName(file)}:${row}:${column}`];
    })
    .slice(0, 12);
}

/** Installation directories can name users and hosts; keep only the part inside the repository or bundle. */
function sourceName(file: string) {
  if (file.startsWith('node:')) return file;
  return (
    /\/((?:apps|packages|scripts|node_modules)\/(?!.*\/node_modules\/).*)$/.exec(file)?.[1] ??
    file.slice(file.lastIndexOf('/') + 1)
  );
}
