# API-Football free-plan adapter (isolated test only)

This adapter is intentionally not imported by `server.js`. It does not affect production provider selection, match analysis, prediction, or calibration.

## Free-plan limits and data coverage

The provider currently advertises a $0 plan with 100 requests per day and access to fixtures, livescore, events, lineups, and fixture statistics. The free plan is limited by available seasons. See the official [pricing page](https://www.api-football.com/pricing).

The API documentation says fixture data can update around every 15 seconds, events around every 15 seconds, and fixture statistics around every minute, but actual availability varies by competition. Check each league-season `coverage` before interpreting missing data as an adapter defect. The documentation's listed fixture statistics include shots, shots on goal, corners, possession, cards, saves, and passes. xG and dangerous attacks are not in that documented fixture-statistics list; this adapter deliberately leaves them null.

## Configuration for a controlled test

Set `APIFOOTBALL_API_KEY` only in a private test environment. Never put the key in Android, source control, logs, or chat. The adapter sends it only in the `x-apisports-key` request header.

Supported methods:
- `getLeagues('Turkey', 2026)` to inspect league and season coverage before any match calls
- `getLiveFixtures()`
- `getFixtures('YYYY-MM-DD', 'Europe/Istanbul')`
- `getEvents(fixtureId)`
- `getStatistics(fixtureId)`

Every normalized match is marked `stale: true` and `backupOnly: true`; prediction fields are null. No fuzzy match matching is performed here. Fixture IDs must be retained exactly for event/statistics lookups. Missing xG and dangerous-attack values remain null.

## Legal and rollout notes

The provider terms prohibit reselling its data, but describe using the service to create applications and websites. This is not a blanket license for third-party logos, trademarks, or other rights-holder material; the terms place those checks on the app publisher. Do not redistribute the raw feed or sell it as a data product. Review the current terms and obtain clarification from the provider if the planned display/use is uncertain.

This branch is a test adapter only. Do not enable it in production until:
1. A valid free-plan key is configured privately.
2. The live endpoint returns real fixtures.
3. Turkish league coverage and the current season are checked from the API's `leagues` endpoint.
4. Real fixture IDs resolve to matching events and statistics.
5. Data freshness and daily request usage are measured.
6. Logo/brand permissions and intended in-app use are reviewed.

Official references:
- [Pricing](https://www.api-football.com/pricing)
- [Documentation](https://www.api-football.com/documentation-v3)
- [Terms of service](https://www.api-football.com/terms)
