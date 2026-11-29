import type { LogContext } from './types.js';

/**
 * Secret masking, run on every line before it is queued, so a password or an
 * API key never leaves the process. The rules match the Tailcove server's own
 * `secrets` and `keys` masking, placeholders included:
 *
 * - **keys**: credentials known by their shape (JWTs, AWS access key ids,
 *   Stripe, GitHub, Slack and Google keys, private key blocks) become `[key]`;
 * - **secrets**: the value after a key that names a secret (`password=…`,
 *   `"token": "…"`, `Authorization: …`) becomes `[redacted]`;
 * - in a context, a key that names a secret loses its whole value, and every
 *   other string goes through the two text rules.
 *
 * Every scan is hand-written and makes one pass, with each value capped, so
 * the cost stays linear in the input whatever it holds. A line with none of
 * the hint substrings is returned as it came, which is the common case.
 */

export const REDACTED = '[redacted]';

export const MASKING_FAILED = '[redacted: masking failed]';

const KEY_PLACEHOLDER = '[key]';

const MAX_KEY = 64;
const MAX_SECRET = 512;
const MAX_RUN = 4096;
const MAX_PEM = 16_384;
const MAX_DEPTH = 32;
const CACHE_LIMIT = 2048;

/** Names (lower case, without `-`, `_`, `.` and spaces) that hold a secret whole. Not `session_id`: it groups a visit, it opens nothing. */
const SECRET_KEYS = new Set([
    'pwd',
    'pass',
    'passphrase',
    'auth',
    'cookies',
    'setcookie',
    'jwt',
    'credentials',
    'credential',
    'dsn',
    'connectionstring',
]);

/** Names ending in one of these hold a secret: `db_password`, `x-api-key`, `csrf_token`. */
const SECRET_SUFFIXES = [
    'password',
    'passwd',
    'secret',
    'token',
    'apikey',
    'privatekey',
    'secretkey',
    'accesskey',
    'secretaccesskey',
    'authorization',
    'cookie',
    'signature',
];

/** Headers that carry a credential, whose value is taken after a bare `Name: `. */
const CREDENTIAL_HEADERS = new Set([
    'authorization',
    'proxyauthorization',
    'cookie',
    'setcookie',
    'xapikey',
    'apikey',
    'xauthtoken',
]);

const AWS_PREFIXES = new Set([
    'AKIA',
    'ASIA',
    'AGPA',
    'AIDA',
    'AROA',
    'ANPA',
    'ANVA',
    'AIPA',
]);

const PREFIX_MINIMUMS: ReadonlyArray<readonly [string, number]> = [
    ['sk_live_', 10],
    ['sk_test_', 10],
    ['rk_live_', 10],
    ['rk_test_', 10],
    ['whsec_', 20],
    ['ghp_', 30],
    ['gho_', 30],
    ['ghu_', 30],
    ['ghs_', 30],
    ['ghr_', 30],
];

/** A text with none of these (case aside) has nothing for the secrets rule. Plain alternation: linear. */
const SECRET_HINTS =
    /pass|pwd|secret|token|key|auth|cookie|jwt|session|credential|dsn|connection|signature/i;

/** Every shape the keys rule knows starts with one of these (case-sensitive). */
const KEY_HINTS =
    /eyJ|AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA|AIza|sk_live_|sk_test_|rk_live_|rk_test_|whsec_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox|-----BEGIN /;

const KEY_SEPARATORS = /[-_. ]/g;
const ALNUM = /^[A-Za-z0-9]+$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const UPPER_OR_DIGIT = /^[A-Z0-9]+$/;
const ALNUM_OR_UNDERSCORE = /^[A-Za-z0-9_]+$/;
const ALNUM_OR_DASH = /^[A-Za-z0-9-]+$/;
const HAS_ALNUM = /[A-Za-z0-9]/;

const PEM_BEGIN = '-----BEGIN ';
const PEM_END = '-----END ';
const DASHES = '-----';

/** `[A-Za-z0-9_.-]`: the characters of a key name and of a credential run. */
function isWordChar(code: number): boolean {
    return (
        (code >= 97 && code <= 122) || // a-z
        (code >= 65 && code <= 90) || // A-Z
        (code >= 48 && code <= 57) || // 0-9
        code === 95 || // _
        code === 45 || // -
        code === 46 // .
    );
}

/** Lower case, without `-`, `_`, `.` and spaces. */
export function normalizeKey(key: string): string {
    return key.toLowerCase().replace(KEY_SEPARATORS, '');
}

function isOverLong(key: string): boolean {
    // A UTF-16 unit is at most three UTF-8 bytes, so only a longer key needs counting.
    return (
        key.length > MAX_KEY ||
        (key.length > MAX_KEY / 3 && Buffer.byteLength(key) > MAX_KEY)
    );
}

/** Whether a key names a secret (see SECRET_KEYS and SECRET_SUFFIXES), or is one of the caller's extra names. */
export function isSecretKey(
    key: string,
    extra: ReadonlySet<string> = new Set(),
): boolean {
    if (key === '' || isOverLong(key)) {
        return false;
    }

    const name = normalizeKey(key);

    if (SECRET_KEYS.has(name) || extra.has(name)) {
        return true;
    }

    for (const suffix of SECRET_SUFFIXES) {
        if (name.endsWith(suffix)) {
            return true;
        }
    }

    return false;
}

function isBase64Url(part: string): boolean {
    return BASE64URL.test(part);
}

function isKnownKey(run: string): boolean {
    const length = run.length;

    if (length < 16) {
        return false;
    }

    // A JWT: three base64url parts, the first two at least 10 long, the header starting `eyJ` ({").
    if (run.startsWith('eyJ')) {
        const parts = run.split('.');

        return (
            parts.length === 3 &&
            parts[0].length >= 10 &&
            parts[1].length >= 10 &&
            isBase64Url(parts[0]) &&
            isBase64Url(parts[1]) &&
            (parts[2] === '' || isBase64Url(parts[2]))
        );
    }

    // An AWS access key id: a four-letter kind and 16 upper-case letters or digits.
    if (length === 20 && AWS_PREFIXES.has(run.slice(0, 4))) {
        return UPPER_OR_DIGIT.test(run.slice(4));
    }

    // A Google API key: AIza and 35 more.
    if (length === 39 && run.startsWith('AIza')) {
        return isBase64Url(run.slice(4));
    }

    for (const [prefix, minimum] of PREFIX_MINIMUMS) {
        if (run.startsWith(prefix)) {
            const rest = run.slice(prefix.length);

            return rest.length >= minimum && ALNUM.test(rest);
        }
    }

    if (run.startsWith('github_pat_')) {
        const rest = run.slice(11);

        return (
            rest.length >= 40 &&
            ALNUM_OR_UNDERSCORE.test(rest) &&
            HAS_ALNUM.test(rest)
        );
    }

    // A Slack token: xoxb-, xoxp-, xoxa-, xoxr-, xoxs-.
    if (run.startsWith('xox') && 'bpars'.includes(run[3]) && run[4] === '-') {
        const rest = run.slice(5);

        return ALNUM_OR_DASH.test(rest) && HAS_ALNUM.test(rest);
    }

    return false;
}

/**
 * A forward-only `indexOf`: remembers where the needle was last found and
 * searches again only once the scan has moved past it, so a text of many
 * near-misses is not searched from every position.
 */
class Finder {
    private at = -2;

    constructor(
        private readonly text: string,
        private readonly needle: string,
    ) {}

    from(position: number): number {
        if (this.at === -1) {
            return -1;
        }

        if (this.at < position) {
            this.at = this.text.indexOf(this.needle, position);
        }

        return this.at;
    }
}

/** `-----BEGIN … PRIVATE KEY-----` up to its END line (or up to 16 KiB when it has none) becomes `[key]`. */
function pemBlocks(text: string): string {
    if (!text.includes(PEM_BEGIN)) {
        return text;
    }

    const ends = new Finder(text, PEM_END);
    const closes = new Finder(text, DASHES);
    let offset = 0;
    let out = '';
    let begin: number;

    while ((begin = text.indexOf(PEM_BEGIN, offset)) !== -1) {
        const headerAt = text
            .slice(begin + 11, begin + 11 + 80)
            .indexOf(DASHES);
        const headerEnd = headerAt === -1 ? -1 : begin + 11 + headerAt;

        if (
            headerEnd === -1 ||
            !text.slice(begin, headerEnd).endsWith('PRIVATE KEY')
        ) {
            out += text.slice(offset, begin + 11);
            offset = begin + 11;

            continue;
        }

        const bodyStart = headerEnd + 5;
        const windowEnd = Math.min(text.length, bodyStart + MAX_PEM);
        const endAt = ends.from(bodyStart);
        let stop = windowEnd;

        if (endAt !== -1 && endAt + PEM_END.length <= windowEnd) {
            const close = closes.from(endAt + PEM_END.length);

            if (close !== -1 && close + DASHES.length <= windowEnd) {
                stop = close + DASHES.length;
            }
        }

        out += text.slice(offset, begin) + KEY_PLACEHOLDER;
        offset = stop;
    }

    return out + text.slice(offset);
}

/** Credentials known by their shape, and private key blocks, become `[key]`. */
function maskKeys(input: string): string {
    if (!KEY_HINTS.test(input)) {
        return input;
    }

    const text = pemBlocks(input);
    const length = text.length;
    let offset = 0;
    let out = '';
    let i = 0;

    while (i < length) {
        while (i < length && !isWordChar(text.charCodeAt(i))) {
            i++;
        }

        if (i >= length) {
            break;
        }

        const start = i;

        while (i < length && isWordChar(text.charCodeAt(i))) {
            i++;
        }

        let end = i;

        // A full stop or a dash that ends a sentence is not part of the key.
        while (
            end > start &&
            (text[end - 1] === '.' || text[end - 1] === '-')
        ) {
            end--;
        }

        // An unsigned JWT ends in its own dot (an empty signature): give it back.
        if (
            end < i &&
            text[end] === '.' &&
            text.startsWith('eyJ', start) &&
            hasExactlyOneDot(text, start, end)
        ) {
            end++;
        }

        if (end - start <= MAX_RUN && isKnownKey(text.slice(start, end))) {
            out += text.slice(offset, start) + KEY_PLACEHOLDER;
            offset = end;
        }
    }

    return offset === 0 ? text : out + text.slice(offset);
}

function hasExactlyOneDot(text: string, start: number, end: number): boolean {
    let dots = 0;

    for (let j = start; j < end; j++) {
        if (text.charCodeAt(j) === 46 && ++dots > 1) {
            return false;
        }
    }

    return dots === 1;
}

const HEADER_STOPS = ' \t\r\n,;&"\'';
const VALUE_STOPS = ' \t\r\n,;&"\'}])';

/**
 * `key=value`, `"key": "value"` and `Authorization: value` where the key names
 * a secret: the value becomes `[redacted]`. One pass: each word is read once,
 * and each value once (capped at 512 characters).
 */
function maskSecrets(text: string, extra: ReadonlySet<string>): string {
    if (extra.size === 0) {
        if (!SECRET_HINTS.test(text)) {
            return text;
        }
    } else if (
        !SECRET_HINTS.test(text) &&
        !text.includes('=') &&
        !text.includes(':')
    ) {
        // An extra name can be spelt any way, so the only quick test left is whether there is a key at all.
        return text;
    }

    const length = text.length;
    let offset = 0;
    let out = '';
    let i = 0;

    while (i < length) {
        while (i < length && !isWordChar(text.charCodeAt(i))) {
            i++;
        }

        if (i >= length) {
            break;
        }

        const start = i;

        while (i < length && isWordChar(text.charCodeAt(i))) {
            i++;
        }

        if (i - start > MAX_KEY) {
            continue;
        }

        const key = text.slice(start, i);

        if (!isSecretKey(key, extra)) {
            continue;
        }

        const before = start > 0 ? text[start - 1] : '';
        const keyQuoted = before === '"' || before === "'";
        let j = i;

        if (keyQuoted && j < length && text[j] === before) {
            j++;
        }

        while (j < length && text[j] === ' ') {
            j++;
        }

        if (j >= length || (text[j] !== '=' && text[j] !== ':')) {
            continue;
        }

        const colon = text[j] === ':';
        j++;

        while (j < length && text[j] === ' ') {
            j++;
        }

        const quote =
            j < length && (text[j] === '"' || text[j] === "'") ? text[j] : null;
        const header = CREDENTIAL_HEADERS.has(normalizeKey(key));

        // A colon in prose ("password: too short") is not a value; JSON, quoted values and credential headers are.
        if (colon && !keyQuoted && quote === null && !header) {
            continue;
        }

        const valueStart = quote === null ? j : j + 1;

        // Already masked (by an earlier pass or by the app): left as it is, so masking twice changes nothing.
        const placeholder = text.startsWith(REDACTED, valueStart)
            ? REDACTED
            : text.startsWith(KEY_PLACEHOLDER, valueStart)
              ? KEY_PLACEHOLDER
              : null;

        if (placeholder !== null) {
            i = Math.max(i, valueStart + placeholder.length);

            continue;
        }

        let valueEnd = valueStart;

        if (quote !== null) {
            while (
                valueEnd < length &&
                valueEnd - valueStart < MAX_SECRET &&
                text[valueEnd] !== quote
            ) {
                valueEnd +=
                    text[valueEnd] === '\\' && valueEnd + 1 < length ? 2 : 1;
            }
        } else {
            // A header's scheme word ("Bearer abc", "Basic abc") goes with its credential.
            const stops = header ? HEADER_STOPS : VALUE_STOPS;

            if (header) {
                const scheme = text
                    .slice(valueStart, valueStart + 7)
                    .toLowerCase();

                if (scheme.startsWith('bearer ')) {
                    valueEnd += 7;
                } else if (scheme.startsWith('basic ')) {
                    valueEnd += 6;
                }
            }

            while (
                valueEnd < length &&
                valueEnd - valueStart < MAX_SECRET &&
                !stops.includes(text[valueEnd])
            ) {
                valueEnd++;
            }
        }

        valueEnd = Math.min(valueEnd, length);

        if (valueEnd > valueStart) {
            out += text.slice(offset, valueStart) + REDACTED;
            offset = valueEnd;
        }

        i = Math.max(i, valueEnd);
    }

    return offset === 0 ? text : out + text.slice(offset);
}

/** Masks one piece of text: keys first, then secrets. */
export function maskText(
    text: string,
    extra: ReadonlySet<string> = new Set(),
): string {
    if (text === '') {
        return text;
    }

    return maskSecrets(maskKeys(text), extra);
}

function hasToJson(
    value: object,
): value is { toJSON: (key: string) => unknown } {
    return typeof (value as { toJSON?: unknown }).toJSON === 'function';
}

/**
 * The masking rules for one client: the extra key names it was given, and a
 * small cache of which keys are secret (context keys repeat on every line).
 */
export class Masker {
    private readonly extra: ReadonlySet<string>;
    private readonly verdicts = new Map<string, boolean>();

    constructor(secretKeys: readonly string[] = []) {
        const extra = new Set<string>();

        for (const key of secretKeys) {
            if (typeof key === 'string') {
                const name = normalizeKey(key);

                if (name !== '') {
                    extra.add(name);
                }
            }
        }

        this.extra = extra;
    }

    isSecretKey(key: string): boolean {
        if (key.length > MAX_KEY) {
            return false;
        }

        let verdict = this.verdicts.get(key);

        if (verdict === undefined) {
            verdict = isSecretKey(key, this.extra);

            if (this.verdicts.size >= CACHE_LIMIT) {
                this.verdicts.clear();
            }

            this.verdicts.set(key, verdict);
        }

        return verdict;
    }

    text(text: string): string {
        return maskText(text, this.extra);
    }

    /** A masked copy of the context. The caller's objects are never changed; an untouched branch is shared, not copied. */
    context(context: LogContext): LogContext {
        return this.object(context, 1) as LogContext;
    }

    private value(value: unknown, key: string, depth: number): unknown {
        if (typeof value === 'string') {
            return this.text(value);
        }

        if (typeof value !== 'object' || value === null || depth > MAX_DEPTH) {
            return value;
        }

        if (Array.isArray(value)) {
            return this.list(value, depth);
        }

        // Dates, Buffers and the like are sent as their toJSON(), so that is what gets masked.
        if (hasToJson(value)) {
            const json = value.toJSON(key);

            if (json !== value) {
                const masked = this.value(json, key, depth + 1);

                return masked === json ? value : masked;
            }
        }

        return this.object(value as Record<string, unknown>, depth);
    }

    private list(list: readonly unknown[], depth: number): readonly unknown[] {
        if (depth > MAX_DEPTH) {
            return list;
        }

        let copy: unknown[] | null = null;

        for (let index = 0; index < list.length; index++) {
            const item = list[index];
            const masked = this.value(item, String(index), depth + 1);

            if (masked !== item) {
                copy ??= list.slice();
                copy[index] = masked;
            }
        }

        return copy ?? list;
    }

    private object(
        node: Record<string, unknown>,
        depth: number,
    ): Record<string, unknown> {
        if (depth > MAX_DEPTH) {
            return node;
        }

        let copy: Record<string, unknown> | null = null;

        for (const key of Object.keys(node)) {
            const value = node[key];
            let masked: unknown;

            // A secret key loses its whole value, objects and lists included. Booleans and nulls
            // say nothing secret (`has_password: true`) and stay, and so does undefined (never sent).
            if (
                value !== null &&
                value !== undefined &&
                typeof value !== 'boolean' &&
                this.isSecretKey(key)
            ) {
                masked = REDACTED;
            } else {
                masked = this.value(value, key, depth + 1);
            }

            if (masked !== value) {
                copy ??= { ...node };
                copy[key] = masked;
            }
        }

        return copy ?? node;
    }
}
