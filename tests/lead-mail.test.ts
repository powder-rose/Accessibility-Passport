import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { Store } from '../server/db/store';
import { startMailWorker } from '../server/mail/worker';
import { leadMailMessage } from '../server/mail/message';
import { createApplication } from '../server/application';
import type { Config } from '../server/config';
import type { MailMessage, MailTransport } from '../scripts/lib/lead-mail.mjs';
import {
  createBackup,
  verifyBackup,
  restoreBackup,
} from '../scripts/lib/database-backup.mjs';
import { Diagnostics, type FailureEvent } from '../server/diagnostics';

const origin = 'https://pasport-dostupnosty.ru';
const createdAt = '2026-12-14T09:30:00.000Z';
const payload = {
  name: 'Проверка почтовой доставки',
  phone: '+79990000000',
  email: 'synthetic@example.invalid',
  source: 'express',
  sourceLabel: 'Экспресс-проверка ОСИ',
  serviceTitle: 'Паспорт доступности',
  objectTypeLabel: 'Образовательный объект',
  comment: 'Нужна консультация\nВторая строка',
  sourcePage: '/anketa-osi/',
  questions: [
    { question: 'Какие документы?', answers: [{ label: 'Анкета ОСИ' }] },
    { question: 'Пустой вопрос', answers: [] },
  ],
  attachments: [{ id: randomUUID(), name: 'план.pdf' }],
  utm: { utm_source: 'yandex', utm_campaign: 'доступная среда' },
  website: '',
  startedAt: 123,
  requestId: randomUUID(),
};

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'passport-mail-'));
  const filename = join(directory, 'site.sqlite');
  const store = new Store(filename);
  const db = new DatabaseSync(filename);
  const cleanup: (() => void | Promise<void>)[] = [];
  const beforeClose = (close: () => void | Promise<void>) => {
    cleanup.push(close);
  };
  t.after(async () => {
    for (const close of cleanup.toReversed()) await close();
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  function insert(id = randomUUID()) {
    store.insertLead(id, 'hash-' + id, payload, createdAt, 'express');
    return id;
  }
  const count = (table: string) =>
    db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n;
  return { directory, filename, store, db, insert, count, beforeClose };
}

async function until(predicate: () => boolean) {
  const deadline = performance.now() + 3000;
  while (!predicate()) {
    assert.ok(
      performance.now() < deadline,
      'Timed out waiting for mail worker',
    );
    await pause(5);
  }
}

function transport(send: MailTransport['send']): MailTransport {
  return { send, async verify() {}, close() {} };
}

test('a lead, central outbox and mail job commit together, with no second job after an identical retry', (t) => {
  const f = fixture(t);
  f.db.exec(`
    CREATE TABLE boykov_lead_outbox(id TEXT PRIMARY KEY,payload TEXT,created_at TEXT);
    CREATE TRIGGER boykov_lead_capture AFTER INSERT ON leads BEGIN
      INSERT INTO boykov_lead_outbox VALUES(NEW.id,NEW.payload,NEW.created_at);
    END;
    CREATE TRIGGER reject_mail BEFORE INSERT ON lead_mail_outbox BEGIN
      SELECT RAISE(ABORT,'synthetic-mail-queue-failure');
    END;
  `);
  const id = randomUUID();
  assert.throws(() => f.insert(id), /synthetic-mail-queue-failure/);
  for (const table of ['leads', 'boykov_lead_outbox', 'lead_mail_outbox'])
    assert.equal(f.count(table), 0);
  f.db.exec('DROP TRIGGER reject_mail');
  f.insert(id);
  f.insert(id);
  for (const table of ['leads', 'boykov_lead_outbox', 'lead_mail_outbox'])
    assert.equal(f.count(table), 1);
});

test('schema eight preserves the central trigger, leads and AI without emailing old records', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'passport-mail-migration-'));
  const filename = join(directory, 'site.sqlite');
  new Store(filename).close();
  const db = new DatabaseSync(filename);
  db.exec(`DROP TABLE lead_mail_outbox; PRAGMA user_version=8;
    CREATE TABLE boykov_lead_outbox(id TEXT PRIMARY KEY,payload TEXT,created_at TEXT);
    CREATE TRIGGER boykov_lead_capture AFTER INSERT ON leads BEGIN
      INSERT INTO boykov_lead_outbox VALUES(NEW.id,NEW.payload,NEW.created_at);
    END;`);
  db.prepare('INSERT INTO leads VALUES (?,?,?,?,?,?)').run(
    'old',
    'old-hash',
    JSON.stringify(payload),
    createdAt,
    'contact',
    'new',
  );
  const oldTables = db
    .prepare(
      "SELECT name,sql FROM sqlite_master WHERE name IN ('ai_materials','articles','boykov_lead_capture') ORDER BY name",
    )
    .all();
  const store = new Store(filename);
  t.after(() => {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 9);
  assert.equal(store.isAvailable(), true);
  assert.equal(store.findLeadHash('old'), 'old-hash');
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM lead_mail_outbox').get()!.n,
    0,
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT name,sql FROM sqlite_master WHERE name IN ('ai_materials','articles','boykov_lead_capture') ORDER BY name",
      )
      .all(),
    oldTables,
  );
  store.insertLead('new', 'new-hash', payload, createdAt, 'contact');
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM boykov_lead_outbox').get()!.n,
    2,
  );
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM lead_mail_outbox').get()!.n,
    1,
  );
});

test('two connections cannot send one live lease and stale acknowledgements cannot finish a reclaimed job', (t) => {
  const f = fixture(t);
  f.insert();
  const other = new Store(f.filename);
  f.beforeClose(() => {
    other.close();
    assert.equal(other.isAvailable(), false);
    assert.equal(f.store.isAvailable(), true);
  });
  const first = f.store.mail.claim(1000)!;
  assert.ok(first);
  assert.equal(other.mail.claim(1001), undefined);
  const next = other.mail.claim(301001)!;
  assert.equal(next.id, first.id);
  assert.notEqual(next.token, first.token);
  f.store.mail.sent(first, 301002);
  assert.equal(
    f.db.prepare('SELECT sent_at FROM lead_mail_outbox').get()!.sent_at,
    null,
  );
  other.mail.retry(next, 'EAUTH', 301002);
  assert.equal(f.store.mail.claim(301003), undefined);
  const retry = f.store.mail.claim(421002)!;
  assert.equal(retry.attempts, 3);
  f.store.mail.sent(retry, 421003);
  assert.equal(other.mail.claim(9999999), undefined);
  const row = f.db
    .prepare('SELECT payload,sent_at,last_error FROM lead_mail_outbox')
    .get()!;
  assert.equal(row.payload, null);
  assert.equal(row.last_error, null);
  assert.equal(row.sent_at, new Date(421003).toISOString());
});

test('a failed mail migration preserves version eight and its existing lead before a retry', (t) => {
  const directory = mkdtempSync(
    join(tmpdir(), 'passport-mail-migration-failure-'),
  );
  const filename = join(directory, 'site.sqlite');
  new Store(filename).close();
  const db = new DatabaseSync(filename);
  db.exec(
    'DROP TABLE lead_mail_outbox; PRAGMA user_version=8; CREATE VIEW lead_mail_outbox AS SELECT id FROM leads',
  );
  db.prepare('INSERT INTO leads VALUES (?,?,?,?,?,?)').run(
    'preserved',
    'hash',
    '{}',
    createdAt,
    'contact',
    'new',
  );
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert.throws(() => new Store(filename), /already exists/);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 8);
  assert.equal(db.prepare('SELECT count(*) AS n FROM leads').get()!.n, 1);
  db.exec('DROP VIEW lead_mail_outbox');
  const retried = new Store(filename);
  try {
    assert.equal(retried.findLeadHash('preserved'), 'hash');
    assert.equal(retried.isAvailable(), true);
  } finally {
    retried.close();
  }
});

test('readable mail keeps user content out of routing and preserves one Message-ID across retries', () => {
  const job = {
    id: randomUUID(),
    payload: JSON.stringify(payload),
    createdAt,
    attempts: 1,
    token: 'lease',
  };
  const message = leadMailMessage(job, origin);
  assert.match(message.text, /Имя: Проверка почтовой доставки/);
  assert.match(message.text, /Дата: 14.12.2026, 12:30 МСК/);
  assert.match(message.text, /Телефон: \+79990000000/);
  assert.match(message.text, /Какие документы\?: Анкета ОСИ/);
  assert.match(message.text, /Вторая строка/);
  assert.match(message.text, /план.pdf/);
  assert.match(message.text, /Источник: yandex/);
  assert.match(message.text, /https:\/\/pasport-dostupnosty.ru\/admin\//);
  assert.doesNotMatch(
    message.text,
    /startedAt|requestId|Пустой вопрос|"questions"/,
  );
  assert.equal(message.replyTo, payload.email);
  assert.equal(
    leadMailMessage({ ...job, attempts: 2, token: 'new' }, origin).messageId,
    message.messageId,
  );
  const malicious = leadMailMessage(
    {
      ...job,
      payload: JSON.stringify({
        ...payload,
        email: 'x@example.invalid\r\nBcc: other@example.invalid',
        name: 'Danger\r\nBcc: other@example.invalid',
        sourcePage: '//other.example/',
      }),
    },
    origin,
  );
  assert.equal(malicious.subject, message.subject);
  assert.equal(malicious.replyTo, undefined);
  assert.doesNotMatch(malicious.text, /Страница:/);
});

test('SMTP failure leaves the lead saved; later ticks retry without overlap or a browser', async (t) => {
  const f = fixture(t);
  f.insert();
  let now = 1000;
  let attempts = 0;
  let active = 0;
  const messages: MailMessage[] = [];
  const errors: unknown[] = [];
  const stop = startMailWorker(
    f.store.mail,
    transport(async (message) => {
      attempts++;
      assert.equal(++active, 1);
      messages.push(message);
      await pause(25);
      active--;
      if (attempts === 1)
        throw Object.assign(new Error('PRIVATE_PASSWORD'), {
          code: 'EAUTH',
          response: 'PRIVATE_CONTACT',
        });
    }),
    origin,
    (error) => errors.push(error),
    { now: () => now, interval: 5 },
  );
  f.beforeClose(stop);
  await until(() => errors.length === 1);
  assert.equal(attempts, 1);
  assert.equal(f.count('leads'), 1);
  assert.equal(
    f.db.prepare('SELECT last_error FROM lead_mail_outbox').get()!.last_error,
    'EAUTH',
  );
  assert.deepEqual(errors, [{ code: 'EAUTH' }]);
  now += 60_000;
  await until(
    () =>
      f.db.prepare('SELECT sent_at FROM lead_mail_outbox').get()!.sent_at !==
      null,
  );
  assert.equal(attempts, 2);
  assert.equal(messages[0].messageId, messages[1].messageId);
  await stop();
  now += 100000;
  await pause(20);
  assert.equal(attempts, 2);
});

test('shutdown cancels the active SMTP send and leaves its job available after restart', async (t) => {
  const f = fixture(t);
  f.insert();
  let started = false;
  let closed = false;
  const client = transport(async (_message, signal) => {
    started = true;
    await new Promise<void>((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new Error('stopped')), {
        once: true,
      });
    });
  });
  client.close = () => {
    closed = true;
  };
  const errors: unknown[] = [];
  const stop = startMailWorker(
    f.store.mail,
    client,
    origin,
    (error) => errors.push(error),
    { interval: 5 },
  );
  f.beforeClose(stop);
  await until(() => started);
  await stop();
  assert.equal(closed, true);
  assert.deepEqual(errors, []);
  const job = f.store.mail.claim();
  assert.ok(job);
  assert.equal(job.attempts, 2);
});

test('pending mail survives lead deletion, a verified backup and restore, and a process reopening', async (t) => {
  const f = fixture(t);
  const id = f.insert();
  f.db.prepare('DELETE FROM leads WHERE id=?').run(id);
  assert.equal(f.count('leads'), 0);
  const snapshot = join(f.directory, 'backup');
  const metadata = await createBackup(f.filename, snapshot);
  assert.equal(metadata.schemaVersion, 9);
  assert.equal(metadata.counts.lead_mail_outbox, 1);
  assert.deepEqual(await verifyBackup(snapshot), metadata);
  const restored = await restoreBackup(snapshot, join(f.directory, 'restore'));
  const reopened = new Store(restored.databasePath);
  try {
    const job = reopened.mail.claim()!;
    assert.equal(job.id, id);
    assert.deepEqual(JSON.parse(job.payload), payload);
    reopened.mail.sent(job);
  } finally {
    reopened.close();
  }
  const sent = new Store(restored.databasePath);
  try {
    assert.equal(sent.mail.claim(), undefined);
  } finally {
    sent.close();
  }
});

test('mail diagnostics never log credentials, SMTP response, contacts or document names', () => {
  const events: FailureEvent[] = [];
  const diagnostics = new Diagnostics((line) => events.push(JSON.parse(line)));
  diagnostics.failure('lead_mail', {
    code: 'EAUTH',
    message: 'SECRET_PASSWORD',
    response: 'PRIVATE_CONTACT',
    attachments: 'PRIVATE_FILE',
  });
  assert.equal(events[0].code, 'EAUTH');
  assert.equal(events[0].operation, 'lead_mail');
  assert.doesNotMatch(
    JSON.stringify(events),
    /SECRET_PASSWORD|PRIVATE_CONTACT|PRIVATE_FILE/,
  );
});

test('the real lead API queues one mail while SMTP is disabled and preserves the successful retry contract', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'passport-mail-api-'));
  const config: Config = {
    production: true,
    host: '127.0.0.1',
    port: 0,
    databasePath: join(directory, 'site.sqlite'),
    trustProxy: 0,
    adminPasswordHash: '',
    adminSessionSecret: '',
  };
  const application = await createApplication(config);
  const server = application.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  config.appOrigin = 'http://127.0.0.1:' + address.port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await application.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const lead = {
    requestId: randomUUID(),
    source: 'contact',
    name: 'Проверка',
    phone: '+79990000000',
    email: 'synthetic@example.invalid',
    consent: true,
    website: '',
    startedAt: Date.now() - 5000,
    pageUrl: config.appOrigin + '/',
    utm: {},
    comment: 'Почтовая очередь',
  };
  const submit = () =>
    fetch(config.appOrigin + '/api/leads', {
      method: 'POST',
      headers: {
        Origin: config.appOrigin!,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(lead),
      signal: AbortSignal.timeout(5000),
    });
  for (let retry = 0; retry < 2; retry++) {
    const response = await submit();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, id: lead.requestId });
  }
  assert.equal(application.store.listLeads().length, 1);
  const job = application.store.mail.claim()!;
  assert.equal(job.id, lead.requestId);
  assert.match(
    leadMailMessage(job, config.appOrigin).text,
    /Комментарий: Почтовая очередь/,
  );
  assert.equal(application.store.mail.claim(), undefined);
});
