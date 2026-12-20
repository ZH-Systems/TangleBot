# Registration questionnaire draft (M12)

Offline-only module `src/utils/registrationQuestionnaire.js` provides a channel
anchor payload, private start/resume, native modal payloads, multiline RSN
validation, add-alt form, private status renderer and opaque-token acceptance,
confirmation and explicit track actions. It is not imported by the event
dispatcher or command deployment. The Git lockfile specifies discord.js 14.27.0;
the tests use mock interactions rather than a live client.

A future trusted backend must verify the real interaction actor, allowed guild,
current campaign, session token, requested action and durable operation ID.
An opaque token is not authorization. The interface does not call WOM, execute
SQL, issue claims, register commands, post an anchor, send DMs or change roles.
The adapter cannot currently finalize a registration. It must store intake
separately from approved requirements acceptance; no real requirements text
has been approved or seeded. Exact channel configuration and device/runtime
acceptance remain separate gates. Initial modal accepts up to ten alts, 140
characters total; further alts require a future authorized backend operation.
The status preview shows eleven candidates; pagination remains a future
integration task. Run tests using `node --test tests/*.test.mjs`.
