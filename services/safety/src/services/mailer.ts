import nodemailer, { Transporter } from 'nodemailer';
import { config } from '../config';

export interface EmailOptions {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/**
 * Outbound mail for OTP codes and SOS emergency-contact alerts.
 *  - SMTP_HOST set   -> real delivery through Nodemailer SMTP.
 *  - SMTP_HOST unset -> Nodemailer's JSON transport: nothing is sent, the message is written to
 *                       the service log so a developer can complete verification locally.
 *                       Production deployments must set SMTP_HOST.
 */
export class MailerService {
  private transporter: Transporter;
  public readonly mode: 'smtp' | 'log';

  constructor() {
    if (config.smtp.host) {
      this.mode = 'smtp';
      this.transporter = nodemailer.createTransport({
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.secure,
        auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
      });
    } else {
      this.mode = 'log';
      this.transporter = nodemailer.createTransport({ jsonTransport: true });
      if (config.nodeEnv !== 'test') {
        console.warn('[MailerService] SMTP_HOST not set: emails are written to this log, not delivered.');
      }
    }
  }

  public async sendMail(options: EmailOptions): Promise<void> {
    const info = await this.transporter.sendMail({ from: config.smtp.from, ...options });
    if (this.mode === 'log' && config.nodeEnv !== 'test') {
      console.log(`[MailerService] (not delivered) to=${options.to} subject="${options.subject}"\n${options.text}`);
    } else if (this.mode === 'smtp') {
      console.log(`[MailerService] Delivered to=${options.to} messageId=${info.messageId}`);
    }
  }
}

export const mailerService = new MailerService();
