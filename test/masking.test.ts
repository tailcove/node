import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tailcove } from '../src/client.js';
import { Masker, isSecretKey, maskText } from '../src/mask.js';
import { TailcoveTransport } from '../src/winston.js';
import tailcoveTransport from '../src/pino.js';
import type { BeforeSend, LogLine } from '../src/types.js';
import { flushMicrotasks, linesFromCall, stubFetchOk } from './helpers.js';

function client(
    options: Partial<ConstructorParameters<typeof Tailcove>[0]> = {},
): Tailcove {
    return new Tailcove({
        token: 't',
        batchSize: 50,
        batchIntervalMs: 100_000,
        flushOnShutdown: false,
        ...options,
    });
}

async function sent(
    fetchMock: ReturnType<typeof stubFetchOk>,
    tailcove: Tailcove,
): Promise<LogLine[]> {
    await tailcove.flush();

    return fetchMock.mock.calls.length === 0
        ? []
        : (linesFromCall(fetchMock) as LogLine[]);
}

const SECRET_VECTORS: Array<[string, string]> = [
    [
        'GET /reset?email=a&token=abc123&x=1',
        'GET /reset?email=a&token=[redacted]&x=1',
    ],
    [
        'level=info db_password=hunter2 user=ada',
        'level=info db_password=[redacted] user=ada',
    ],
    [
        '{"user":"ada","password":"hunter 2","ok":true}',
        '{"user":"ada","password":"[redacted]","ok":true}',
    ],
    ['{"api_key": 12345, "n": 1}', '{"api_key": [redacted], "n": 1}'],
    ['{"secret":"a\\"b","n":1}', '{"secret":"[redacted]","n":1}'],
    ['Authorization: Bearer abc.def', 'Authorization: [redacted]'],
    ['Cookie: session=abc; theme=dark', 'Cookie: [redacted]; theme=dark'],
    ['X-Api-Key: k_123', 'X-Api-Key: [redacted]'],
    [
        'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG',
        'AWS_SECRET_ACCESS_KEY=[redacted]',
    ],
    ['password: too short', 'password: too short'],
    ['max_tokens=300 token_count=12', 'max_tokens=300 token_count=12'],
    ['notpassword=1 xpassword', 'notpassword=[redacted] xpassword'],
];

const KEY_VECTORS: Array<[string, string]> = [
    [
        'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJl.',
        'jwt [key].',
    ],
    ['eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjM0NSJ9.', '[key]'],
    ['key AKIAIOSFODNN7EXAMPLE used', 'key [key] used'],
    [
        'sk_live_51Hx2abcDEF123ghiJKL and whsec_abcdefghij1234567890XYZ',
        '[key] and [key]',
    ],
    ['ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789', '[key]'],
    [
        'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ',
        '[key]',
    ],
    ['xoxb-1234567890-abcdefghij', '[key]'],
    ['AIzaSyA1234567890abcdefghijklmnopqrstuv', '[key]'],
    [
        'k=-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nIBAAK\n-----END RSA PRIVATE KEY----- done',
        'k=[key] done',
    ],
    [
        '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----',
        '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----',
    ],
    ['pk_live_51Hx2abcDEF123ghiJKL', 'pk_live_51Hx2abcDEF123ghiJKL'],
    [
        'eyJ is not a token, AKIA too short, sk_live_x',
        'eyJ is not a token, AKIA too short, sk_live_x',
    ],
];

describe('isSecretKey', () => {
    it.each([
        'DB_PASSWORD',
        'x-api-key',
        'apiKey',
        'aws.secret_access_key',
        'Set-Cookie',
        'csrf_token',
        'client_secret',
        'privateKey',
        'pwd',
        'cookies',
    ])('%s is secret', (key) => {
        expect(isSecretKey(key)).toBe(true);
    });

    it.each([
        'max_tokens',
        'token_count',
        'password_changed_at',
        'user',
        'secretary',
        'tokens',
        'has_password_reset',
        'session_id',
        'sessionId',
        '',
    ])('%j is not secret', (key) => {
        expect(isSecretKey(key)).toBe(false);
    });

    it('ignores a key longer than 64 characters', () => {
        expect(isSecretKey('a'.repeat(57) + 'password')).toBe(false);
        expect(isSecretKey('a'.repeat(56) + 'password')).toBe(true);
    });

    it('matches extra names whole, after the same normalizing', () => {
        const extra = new Set(['customerssn']);

        expect(isSecretKey('customer_ssn', extra)).toBe(true);
        expect(isSecretKey('Customer-SSN', extra)).toBe(true);
        expect(isSecretKey('old_customer_ssn', extra)).toBe(false);
    });
});

describe('maskText: secrets', () => {
    it.each(SECRET_VECTORS)('%j', (input, expected) => {
        expect(maskText(input)).toBe(expected);
    });

    it('has a real backslash in the escaped-quote vector', () => {
        expect('{"secret":"a\\"b","n":1}'.charAt(12)).toBe('\\');
    });

    it('caps a value at 512 characters', () => {
        const masked = maskText('password=' + 'x'.repeat(600));

        expect(masked).toBe('password=[redacted]' + 'x'.repeat(88));
    });

    it.each([
        'GET /reset?token=[redacted]&x=1',
        'api_key=[key] next',
        '{"password":"[redacted]","token": [key]}',
    ])('leaves an already-masked value as it is: %j', (input) => {
        expect(maskText(input)).toBe(input);
    });

    it.each([...SECRET_VECTORS, ...KEY_VECTORS])(
        'masking twice changes nothing: %j',
        (input) => {
            const once = maskText(input);

            expect(maskText(once)).toBe(once);
        },
    );

    it('returns the same string when nothing matches', () => {
        const line = 'GET /health 200 3ms';

        expect(maskText(line)).toBe(line);
    });
});

describe('maskText: keys', () => {
    it.each(KEY_VECTORS)('%j', (input, expected) => {
        expect(maskText(input)).toBe(expected);
    });

    it('takes a private key block with no END line up to 16 KiB', () => {
        const body = 'A'.repeat(20_000);
        const masked = maskText('-----BEGIN PRIVATE KEY-----' + body);

        expect(masked).toBe('[key]' + 'A'.repeat(20_000 - 16_384));
    });
});

describe('context masking', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const message = 'GET /login?token=abc123';
    const context = () => ({
        request: {
            headers: { Authorization: 'Bearer abc', Accept: 'json' },
            cookies: { sid: 'x', theme: 'dark' },
        },
        user: { id: 7, DB_PASSWORD: 1234, has_password: true, api_key: null },
        note: 'key sk_live_51Hx2abcDEF123ghiJKL here',
        max_tokens: 300,
    });
    const expected = {
        request: {
            headers: { Authorization: '[redacted]', Accept: 'json' },
            cookies: '[redacted]',
        },
        user: {
            id: 7,
            DB_PASSWORD: '[redacted]',
            has_password: true,
            api_key: null,
        },
        note: 'key [key] here',
        max_tokens: 300,
    };

    it('masks the shared context vector', () => {
        const masker = new Masker();

        expect(masker.text(message)).toBe('GET /login?token=[redacted]');
        expect(masker.context(context())).toEqual(expected);
    });

    it('masking the context vector twice changes nothing', () => {
        const masker = new Masker();
        const once = masker.context(context());

        expect(masker.context(once)).toEqual(once);
        expect(masker.text(masker.text(message))).toBe(masker.text(message));
    });

    it('masks it end to end through the client, without touching the caller object', async () => {
        const fetchMock = stubFetchOk();
        const tailcove = client();
        const input = context();
        const before = structuredClone(input);

        tailcove.info(message, input);
        const [line] = await sent(fetchMock, tailcove);

        expect(line.message).toBe('GET /login?token=[redacted]');
        expect(line.context).toMatchObject(expected);
        expect(line.context.hostname).toEqual(expect.any(String));
        expect(input).toEqual(before);
    });

    it('masks the default context from the options too', async () => {
        const fetchMock = stubFetchOk();
        const tailcove = client({
            context: { service: 'api', db_password: 'hunter2' },
        });

        tailcove.info('booted');
        const [line] = await sent(fetchMock, tailcove);

        expect(line.context).toMatchObject({
            service: 'api',
            db_password: '[redacted]',
        });
    });

    it('does not walk the client own fields, only what the app passes in', async () => {
        const fetchMock = stubFetchOk();
        const tailcove = client();

        tailcove.info('hello', { session_id: 'visit-1', env: 'token=abc' });
        const [line] = await sent(fetchMock, tailcove);

        expect(line.context.session_id).toBe('visit-1');
        expect(line.context.env).toBe('token=[redacted]');
        expect(line.context.hostname).toEqual(expect.any(String));
        expect(line.context.pid).toBe(process.pid);
    });

    it('walks lists, masking their strings but not reading indexes as keys', () => {
        const masked = new Masker().context({
            items: ['password=x', 'plain', { token: 'abc' }, 42],
        });

        expect(masked).toEqual({
            items: [
                'password=[redacted]',
                'plain',
                { token: '[redacted]' },
                42,
            ],
        });
    });

    it('shares untouched branches instead of copying them', () => {
        const clean = { a: { b: 'plain' } };
        const input = { clean, password: 'x' };
        const masked = new Masker().context(input);

        expect(masked).not.toBe(input);
        expect(masked.clean).toBe(clean);
        expect(new Masker().context(clean)).toBe(clean);
    });

    it('masks what toJSON() would send, and keeps a Date that needs nothing', () => {
        const when = new Date('2026-11-29T00:00:00Z');
        const masked = new Masker().context({
            when,
            config: { toJSON: () => ({ password: 'x' }) },
        });

        expect(masked.when).toBe(when);
        expect(masked.config).toEqual({ password: '[redacted]' });
    });

    it('leaves levels deeper than 32 as they are', () => {
        let deep: Record<string, unknown> = { password: 'deep' };

        for (let level = 0; level < 40; level++) {
            deep = { next: deep };
        }

        deep.password = 'top';
        const masked = new Masker().context(deep);

        expect(masked.password).toBe('[redacted]');

        let node = masked;
        for (let level = 0; level < 31; level++) {
            node = node.next as Record<string, unknown>;
        }

        // Level 32 is the last one walked, so what is below it is the caller's own object.
        expect(node.next).toBe(walk(deep, 32));
    });

    it('survives a circular context', () => {
        const cyclic: Record<string, unknown> = { password: 'x' };
        cyclic.self = cyclic;

        const masked = new Masker().context(cyclic);

        expect(masked.password).toBe('[redacted]');
        expect((masked.self as Record<string, unknown>).password).toBe(
            '[redacted]',
        );
    });
});

function walk(node: Record<string, unknown>, levels: number): unknown {
    let current: unknown = node;

    for (let level = 0; level < levels; level++) {
        current = (current as Record<string, unknown>).next;
    }

    return current;
}

describe('masking options', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('maskSecrets: false sends everything unchanged', async () => {
        const fetchMock = stubFetchOk();
        const tailcove = client({ maskSecrets: false });

        tailcove.info('password=hunter2 AKIAIOSFODNN7EXAMPLE', {
            api_key: 'k_123',
        });
        const [line] = await sent(fetchMock, tailcove);

        expect(line.message).toBe('password=hunter2 AKIAIOSFODNN7EXAMPLE');
        expect(line.context.api_key).toBe('k_123');
    });

    it('secretKeys masks extra names in the context and in the text', async () => {
        const fetchMock = stubFetchOk();
        const tailcove = client({ secretKeys: ['customer_ssn'] });

        tailcove.info('lookup customer_ssn=123-45-6789 done', {
            customer_ssn: '123-45-6789',
            customer: 'ada',
        });
        const [line] = await sent(fetchMock, tailcove);

        expect(line.message).toBe('lookup customer_ssn=[redacted] done');
        expect(line.context).toMatchObject({
            customer_ssn: '[redacted]',
            customer: 'ada',
        });
    });

    it('does not mask customer_ssn without the option', () => {
        expect(new Masker().context({ customer_ssn: '1' })).toEqual({
            customer_ssn: '1',
        });
    });
});

describe('beforeSend', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('runs after masking and can change the line', async () => {
        const fetchMock = stubFetchOk();
        const seen: string[] = [];
        const tailcove = client({
            beforeSend: (line) => {
                seen.push(line.message);

                return {
                    ...line,
                    message: line.message.toUpperCase(),
                    context: { ...line.context, region: 'eu' },
                };
            },
        });

        tailcove.info('token=abc then done');
        const [line] = await sent(fetchMock, tailcove);

        expect(seen).toEqual(['token=[redacted] then done']);
        expect(line.message).toBe('TOKEN=[REDACTED] THEN DONE');
        expect(line.context.region).toBe('eu');
    });

    it('drops a line when it returns null', async () => {
        const fetchMock = stubFetchOk();
        const tailcove = client({
            beforeSend: (line) =>
                line.message.startsWith('health') ? null : line,
        });

        tailcove.info('health check');
        tailcove.info('kept');
        const lines = await sent(fetchMock, tailcove);

        expect(lines.map((line) => line.message)).toEqual(['kept']);
    });

    it('a throwing hook loses nothing: the masked line is sent as it was and onError hears about it', async () => {
        const fetchMock = stubFetchOk();
        const onError = vi.fn();
        const failure = new Error('hook blew up');
        const tailcove = client({
            onError,
            beforeSend: (line) => {
                line.message = 'half changed';
                line.context.extra = 1;
                throw failure;
            },
        });

        expect(() =>
            tailcove.info('password=hunter2', { user: 'ada' }),
        ).not.toThrow();
        const [line] = await sent(fetchMock, tailcove);

        expect(line.message).toBe('password=[redacted]');
        expect(line.context.user).toBe('ada');
        expect(line.context).not.toHaveProperty('extra');
        expect(onError).toHaveBeenCalledWith(failure);
    });

    it.each([
        ['a missing return', () => undefined],
        ['a string', () => 'nope'],
        ['a number', () => 42],
        ['an object that is not a line', () => ({ message: 1 })],
    ])(
        'returning %s is a hook error: the masked line is sent and onError hears about it',
        async (_name, hook) => {
            const fetchMock = stubFetchOk();
            const onError = vi.fn();
            const tailcove = client({
                onError,
                beforeSend: hook as unknown as BeforeSend,
            });

            tailcove.info('password=hunter2');
            const [line] = await sent(fetchMock, tailcove);

            expect(line.message).toBe('password=[redacted]');
            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0]).toBeInstanceOf(TypeError);
        },
    );

    it('still runs when masking is off', async () => {
        const fetchMock = stubFetchOk();
        const tailcove = client({ maskSecrets: false, beforeSend: () => null });

        tailcove.info('anything');

        expect(await sent(fetchMock, tailcove)).toEqual([]);
    });
});

describe('masking failure', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('sends the line with the message replaced and no context, rather than unmasked', async () => {
        const fetchMock = stubFetchOk();
        const onError = vi.fn();
        const tailcove = client({ onError });

        tailcove.info('password=hunter2', {
            broken: {
                toJSON() {
                    throw new Error('cannot serialize');
                },
            },
        });
        const [line] = await sent(fetchMock, tailcove);

        expect(line.message).toBe('[redacted: masking failed]');
        expect(line.context).toEqual({});
        expect(onError).toHaveBeenCalledTimes(1);
    });
});

describe('integrations', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('masks lines from the winston transport', async () => {
        const fetchMock = stubFetchOk();
        const transport = new TailcoveTransport({
            token: 't',
            batchIntervalMs: 100_000,
            flushOnShutdown: false,
        });

        transport.log(
            { level: 'info', message: 'login token=abc', password: 'hunter2' },
            () => {},
        );
        await transport.flush();

        const [line] = linesFromCall(fetchMock) as LogLine[];
        expect(line.message).toBe('login token=[redacted]');
        expect(line.context.password).toBe('[redacted]');
    });

    it('masks lines from the pino transport', async () => {
        const fetchMock = stubFetchOk();
        const stream = tailcoveTransport({
            token: 't',
            batchIntervalMs: 100_000,
            flushOnShutdown: false,
        });

        stream.write(
            JSON.stringify({
                level: 30,
                msg: 'key AKIAIOSFODNN7EXAMPLE',
                time: 1,
                api_key: 'k',
            }) + '\n',
        );
        await new Promise<void>((resolve) => stream.end(resolve));
        await flushMicrotasks();

        const [line] = linesFromCall(fetchMock) as LogLine[];
        expect(line.message).toBe('key [key]');
        expect(line.context.api_key).toBe('[redacted]');
    });
});

describe('hostile input', () => {
    const size = 200 * 1024;

    it.each([
        ['password= repeated', 'password='],
        ['"token": " repeated', '"token": "'],
        ['eyJ repeated', 'eyJ'],
        ['-----BEGIN  repeated', '-----BEGIN '],
        [
            '-----BEGIN RSA PRIVATE KEY----- repeated',
            '-----BEGIN RSA PRIVATE KEY-----',
        ],
        ['-----END  repeated after a header', '-----END '],
        ['token=x& repeated', 'token=x&'],
        [
            'short private key blocks repeated',
            '-----BEGIN RSA PRIVATE KEY-----x-----END RSA PRIVATE KEY-----',
        ],
        ['eyJ dotted runs repeated', 'eyJabc.'],
    ])('%s finishes quickly', (_name, unit) => {
        let text = unit.repeat(Math.ceil(size / unit.length));

        if (unit === '-----END ') {
            text = '-----BEGIN RSA PRIVATE KEY-----' + text;
        }

        const started = performance.now();
        maskText(text);
        new Masker().context({ value: text, list: [text] });
        const elapsed = performance.now() - started;

        expect(elapsed).toBeLessThan(500);
    });

    it('stays quick through the client', async () => {
        const fetchMock = stubFetchOk();
        const tailcove = client();
        const text = '"token": "'.repeat(20_000);

        const started = performance.now();
        tailcove.info(text, { password: text, note: text });
        const elapsed = performance.now() - started;

        await sent(fetchMock, tailcove);
        expect(elapsed).toBeLessThan(500);
    });
});
