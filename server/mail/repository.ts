import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface MailJob {
  id: string;
  payload: string;
  createdAt: string;
  attempts: number;
  token: string;
}

export class MailRepository {
  constructor(private readonly db: DatabaseSync) {}

  enqueue(id: string, payload: string, createdAt: string) {
    this.db
      .prepare(
        'INSERT INTO lead_mail_outbox(id,payload,created_at) VALUES (?,?,?)',
      )
      .run(id, payload, createdAt);
  }

  claim(now = Date.now()): MailJob | undefined {
    // One atomic statement also coordinates workers in different processes.
    return this.db
      .prepare(
        `UPDATE lead_mail_outbox
         SET lease_token=?, lease_until=?, attempts=attempts+1
         WHERE id=(SELECT id FROM lead_mail_outbox
           WHERE sent_at IS NULL AND next_attempt_at<=? AND lease_until<=?
           ORDER BY created_at,id LIMIT 1)
         RETURNING id,payload,created_at AS createdAt,attempts,lease_token AS token`,
      )
      .get(randomUUID(), now + 5 * 60_000, now, now) as MailJob | undefined;
  }

  sent(job: MailJob, now = Date.now()) {
    this.db
      .prepare(
        `UPDATE lead_mail_outbox SET sent_at=?,payload=NULL,last_error=NULL,
         lease_token=NULL,lease_until=0 WHERE id=? AND lease_token=? AND sent_at IS NULL`,
      )
      .run(new Date(now).toISOString(), job.id, job.token);
  }

  retry(job: MailJob, code: string, now = Date.now(), stopped = false) {
    const delay = stopped
      ? 0
      : Math.min(60 * 60_000, 60_000 * 2 ** Math.min(job.attempts - 1, 6));
    this.db
      .prepare(
        `UPDATE lead_mail_outbox SET next_attempt_at=?,last_error=?,
         lease_token=NULL,lease_until=0 WHERE id=? AND lease_token=? AND sent_at IS NULL`,
      )
      .run(now + delay, code, job.id, job.token);
  }
}
