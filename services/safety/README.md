# Safety Service (Module 4)

Real-time GPS tracking over WebSockets, route-deviation alerts, SOS, and corporate email OTP verification.
Runs on port `4400` (published as `14400` by `docker-compose.yml`, and reachable through the API gateway on `18080`).

## Email delivery for OTP codes

`POST /otp/request` emails a 6-digit code to a **registered, not-yet-verified** account.
`POST /otp/confirm` checks it and marks the account verified.

Email is sent with [Nodemailer](https://nodemailer.com/) over SMTP. The mailer picks a mode at startup:

| Situation | What happens |
| --- | --- |
| `NODE_ENV=test` | Mails are kept in memory (`mailerService.getSentMails()`); nothing is sent. |
| `SMTP_HOST` is set | Mails are sent through SMTP. The connection is checked at startup and the result is logged (the password is never logged). |
| `SMTP_HOST` empty, development | The mail (including the code) is printed to the service log with a warning. |
| `SMTP_HOST` empty, production | Nothing can be sent; `/otp/request` answers `502 EMAIL_SEND_FAILED`. |

### Settings

| Variable | Example | Notes |
| --- | --- | --- |
| `SMTP_HOST` | `smtp.gmail.com` / `smtp-relay.brevo.com` | Leave empty to log mails instead (development only). |
| `SMTP_PORT` | `587` | `465` for implicit TLS. |
| `SMTP_SECURE` | `false` | `true` only with port `465`. Port `587` upgrades with STARTTLS. |
| `SMTP_USER` | `you@gmail.com` | SMTP login. |
| `SMTP_PASS` | *(app password / SMTP key)* | Never commit it. |
| `MAIL_FROM` | `EcoCommute <you@gmail.com>` | Must be an address your SMTP account is allowed to send from. |

Put them in the repository root `.env` (Docker Compose reads it) or in `services/safety/.env` when running the service with `npm run dev`. Both files are git-ignored; only the `.env.example` files are committed.

### Free SMTP options

**Gmail with an App Password** (good for a handful of test mails):

1. Turn on 2-Step Verification for the Google account.
2. Create an App Password at <https://myaccount.google.com/apppasswords> (choose "Mail").
3. Set `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_USER=<the Gmail address>`,
   `SMTP_PASS=<the 16-character app password, without spaces>`, `MAIL_FROM="EcoCommute <the Gmail address>"`.

**Brevo free tier** (about 300 mails a day):

1. Create a free account at <https://www.brevo.com/> and verify a sender address under *Senders & IPs*.
2. Under *SMTP & API → SMTP*, generate an SMTP key.
3. Set `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_USER=<your Brevo SMTP login>`,
   `SMTP_PASS=<the SMTP key>`, `MAIL_FROM="EcoCommute <the verified sender address>"`.

### Testing it

1. Fill in the settings above, then restart the service:
   `docker compose up -d --build safety-service`.
2. Check the log for `SMTP connection verified`:
   `docker logs shuttle_safety_service 2>&1 | grep MailerService`.
3. Register an account with your own email, request a code, then confirm it:

   ```bash
   curl -X POST http://localhost:18080/auth/register -H 'Content-Type: application/json' \
     -d '{"email":"you@example.com","password":"Password123!","fullName":"Your Name"}'
   curl -X POST http://localhost:18080/otp/request -H 'Content-Type: application/json' \
     -d '{"email":"you@example.com"}'
   curl -X POST http://localhost:18080/otp/confirm -H 'Content-Type: application/json' \
     -d '{"email":"you@example.com","otp":"123456"}'
   ```

### Demo company domains

Registration accepts any valid email. To attach test inboxes to a demo company (so new accounts on those
domains are assigned to it), list the domains and run the seed script against your database:

```bash
cd infra/migrations
DEMO_EMAIL_DOMAINS="gmail.com,outlook.com" npm run seed:demo-domains
```

`DEMO_COMPANY_NAME` changes the company name (default `EcoCommute Demo`). List domains, never individual addresses.

### `/otp/request` responses

| Case | Status | Body |
| --- | --- | --- |
| Code sent, or no account for this email | `200` | `{ status: "success", message, expiresInMinutes }` (identical, so the endpoint cannot be used to discover accounts) |
| Account already verified | `200` | `{ status: "success", alreadyVerified: true, message }` |
| Asked again within 60 seconds | `429` | `{ error: "RATE_LIMIT_EXCEEDED", message }` |
| Email could not be sent | `502` | `{ error: "EMAIL_SEND_FAILED", message }`; the new code is cancelled |

## Tests

```bash
npm test
```

The suite needs a PostgreSQL database with the migrations and `docker/seed.sql` applied (see `DATABASE_URL` / `DB_*`).
