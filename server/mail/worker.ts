import {
  mailErrorCode,
  type MailTransport,
} from '../../scripts/lib/lead-mail.mjs';
import type { MailRepository } from './repository';
import { leadMailMessage } from './message';

export function startMailWorker(
  queue: Pick<MailRepository, 'claim' | 'sent' | 'retry'>,
  transport: MailTransport,
  origin: string,
  onError: (error: unknown) => void,
  { interval = 15_000, now = Date.now } = {},
) {
  let stopped = false;
  let active: Promise<void> | undefined;
  const shutdown = new AbortController();
  async function deliver() {
    for (let count = 0; count < 10 && !stopped; count++) {
      const job = queue.claim(now());
      if (!job) return;
      try {
        const signal = AbortSignal.any([
          shutdown.signal,
          AbortSignal.timeout(60_000),
        ]);
        await transport.send(leadMailMessage(job, origin), signal);
        queue.sent(job, now());
      } catch (error) {
        const code = mailErrorCode(error);
        queue.retry(job, code, now(), stopped);
        if (!stopped) onError({ code });
      }
    }
  }
  function tick() {
    if (stopped || active) return;
    active = deliver()
      .catch(onError)
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(tick, interval);
  timer.unref();
  tick();
  return async () => {
    stopped = true;
    clearInterval(timer);
    shutdown.abort();
    await active;
    transport.close();
  };
}
