import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { MailMessage } from '../../scripts/lib/lead-mail.mjs';
import type { MailJob } from './repository';

const text = (value: unknown) =>
  typeof value === 'string' ? value.trim() : '';

export function leadMailMessage(job: MailJob, origin: string): MailMessage {
  let data: unknown;
  try {
    data = JSON.parse(job.payload);
  } catch {
    throw Object.assign(new Error('Invalid lead payload.'), {
      code: 'INVALID_LEAD',
    });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw Object.assign(new Error('Invalid lead payload.'), {
      code: 'INVALID_LEAD',
    });
  const payload = data as Record<string, unknown>;
  const lines = ['Новая заявка — Паспорт доступности', ''];
  const add = (label: string, value: unknown) => {
    const content = text(value);
    if (content) lines.push(label + ': ' + content);
  };
  add('Номер заявки', job.id);
  const date = new Date(job.createdAt);
  add(
    'Дата',
    Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat('ru-RU', {
          dateStyle: 'short',
          timeStyle: 'short',
          timeZone: 'Europe/Moscow',
        }).format(date) + ' МСК'
      : job.createdAt,
  );
  add('Имя', payload.name);
  add('Телефон', payload.phone);
  add('Почта', payload.email);
  add(
    'Форма',
    payload.sourceLabel ||
      (payload.source === 'express'
        ? 'Экспресс-проверка ОСИ'
        : 'Форма обращения'),
  );
  add('Услуга', payload.serviceTitle);
  add('Объект', payload.objectTypeLabel);
  add('Дата разработки паспорта', payload.passportDevelopedAt);
  add('Комментарий', payload.comment);
  const classification = payload.classification;
  if (classification && typeof classification === 'object')
    add('Результат проверки', (classification as { type?: unknown }).type);
  if (Array.isArray(payload.questions)) {
    for (const item of payload.questions) {
      if (!item || typeof item !== 'object') continue;
      const answers: string[] = Array.isArray(item.answers)
        ? item.answers
            .map((answer: unknown) =>
              answer && typeof answer === 'object' && 'label' in answer
                ? text(answer.label)
                : text(answer),
            )
            .filter(Boolean)
        : [];
      if (text(item.question) && answers.length)
        add(text(item.question), answers.join('; '));
    }
  }
  const page = text(payload.sourcePage);
  if (/^\/(?!\/)[^\\\s?#]*$/.test(page)) add('Страница', origin + page);
  if (payload.utm && typeof payload.utm === 'object')
    for (const [key, label] of [
      ['utm_source', 'Источник'],
      ['utm_medium', 'Канал'],
      ['utm_campaign', 'Кампания'],
      ['utm_term', 'Ключевая фраза'],
      ['utm_content', 'Объявление'],
    ])
      add(label, (payload.utm as Record<string, unknown>)[key]);
  if (Array.isArray(payload.attachments) && payload.attachments.length) {
    lines.push('', 'Вложения (скачать можно после входа в админку):');
    for (const file of payload.attachments)
      if (file && typeof file === 'object' && text(file.name))
        lines.push('• ' + text(file.name));
  }
  lines.push('', 'Админка: ' + origin + '/admin/');
  const email = text(payload.email);
  const hash = createHash('sha256').update(job.id).digest('hex');
  return {
    messageId: '<lead-' + hash + '@' + new URL(origin).hostname + '>',
    // User input stays in the text body, never in routing or the subject.
    subject: 'Новая заявка — Паспорт доступности',
    text: lines.join('\n'),
    ...(z.email().safeParse(email).success && !/[\r\n]/.test(email)
      ? { replyTo: email }
      : {}),
  };
}
