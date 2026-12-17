# Gol Pusula Backend

Node.js / Express backend for the Gol Pusula Android app.

## Deploy on Render

- Runtime: Node 22
- Build command: `npm ci`
- Start command: `npm start`
- Health check path: `/health`

Set the environment variables in Render → Service → Environment. Never commit secrets to GitHub.

### Required

- `PITCHAPI_KEY`: PitchAPI API key.

### Persistent history (recommended)

1. Open the Supabase project SQL Editor.
2. Run the complete SQL file at `supabase/schema.sql`.
3. In Render Environment, set:
   - `SUPABASE_URL`: your Supabase project URL.
   - `SUPABASE_SERVICE_ROLE_KEY`: the server-only service_role/secret key.
4. Redeploy and check `/health`; `persistence` should report `supabase`.

Do not put the service role key in the Android app, a public repository, or a chat message. RLS is enabled on all three tables; the backend uses the service role key.

### Push notifications (optional until configured)

- `FIREBASE_SERVICE_ACCOUNT_JSON`: the complete Firebase service-account JSON as one environment-variable value in Render.
- The Firebase project must match the Android app's `google-services.json`.
- Enable Firebase Cloud Messaging API for that Google Cloud project.
- Android 13+ users must grant notification permission in the app settings.

The Android client registers FCM device tokens at `POST /api/notifications/register`. Tokens and opt-in preferences are persisted in Supabase when configured. Push notifications are sent for meaningful events (new live prediction, score change, or period change), not every polling cycle.

## Main endpoints

- `GET /health`
- `GET /api/matches`
- `GET /api/matches/today?tz=Europe/Istanbul`
- `GET /api/matches/live`
- `GET /api/analysis/:matchId`
- `GET /api/predictions/history`
- `POST /api/notifications/register`

## Validation

```bash
npm ci
npm run check
npm test
``

Prediction probabilities are currently provisional estimates, not calibrated betting probabilities. Do not present them as guarantees.
