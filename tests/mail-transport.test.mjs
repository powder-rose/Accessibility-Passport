import test from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { Store } from '../server/db/store.ts';
import { createApplication } from '../server/application.ts';
import {
  readMailConfig,
  createMailTransport,
  mailErrorCode,
} from '../scripts/lib/lead-mail.mjs';

const env = {
  LEAD_MAIL_ENABLED: '1',
  SMTP_HOST: 'mail.hosting.reg.ru',
  SMTP_PORT: '465',
  SMTP_USER: 'sender@example.invalid',
  SMTP_PASSWORD: 'SYNTHETIC_PRIVATE_PASSWORD',
  LEAD_MAIL_FROM: 'sender@example.invalid',
  LEAD_MAIL_TO: 'recipient@example.invalid',
};

test('disabled mail performs no configuration lookup; enabled SMTP requires complete TLS settings and plain addresses', () => {
  assert.equal(readMailConfig({}), undefined);
  assert.equal(readMailConfig({ ...env, LEAD_MAIL_ENABLED: '0' }), undefined);
  assert.equal(readMailConfig(env).password, env.SMTP_PASSWORD);
  assert.equal(readMailConfig({ ...env, SMTP_PORT: '587' }).port, 587);
  for (const patch of [
    { LEAD_MAIL_ENABLED: 'true' },
    { SMTP_PORT: '25' },
    { SMTP_HOST: 'smtp://private@server/' },
    { SMTP_PASSWORD: '' },
    { LEAD_MAIL_TO: 'first@example.invalid,second@example.invalid' },
    { LEAD_MAIL_FROM: 'Name <sender@example.invalid>' },
    {
      LEAD_MAIL_TO:
        'recipient@example.invalid\r\nBcc: attacker@example.invalid',
    },
  ]) {
    assert.throws(
      () => readMailConfig({ ...env, ...patch }),
      (error) => {
        assert.doesNotMatch(
          error.message,
          /SYNTHETIC_PRIVATE_PASSWORD|attacker/,
        );
        return true;
      },
    );
  }
});

test('SMTP transport enforces TLS, fixed envelope, no debug output, bounded timeouts and checks recipient acceptance', async (t) => {
  let options;
  let sent;
  let verified = 0;
  let closed = 0;
  let accepted = ['recipient@example.invalid'];
  let rejected = [];
  t.mock.method(nodemailer, 'createTransport', (value) => {
    options = value;
    return {
      async verify() {
        verified++;
      },
      async sendMail(message) {
        sent = message;
        return { accepted, rejected };
      },
      close() {
        closed++;
      },
    };
  });
  const client = createMailTransport(readMailConfig(env));
  assert.equal(options.secure, true);
  assert.equal(options.requireTLS, true);
  assert.deepEqual(options.tls, {
    minVersion: 'TLSv1.2',
    rejectUnauthorized: true,
  });
  assert.equal(options.debug, false);
  assert.equal(options.logger, false);
  assert.equal(options.disableFileAccess, true);
  assert.equal(options.disableUrlAccess, true);
  assert.ok(options.socketTimeout <= 60000);
  await client.verify();
  assert.equal(verified, 1);
  await client.send({
    messageId: '<test@example.invalid>',
    subject: 'Test',
    text: 'Readable text',
    from: 'attacker@example.invalid',
    to: 'attacker@example.invalid',
  });
  assert.equal(sent.from.address, env.LEAD_MAIL_FROM);
  assert.equal(sent.to.address, env.LEAD_MAIL_TO);
  assert.deepEqual(sent.envelope, {
    from: env.LEAD_MAIL_FROM,
    to: [env.LEAD_MAIL_TO],
  });
  assert.ok(sent.signal instanceof AbortSignal);
  accepted = [];
  await assert.rejects(client.send({ text: 'Rejected' }), {
    code: 'SMTP_REJECTED',
  });
  accepted = [env.LEAD_MAIL_TO];
  rejected = ['attacker@example.invalid'];
  await assert.rejects(client.send({ text: 'Partial' }), {
    code: 'SMTP_REJECTED',
  });
  client.close();
  assert.equal(closed, 1);
  createMailTransport(readMailConfig({ ...env, SMTP_PORT: '587' }));
  assert.equal(options.secure, false);
  assert.equal(options.requireTLS, true);
});

test('a real Nodemailer MIME message uses the authenticated sender and a safe fixed recipient', async (t) => {
  const stream = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
  });
  let mime;
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail(message) {
      const info = await stream.sendMail(message);
      mime = info.message.toString();
      return { accepted: [env.LEAD_MAIL_TO], rejected: [] };
    },
    close() {},
  }));
  const client = createMailTransport(readMailConfig(env));
  await client.send({
    messageId: '<lead-test@example.invalid>',
    subject: 'New lead',
    text: 'Name: Synthetic\nPhone: +79990000000\nComment: Readable',
    replyTo: 'client@example.invalid',
  });
  const unfolded = mime.replace(/\r?\n[ \t]+/g, ' ');
  assert.match(unfolded, /From: .*<sender@example.invalid>/);
  assert.match(mime, /To: recipient@example.invalid/);
  assert.match(mime, /Reply-To: client@example.invalid/);
  assert.match(mime, /Message-ID: <lead-test@example.invalid>/i);
  assert.match(mime, /Content-Type: text\/plain; charset=utf-8/);
  assert.match(mime, /Phone: \+79990000000/);
  assert.doesNotMatch(mime, /SYNTHETIC_PRIVATE_PASSWORD/);
});

test('SMTP diagnostics expose only safe allowlisted codes and the CLI never prints invalid configuration values', () => {
  assert.equal(
    mailErrorCode({ code: 'EAUTH', response: env.SMTP_PASSWORD }),
    'EAUTH',
  );
  assert.equal(mailErrorCode({ code: env.SMTP_PASSWORD }), 'SMTP_ERROR');
  assert.equal(mailErrorCode(null), 'SMTP_ERROR');
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../scripts/mail.mjs', import.meta.url)), 'verify'],
    { env: { ...process.env, ...env, SMTP_PORT: '25' }, encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /MAIL_ERROR=SMTP_ERROR/);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /SYNTHETIC_PRIVATE_PASSWORD|recipient@example.invalid/,
  );
});

test('application startup sends a persisted notification without a browser and status reports no contact data', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'passport-mail-startup-'));
  const databasePath = join(directory, 'site.sqlite');
  const seed = new Store(databasePath);
  seed.insertLead(
    'startup-test',
    'startup-hash',
    { name: 'SYNTHETIC_PRIVATE_NAME', phone: '+79990000000' },
    '2026-12-14T09:00:00Z',
    'contact',
  );
  seed.close();
  let delivered = 0;
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail(message) {
      assert.match(message.text, /Имя: SYNTHETIC_PRIVATE_NAME/);
      delivered++;
      return { accepted: [env.LEAD_MAIL_TO], rejected: [] };
    },
    close() {},
  }));
  const app = await createApplication({
    production: true,
    host: '127.0.0.1',
    port: 0,
    databasePath,
    trustProxy: 0,
    adminPasswordHash: '',
    adminSessionSecret: '',
    appOrigin: 'http://127.0.0.1',
    mail: readMailConfig(env),
  });
  t.after(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const deadline = performance.now() + 3000;
  while (app.store.mail.claim(0)) {
    assert.fail('startup must acquire the pending job immediately');
  }
  while (delivered !== 1) {
    assert.ok(performance.now() < deadline);
    await pause(5);
  }
  // The promise continuation must record the SMTP acknowledgement too.
  await pause(5);
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../scripts/mail.mjs', import.meta.url)), 'status'],
    {
      env: { ...process.env, ...env, DATABASE_PATH: databasePath },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    enabled: true,
    pending: 0,
    acceptedBySmtp: 1,
    oldestPendingAt: null,
    retrying: 0,
    errors: [],
  });
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /SYNTHETIC_PRIVATE_NAME|SYNTHETIC_PRIVATE_PASSWORD|79990000000/,
  );
});
