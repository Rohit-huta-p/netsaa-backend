/**
 * Email send logs carry a masked recipient only: never the subject, the body,
 * a one-time code or the full address.
 */
import { inspect } from 'util';

jest.mock('../email/email.queue', () => ({
    __esModule: true,
    emailQueue: { add: jest.fn() },
    redisConnection: {},
}));

const mockSendMail = jest.fn();
jest.mock('nodemailer', () => ({
    __esModule: true,
    default: { createTransport: () => ({ sendMail: mockSendMail }) },
}));

import { processEmailJob } from '../email/email.worker';

const EMAIL = 'asha.rao@example.com';
const CODE = '482913';

let spies: jest.SpyInstance[];
const logged = () =>
    spies
        .flatMap((spy) => spy.mock.calls)
        .map((args) => args.map((a: unknown) => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' '))
        .join('\n');

const job = (name: string, data: Record<string, string>) =>
    ({ name, data: { userId: 'u1', email: EMAIL, displayName: 'Asha', ...data }, id: '1', attemptsMade: 0, opts: { attempts: 3 } }) as any;

beforeEach(() => {
    process.env.EMAIL_PROVIDER = 'smtp';
    mockSendMail.mockReset().mockResolvedValue({ messageId: '<m1@smtp>' });
    spies = (['log', 'info', 'warn', 'error'] as const).map((method) =>
        jest.spyOn(console, method).mockImplementation(() => undefined),
    );
});

afterEach(() => {
    jest.restoreAllMocks();
});

it.each(['password-reset', 'email-verify'])('%s: neither the code nor the address is logged', async (name) => {
    await processEmailJob(job(name, { code: CODE }));

    // Guard against a vacuous pass: the code really is part of this message.
    expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: EMAIL, subject: expect.stringContaining(CODE) }),
    );
    expect(logged()).toContain('u1');
    expect(logged()).not.toContain(CODE);
    expect(logged()).not.toContain(EMAIL);
});

it('welcome-email: the address is masked', async () => {
    await processEmailJob(job('welcome-email', { role: 'artist' }));

    expect(logged()).toContain('a***@e***.com');
    expect(logged()).not.toContain(EMAIL);
});

it('a provider error that echoes the address and code is scrubbed', async () => {
    mockSendMail.mockRejectedValue(new Error(`<${EMAIL}>: rejected "${CODE} is your code"`));

    await expect(processEmailJob(job('password-reset', { code: CODE }))).rejects.toThrow('rejected');

    expect(logged()).toContain('rejected');
    expect(logged()).not.toContain(CODE);
    expect(logged()).not.toContain(EMAIL);
});

it('a re-cased address in a provider error is still masked', async () => {
    mockSendMail.mockRejectedValue(new Error(`550 <Asha.Rao@example.com> unknown, copied to o'brien@Example.org.`));

    await expect(
        processEmailJob(job('welcome-email', { email: 'Asha.Rao@Example.com', role: 'artist' })),
    ).rejects.toThrow('unknown');

    expect(logged()).toContain('unknown');
    expect(logged()).not.toMatch(/asha\.rao@|brien@/i);
});
