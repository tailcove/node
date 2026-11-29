/** Syslog-style levels, matching the set the ingest endpoint normalizes to (see the log-ingestion skill). Unrecognized strings fall back to `info`, same as the server. */
export type LogLevel =
    | 'debug'
    | 'info'
    | 'notice'
    | 'warning'
    | 'error'
    | 'critical'
    | 'alert'
    | 'emergency';

export const LOG_LEVELS: readonly LogLevel[] = [
    'debug',
    'info',
    'notice',
    'warning',
    'error',
    'critical',
    'alert',
    'emergency',
];

export type LogContext = Record<string, unknown>;

/** Wire shape sent to the ingest endpoint — one JSON object per NDJSON line. */
export interface LogLine {
    message: string;
    level: LogLevel;
    context: LogContext;
    host: string;
    ts: string;
}

export interface TailcoveOptions {
    /** The source's ingest token. */
    token: string;
    /** Defaults to `https://ingest.tailcove.dev/api/v1/logs`. */
    endpoint?: string;
    /** Flush once this many records are buffered. Defaults to 50. */
    batchSize?: number;
    /** Flush once this many milliseconds have passed since the first buffered record. Defaults to 2000. */
    batchIntervalMs?: number;
    /** Milliseconds before a delivery attempt gives up. Defaults to 2000. */
    timeoutMs?: number;
    /** Merged into every line's context, underneath the per-call context. */
    context?: LogContext;
    /** Set `false` to keep the client silent — nothing is buffered or sent. Defaults to `true`. */
    enabled?: boolean;
    /** Called when a batch fails to send. Errors are otherwise dropped silently. */
    onError?: (error: unknown) => void;
    /** Set `false` to opt out of the automatic `beforeExit`/`SIGTERM` flush and manage shutdown yourself via `flush()`. Defaults to `true`. */
    flushOnShutdown?: boolean;
    /**
     * Mask passwords, tokens, API keys and other secrets in the message and context before a line leaves the
     * process (`password=…` becomes `password=[redacted]`, a JWT or an AWS key becomes `[key]`). Defaults to `true`.
     */
    maskSecrets?: boolean;
    /** Extra context and text key names to treat as secret, on top of the built-in ones (e.g. `['customer_ssn']`). Matched as whole names, ignoring case, `-`, `_`, `.` and spaces. */
    secretKeys?: string[];
    /**
     * Called with each line after masking, right before it's queued. Return the line (changed or not) to send it,
     * or `null` to drop it. If it throws or returns anything else (a missing `return` included), the error goes to
     * `onError` and the masked line is sent as it was.
     */
    beforeSend?: BeforeSend;
}

/** See `TailcoveOptions.beforeSend`. */
export type BeforeSend = (line: LogLine) => LogLine | null;
