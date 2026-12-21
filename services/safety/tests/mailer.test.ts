// Loads a fresh MailerService under a given environment (config is read at import time).
function loadMailer(env: Record<string, string | undefined>) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
  }
  let mod: typeof import('../src/services/mailer');
  jest.isolateModules(() => {
    // dotenv must not refill the variables we cleared for this test
    jest.doMock('dotenv', () => ({ config: jest.fn() }));
    mod = require('../src/services/mailer');
  });
  process.env = saved;
  return mod!.mailerService;
}

const mail = { to: 'user@example.com', subject: 'Code', text: 'Your verification code is: 123456' };
const noSmtp = { SMTP_HOST: undefined, SMTP_USER: undefined, SMTP_PASS: undefined };

describe('MailerService delivery modes', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps mails in memory under NODE_ENV=test', async () => {
    const mailer = loadMailer({ NODE_ENV: 'test', ...noSmtp });
    expect(mailer.mode).toBe('memory');
    await mailer.sendMail(mail);
    expect(mailer.getSentMails()).toEqual([mail]);
  });

  it('prints the mail with a warning in development when SMTP is not configured', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const mailer = loadMailer({ NODE_ENV: 'development', ...noSmtp });
    expect(mailer.mode).toBe('console');

    await expect(mailer.sendMail(mail)).resolves.toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SMTP NOT CONFIGURED'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('123456'));
    await expect(mailer.verifyConnection()).resolves.toBe(false);
  });

  it('refuses to send in production when SMTP is not configured, without logging the code', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const mailer = loadMailer({
      NODE_ENV: 'production',
      JWT_SECRET: 'prod-test-jwt-secret',
      OTP_SECRET: 'prod-test-otp-secret',
      ...noSmtp,
    });

    await expect(mailer.sendMail(mail)).rejects.toThrow('SMTP is not configured');
    await expect(mailer.verifyConnection()).resolves.toBe(false);
    const printed = [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls].flat().join(' ');
    expect(printed).not.toContain('123456');
  });

  it('uses the SMTP transport when SMTP_HOST is set and logs verification failures without the password', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const mailer = loadMailer({
      NODE_ENV: 'development',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1',
      SMTP_USER: 'demo-user',
      SMTP_PASS: 'super-secret-pass',
    });
    expect(mailer.mode).toBe('smtp');

    await expect(mailer.verifyConnection()).resolves.toBe(false);
    const printed = error.mock.calls.flat().join(' ');
    expect(printed).toContain('SMTP verification failed');
    expect(printed).toContain('demo-user');
    expect(printed).not.toContain('super-secret-pass');
  });
});
