# Aara Rugs API

Node.js, Express and MongoDB API for the Aara storefront and admin panel.

## Start

1. Install Node.js 20 or newer and MongoDB Community, Atlas or another MongoDB-compatible service.
2. Run `npm install` in this folder.
3. Copy `.env.example` to `.env`; set `MONGODB_URI`, a random `JWT_SECRET`, and a strong `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
4. Run `npm run dev`. The API listens on port 4000 by default.
5. Start the storefront and admin Vite apps. Configure their API URL to `http://localhost:4000` if needed.

`GET /api/storefront` returns the active brand settings, homepage settings, categories, products and pages. `/api/admin/*` requires a bearer token from `POST /api/auth/login`. Login is rate-limited and the API validates write payloads. Use HTTPS and secrets from the deployment secret manager in production.

## Razorpay checkout

Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` in this API's `.env` (or the production secret manager). Generate API keys in the Razorpay Dashboard in Test mode first. Configure a Razorpay webhook at `https://<your-api-host>/api/payments/razorpay/webhook` with the same webhook secret and subscribe to `payment.authorized`, `payment.captured`, `payment.failed`, and `order.paid`. Enable automatic payment capture in the Razorpay Dashboard so confirmed checkout payments can fulfil immediately. Keep the key secret and webhook secret server-side; the key ID is returned to the storefront for Checkout.js.

Checkout creates each order on the API using its database-verified product prices, creates the linked Razorpay order, and verifies the Checkout signature plus the payment record before marking a payment paid. The webhook is a signed fallback for captured/failed status updates. Razorpay must have the store's product currency enabled for the account; the current catalogue uses USD, so confirm international payments and USD settlement/acceptance are enabled before live use. Switch from test keys to live keys only after a complete test payment and webhook delivery check.

Image fields accept publicly reachable image URLs. For production uploads, connect an object-storage provider and save its returned URL in these fields; do not store uploaded files on an ephemeral server disk.
