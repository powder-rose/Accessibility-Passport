import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  createMailTransport,
  readMailConfig,
  mailErrorCode,
} from './lib/lead-mail.mjs';

let transport;
try {
  if (existsSync('.env')) loadEnvFile('.env');
  const config = readMailConfig();
  const operation = process.argv[2];
  if (!['verify', 'test', 'status'].includes(operation))
    throw new Error('Unknown operation.');
  if (operation === 'status') {
    const filename = process.env.DATABASE_PATH || './data/site.sqlite';
    const db = new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
    try {
      const status = db
        .prepare(
          `SELECT count(*) FILTER(WHERE sent_at IS NULL) AS pending,
           count(*) FILTER(WHERE sent_at IS NOT NULL) AS acceptedBySmtp,
           min(created_at) FILTER(WHERE sent_at IS NULL) AS oldestPendingAt,
           count(*) FILTER(WHERE sent_at IS NULL AND last_error IS NOT NULL) AS retrying
           FROM lead_mail_outbox`,
        )
        .get();
      const errors = db
        .prepare(
          `SELECT last_error AS code,count(*) AS count FROM lead_mail_outbox
           WHERE sent_at IS NULL AND last_error IS NOT NULL GROUP BY last_error`,
        )
        .all()
        .map(({ code, count }) => ({ code: mailErrorCode({ code }), count }));
      console.log(JSON.stringify({ enabled: !!config, ...status, errors }));
    } finally {
      db.close();
    }
  } else {
    if (!config) {
      console.error(
        'MAIL_DISABLED: set LEAD_MAIL_ENABLED=1 and SMTP settings.',
      );
      process.exitCode = 1;
    } else {
      transport = createMailTransport(config);
      if (operation === 'verify') {
        await transport.verify();
        console.log('SMTP_AUTH_OK');
      } else {
        await transport.send({
          messageId:
            '<mail-test-' +
            randomUUID() +
            '@' +
            config.from.split('@')[1] +
            '>',
          subject: 'Проверка почты — Паспорт доступности',
          text: 'Это проверка доставки писем с сайта «Паспорт доступности».\nЕсли вы получили это письмо, почтовый канал работает.',
        });
        console.log('TEST_ACCEPTED_BY_SMTP');
      }
    }
  }
} catch (error) {
  // Provider errors can contain credentials, recipients and the message body.
  console.error('MAIL_ERROR=' + mailErrorCode(error));
  process.exitCode = 1;
} finally {
  transport?.close();
}
