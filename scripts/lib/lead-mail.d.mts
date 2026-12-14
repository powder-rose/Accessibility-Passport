export interface MailConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  to: string;
}
export interface MailMessage {
  messageId: string;
  subject: string;
  text: string;
  replyTo?: string;
}
export interface MailTransport {
  verify(): Promise<void>;
  send(message: MailMessage, signal?: AbortSignal): Promise<void>;
  close(): void;
}
export function readMailConfig(env?: NodeJS.ProcessEnv): MailConfig | undefined;
export function mailErrorCode(error: unknown): string;
export function createMailTransport(config: MailConfig): MailTransport;
