import nodemailer, { Transporter } from 'nodemailer';
import { config } from '../config';

export interface EmailOptions {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

type MailerMode = 'memory' | 'smtp' | 'console';

/**
 * Outgoing email for the safety service.
 *
 * - NODE_ENV=test     → 'memory': mails are kept in an array (getSentMails) and never sent.
 * - SMTP_HOST set     → 'smtp': mails are sent through Nodemailer's SMTP transport.
 * - otherwise         → 'console': development prints the mail with a warning;
 *                       production refuses to send (callers turn that into a 502).
 */
export class MailerService {
  private sentMails: EmailOptions[] = [];
  private transporter: Transporter | null = null;
  readonly mode: MailerMode;

  constructor() {
    if (config.nodeEnv === 'test') {
      this.mode = 'memory';
    } else if (config.smtpHost) {
      this.mode = 'smtp';
      this.transporter = nodemailer.createTransport({
        host: config.smtpHost,
        port: config.smtpPort,
        secure: config.smtpSecure,
        auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPass } : undefined,
      });
    } else {
      this.mode = 'console';
    }
  }

  /**
   * Checks the SMTP connection once at startup. Logs the outcome (never the password) and never throws.
   */
  public async verifyConnection(): Promise<boolean> {
    if (this.mode === 'memory') return true;

    if (this.mode === 'console') {
      if (config.nodeEnv === 'production') {
        console.error('[MailerService] SMTP is not configured (SMTP_HOST is empty): OTP emails cannot be delivered.');
      } else {
        console.warn('[MailerService] SMTP is not configured: emails will be printed to this log instead of sent.');
      }
      return false;
    }

    const target = `${config.smtpHost}:${config.smtpPort} (secure=${config.smtpSecure}${
      config.smtpUser ? `, user=${config.smtpUser}` : ''
    })`;
    try {
      await this.transporter!.verify();
      console.log(`[MailerService] SMTP connection verified: ${target}`);
      return true;
    } catch (err: any) {
      console.error(`[MailerService] SMTP verification failed for ${target}: ${err?.message || err}`);
      return false;
    }
  }

  /**
   * Sends (or records) an email. Throws if the email could not be delivered.
   */
  public async sendMail(options: EmailOptions): Promise<boolean> {
    if (this.mode === 'memory') {
      this.sentMails.push(options);
      return true;
    }

    if (this.mode === 'console') {
      if (config.nodeEnv === 'production') {
        throw new Error('SMTP is not configured');
      }
      console.warn(
        `[MailerService] SMTP NOT CONFIGURED — email NOT sent. Printing it here for local development only.\n` +
          `  To: ${options.to}\n  Subject: ${options.subject}\n  ${options.text.replace(/\n/g, '\n  ')}`
      );
      return true;
    }

    await this.transporter!.sendMail({
      from: config.mailFrom,
      to: options.to,
      subject: options.subject,
      text: options.text,
      html: options.html,
    });
    // Never log message contents (they contain one-time codes).
    console.log(`[MailerService] Email sent to ${options.to} (subject: ${options.subject})`);
    return true;
  }

  public getSentMails(): EmailOptions[] {
    return this.sentMails;
  }

  public clearSentMails(): void {
    this.sentMails = [];
  }
}

export const mailerService = new MailerService();
