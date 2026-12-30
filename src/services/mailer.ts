import nodemailer from 'nodemailer';
import type { Config } from '../config';

export interface Mailer {
  configured: boolean;
  send(mail: { to: string; subject: string; text: string }): Promise<void>;
}

export function createMailer(config: Config): Mailer {
  if (!config.smtpUrl) {
    return {
      configured: false,
      send: async ({ to, subject, text }) => {
        // The text can hold a password link, so it never goes into a production log.
        if (config.production) return console.warn(`Email is not set up, so "${subject}" was not sent.`);
        console.log(`\n--- Email is not set up, so this was not sent ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n---\n`);
      },
    };
  }
  const transport = nodemailer.createTransport(config.smtpUrl);
  return {
    configured: true,
    send: async (mail) => {
      await transport.sendMail({ from: config.mailFrom, ...mail });
    },
  };
}
