import nodemailer from 'nodemailer';
import { z } from 'zod';

const address = z.email().max(254);
const keys = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'LEAD_MAIL_FROM',
  'LEAD_MAIL_TO',
];

export function readMailConfig(env = process.env) {
  const enabled = env.LEAD_MAIL_ENABLED || '0';
  if (!['0', '1'].includes(enabled))
    throw new Error('LEAD_MAIL_ENABLED must be 0 or 1.');
  if (enabled === '0') return undefined;
  for (const key of keys)
    if (!env[key]?.trim()) throw new Error('Set ' + key + '.');
  const port = Number(env.SMTP_PORT);
  if (![465, 587].includes(port))
    throw new Error('SMTP_PORT must be 465 (TLS) or 587 (STARTTLS).');
  if (!/^(?=.{1,253}$)[a-z0-9]+(?:[a-z0-9.-]*[a-z0-9])?$/i.test(env.SMTP_HOST))
    throw new Error('Invalid SMTP_HOST.');
  for (const key of ['LEAD_MAIL_FROM', 'LEAD_MAIL_TO'])
    if (!address.safeParse(env[key]).success || /[\r\n]/.test(env[key]))
      throw new Error('Invalid ' + key + '. Use one plain email address.');
  if (/[\r\n]/.test(env.SMTP_USER)) throw new Error('Invalid SMTP_USER.');
  return {
    host: env.SMTP_HOST,
    port,
    user: env.SMTP_USER,
    password: env.SMTP_PASSWORD,
    from: env.LEAD_MAIL_FROM,
    to: env.LEAD_MAIL_TO,
  };
}

export function mailErrorCode(error) {
  const allowed = new Set([
    'EAUTH',
    'ESOCKET',
    'ETIMEDOUT',
    'EDNS',
    'ECONNECTION',
    'ETLS',
    'SMTP_REJECTED',
    'INVALID_LEAD',
  ]);
  return allowed.has(error?.code) ? error.code : 'SMTP_ERROR';
}

export function createMailTransport(config) {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    requireTLS: true,
    auth: { user: config.user, pass: config.password },
    tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    dnsTimeout: 10_000,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return {
    async verify() {
      await transport.verify();
    },
    async send(message, signal = AbortSignal.timeout(60_000)) {
      const info = await transport.sendMail({
        ...message,
        from: { name: 'Паспорт доступности', address: config.from },
        to: { address: config.to },
        envelope: { from: config.from, to: [config.to] },
        signal,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      if (
        info.rejected?.length ||
        info.accepted?.length !== 1 ||
        String(info.accepted[0]).toLowerCase() !== config.to.toLowerCase()
      )
        throw Object.assign(new Error('SMTP recipient was not accepted.'), {
          code: 'SMTP_REJECTED',
        });
    },
    close() {
      transport.close();
    },
  };
}
