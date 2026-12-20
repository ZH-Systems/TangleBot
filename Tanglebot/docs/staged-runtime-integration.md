# Local staged runtime extension

The existing separate launcher, `node scripts/staging-wheel.js private-local-config.json`,
can opt into a local registration and operational gateway without starting the legacy bot.
It retains the existing wheel configuration and separate port 55891. Add a runtime object:

```json
{
  "enabled": true,
  "origin": "http://127.0.0.1:5173",
  "clanIds": ["SYNTHETIC-CLAN-UUID"],
  "personas": [
    {
      "token": "GENERATE_A_DISTINCT_RANDOM_LOCAL_TOKEN_AT_LEAST_43_CHARACTERS",
      "actor": {
        "clanId": "SYNTHETIC-CLAN-UUID",
        "guildId": "TEST-GUILD-ID",
        "discordId": "TEST-USER-ID",
        "displayName": "Test member",
        "userId": null
      }
    }
  ],
  "wom": {
    "mode": "fixture",
    "fixtures": {
      "players": {
        "runtime new": { "status": "observed", "womId": "987654333", "displayName": "Runtime New" }
      }
    }
  },
  "workers": false
}
```

Replace placeholders with synthetic records in a disposable database, never production
identities or a production bot token. Use the test member and a distinct staged staff
persona (its Auth UUID and Discord ID must pass the database capability checks); do not
send tokens to anyone. Generate each using node crypto randomBytes(32).toString('base64url').
The gateway uses fixed actor context and loopback port 55892. Input is action and input
only. The manual web console is a Vite development HTML entry, not a production route.
The Discord command is guild-scoped /staging-register and uses the allowlisted persona
for that user's actual interaction ID. For role delivery, opt in separately with
runtime.roleDelivery.enabled and exactly three test ordinary role IDs; the runtime
requires a dedicated guild and explicitly configured Discord subjects.

Workers only run when runtime.workers is true. Fixture WOM is the default recommended
choice. To explicitly test WOM reads, choose mode read-only and provide groupIds and
competitionIds as decimal strings. No tracking/update calls are made. Competition results
are held when individual competition result freshness cannot be established. Actual WOM
response contracts must be checked before any release.

The new gateway does not replace the production tanglebot DB adapter. The stage guard
requires a local named disposable database and postgres; production credentials,
deployment, role changes, and migration execution remain prohibited during the live event.
