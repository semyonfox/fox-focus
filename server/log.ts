// one JSON object per line on stdout, which Alloy ships to Loki and parses `level` from
type LogLevel = 'debug' | 'info' | 'warn' | 'error';
type LogFields = Record<string, string | number | boolean | null | undefined>;

export function log(level: LogLevel, message: string, fields: LogFields = {}): void {
  process.stdout.write(`${JSON.stringify({ ...fields, time: new Date().toISOString(), level, message })}\n`);
}

// error messages from providers can quote private data, so only the type, a code such as
// ERR_SQLITE_ERROR or ECONNREFUSED and an HTTP status leave the process
export function errorFields(error: unknown): LogFields {
  if (!(error instanceof Error)) return { error: typeof error };
  const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  return { error: error.name, error_code: code, error_status: status };
}
