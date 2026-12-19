# Isolated canonical wheel worker and web gateway

This is a development executable, separate from normal bot startup. The
matching clan-event-board draft migration 20261217149000 is required.
No production integration, provider credentials, or automatic command
registration is enabled by importing these modules.

After creating a dedicated disposable PostgreSQL database with the staged
schema, a private JSON config outside the repository can be supplied to
`node scripts/staging-wheel.js private-local-config.json`. It must contain:

- mode: "isolated-staging"
- db: host "127.0.0.1", explicit local port, a
  tangle_rollout_staging_* database name, user "postgres", and its disposable
  password. The contract guard must pass. Not a live database.
- actor: userId and discordId of the explicitly verified staging staff actor.
- eventIds: IDs of only the opted-in staging snake events.
- http: port 55891, a random minimum 43-character base64url token, and the
  exact localhost Vite origin (for example http://127.0.0.1:5173).
  A random token can be generated with Node crypto.randomBytes(32).
- discord: disabled by default. To exercise actual delivery, use an
  independently created test bot, enabled true, its test token, test guildId,
  exact channelIds, confirmIsolatedTestGuild true. Set registerTestCommand true
  only to register the single scoped /staging-event-wheel command in that
  dedicated guild. Never use a production token or guild. The private
  configuration is not checked in or shared.

The server only listens on 127.0.0.1. It doesn't load the normal dispatcher,
legacy migration runner, startup alerts or other schedules; the 15-second
wheel worker is registered only with the explicit isolated Discord config.
The manual web/Discord operations both invoke the same guarded PostgreSQL
operation. Automatic due claims use the DB clock. Animation rendering uses
committed slices/index, not a second random selection. An uncertain send or
edit is held for review, and lease expiry is conservatively unknown.
The initial image message is edited with the result after the animation
duration and mentions are disabled.

Unit tests use injected transports and stores. Native GIF rendering and a
real test guild still require local acceptance. The rest of the shared
database adapter and production authorization remain inactive.
