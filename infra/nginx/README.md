# Nginx Reverse Proxy & TLS Setup Guide
### Group 05 "Stack Kings" — Module 4: Amaraweera MTP (244015X)

---

## 1. Overview
The Nginx edge router terminates HTTPS (port 443) and WebSockets (`wss://`), enforces leaky-bucket API rate limits (20 req/s, burst 40), and routes traffic across internal Docker services:
- `/ws` ──► `safety-service:4400` (RFC 6455 WebSockets with 120s timeout)
- `/api/` ──► `gateway:8080` (REST microservices)
- `/tiles/` ──► answered by nginx itself with `503` "Vector tiles are not configured" (no tile data
  ships with the repo; the apps use their own map tiles)
- `/` ──► `dashboards:3005` (Next.js admin & government dashboards)

Port 80 only serves `/healthz` and the ACME challenge, and redirects everything else to HTTPS.

### Client IP chain
nginx sets `X-Forwarded-For` (`$proxy_add_x_forwarded_for`) on `/ws`, `/api/` and `/`. The gateway
appends its own hop (`xfwd`), and safety-service trusts `X-Forwarded-For` only from loopback and
private-network hops (`TRUST_PROXY`), so its OTP rate limiter keys on the real client address.
Keep that header on any new `location` that proxies to a service with per-IP limits.

nginx's own `api_limit` (20 req/s per client, burst 40) uses `$binary_remote_addr` and so is per
real client. The gateway's global limiter (300 / 15 min) currently keys on the socket address,
which behind nginx is the nginx container for every user: reported to the gateway owners.

### Dev vs production
In local development the apps talk to the gateway (`:18080`) and to safety-service's WebSocket
(`:14400/ws`) directly, without nginx. Through nginx the same calls are
`https://<host>/api/v1/...` and `wss://<host>/ws`; the gateway rewrites `/api/v1/<service>` to the
service's own path.

---

## 2. Let's Encrypt & Certbot Renewal (Production VM)
On the staging/production cloud VM, obtain official certificates with Certbot:

```bash
# 1. Obtain Certificate via Webroot
docker run -it --rm --name certbot \
  -v "/etc/letsencrypt:/etc/letsencrypt" \
  -v "/var/lib/letsencrypt:/var/lib/letsencrypt" \
  -v "/var/www/certbot:/var/www/certbot" \
  certbot/certbot certonly --webroot \
  -w /var/www/certbot \
  -d api.ecocommute.lk \
  --email pariamaraweera22@gmail.com \
  --agree-tos --no-eff-email

# 2. Test Automated Renewal Dry Run
certbot renew --dry-run

# 3. Reload Nginx without downtime
docker exec shuttle_nginx nginx -s reload
```

---

## 3. Local Development Mode
The container builds with self-signed certificates in `/etc/nginx/ssl/live/`, allowing immediate testing over `https://localhost` or `https://127.0.0.1.nip.io`.
