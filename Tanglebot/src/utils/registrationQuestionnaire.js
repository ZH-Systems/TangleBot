'use strict';

// M12 draft-only Discord-shaped UI/handler. Not imported by the live dispatcher.
// The injected service must authenticate the trusted bot context, authorize guild,
// resolve the person/current version, verify opaque tokens, and persist operation IDs.
const PREFIX = 'treg:v1:';
const EPHEMERAL = 64;
const USER_ID = /^[0-9]{15,22}$/;
const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;
const VALID_RSN = /^[A-Za-z0-9 _-]{1,12}$/;
const SAFE_STATES = Object.freeze({
  pending: 'Waiting for lookup', retryable: 'Lookup pending, retry later',
  not_found: 'Not found on WOM', resolved: 'Account found, confirm ownership',
  verified: 'Trusted ownership confirmed', review: 'Staff review required',
  rejected: 'Needs correction', withdrawn: 'Withdrawn',
});
const normalize = value => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function parseRsn(value) {
  if (typeof value !== 'string' || !VALID_RSN.test(value.trim()) || !normalize(value)) {
    throw new Error('Invalid RuneScape name. Use 1–12 valid characters.');
  }
  return value.trim();
}
function parseAlternates(raw) {
  if (typeof raw !== 'string' || raw.length > 140) throw new Error('Enter no more than 10 alternate names.');
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length > 10) throw new Error('Enter no more than 10 alternate names.');
  const values = lines.map(parseRsn);
  if (new Set(values.map(normalize)).size !== values.length) throw new Error('Duplicate alternate names. Enter each account once.');
  return values;
}
function parseRegistrationInput(primary, alternates) {
  const mainRsn = parseRsn(primary), alternateRsns = parseAlternates(alternates);
  if (alternateRsns.some(name => normalize(name) === normalize(mainRsn))) throw new Error('Your main cannot also be an alternate.');
  return { mainRsn, alternateRsns };
}
const action = (kind, token) => {
  if (typeof token !== 'string' || !TOKEN.test(token)) throw new Error('Invalid service session reference');
  return PREFIX + kind + ':' + token;
};
const button = (label, customId, style = 2) => ({ type: 2, style, label, custom_id: customId });
const row = (...components) => ({ type: 1, components });
const textInput = (id, label, style, maxLength, required, placeholder) =>
  ({ type: 4, custom_id: id, label, style, max_length: maxLength, required, placeholder });
const privateMessage = (content, components = []) => ({ content, components, allowedMentions: { parse: [] } });

function registrationEntryMessage() {
  // Only a payload builder; publishing/reconciliation of the channel anchor is not wired.
  return privateMessage('**Tangle Crew Registration**\nRegister your RuneScape accounts for future clan event participation. Start or continue privately below.', [
    row(button('Start / Continue Registration', PREFIX + 'start', 1)),
  ]);
}
function buildModal(token, alternateOnly = false) {
  const components = [];
  if (!alternateOnly) components.push(row(textInput('main_rsn', 'Main RuneScape name', 1, 12, true, 'Enter your main RSN')));
  components.push(row(textInput('alternate_rsns', 'Alternate RuneScape names', 2, 140, alternateOnly, 'One alternate RSN per line')));
  return { custom_id: action(alternateOnly ? 'alt_submit' : 'submit', token), title: alternateOnly ? 'Add Alternate Accounts' : 'Register Your Accounts', components };
}
function renderStatus(state) {
  if (!state || !['draft','pending','review','ready'].includes(state.status) || !Array.isArray(state.candidates)) {
    throw new Error('Invalid registration service response');
  }
  const lines = ['**Registration status (preview)**'];
  const current = state.candidates.slice(0, 11);
  for (const candidate of current) {
    const name = parseRsn(candidate.submittedRsn);
    if (!Object.hasOwn(SAFE_STATES, candidate.status)) throw new Error('Invalid candidate state');
    const label = candidate.primary === true ? 'Main' : 'Alt';
    const canonicalName = candidate.canonicalName == null ? null : parseRsn(candidate.canonicalName);
    if (candidate.status === 'resolved' && !canonicalName) throw new Error('Canonical confirmation name missing');
    lines.push(label + ': ' + name + (canonicalName && canonicalName !== name ? ' (WOM: ' + canonicalName + ')' : '') + ' | ' + SAFE_STATES[candidate.status]);
  }
  if (!current.length) lines.push('Enter your main RSN to begin.');
  if (state.candidates.length > current.length) lines.push('Additional accounts are saved; detailed pagination is not available in this preview.');
  if (state.status === 'ready') lines.push('Main ownership and requirements are ready for future finalization. Registration is not active.');
  else lines.push('Registration is not active. Return here to check your saved status.');
  const controls = [];
  if (state.editToken) controls.push(button('Enter / correct RSNs', action('edit', state.editToken), 1));
  if (state.addAltToken) controls.push(button('Add alternate', action('alt', state.addAltToken)));
  controls.push(button('Refresh status', PREFIX + 'start'));
  const components = [row(...controls)];
  // The backend must bind the acceptance token to the exact displayed approved
  // requirements version. Never manufacture consent from submitting the RSNs.
  if (state.requirements?.acceptToken) {
    const text = state.requirements.text;
    if (typeof text !== 'string' || !text.trim() || text.length > 700 || state.requirements.approved !== true)
      throw new Error('Approved requirements text required');
    lines.push('**Current requirements**\n' + text);
    components.push(row(button('Accept requirements', action('accept', state.requirements.acceptToken), 1)));
  }
  const confirmations = [];
  for (const candidate of current) {
    if (candidate.status === 'resolved' && candidate.confirmToken)
      confirmations.push(button('Confirm ' + parseRsn(candidate.canonicalName), action('confirm', candidate.confirmToken)));
    if (candidate.status === 'not_found' && candidate.trackToken)
      confirmations.push(button('Track ' + parseRsn(candidate.submittedRsn) + ' on WOM', action('track', candidate.trackToken)));
  }
  // Discord allows at most five action rows. Never emit a control without its
  // explicit server-issued operation token; remaining candidates can be resumed.
  for (let i = 0; i < Math.min(confirmations.length, (5-components.length)*5); i += 5) {
    components.push(row(...confirmations.slice(i, i + 5)));
  }
  const content = lines.join('\n');
  if (content.length > 2000) throw new Error('Status content exceeds Discord limit');
  return privateMessage(content, components);
}

function createRegistrationQuestionnaire({ enabled = false, service, allowedGuild } = {}) {
  // The production dispatcher never instantiates this while the freeze is active.
  if (enabled !== true) return async () => false;
  if (!service || typeof allowedGuild !== 'function'
    || ['startOrResume','saveIntake','addAlternates','acceptRequirements','confirmAccount','trackUnresolved'].some(key => typeof service[key] !== 'function')) {
    throw new TypeError('Explicit trusted registration service and guild allowlist required');
  }
  return async function handle(interaction) {
    const isCommand = interaction?.isChatInputCommand?.() && interaction.commandName === 'register';
    const isButton = interaction?.isButton?.() && typeof interaction.customId === 'string' && interaction.customId.startsWith(PREFIX);
    const isModal = interaction?.isModalSubmit?.() && typeof interaction.customId === 'string' && interaction.customId.startsWith(PREFIX);
    if (!isCommand && !isButton && !isModal) return false;
    if (!USER_ID.test(interaction.guildId ?? '') || !USER_ID.test(interaction.user?.id ?? '')
      || !USER_ID.test(interaction.id ?? '') || allowedGuild(interaction.guildId) !== true) {
      await interaction.reply({ ...privateMessage('Registration is unavailable here.'), flags: EPHEMERAL });
      return true;
    }
    const context = Object.freeze({ guildId: interaction.guildId, discordUserId: interaction.user.id, operationId: interaction.id });
    const [kind, token, extra] = isCommand ? ['start'] : interaction.customId.slice(PREFIX.length).split(':');
    if (extra !== undefined || (kind === 'start' ? token !== undefined : !TOKEN.test(token ?? ''))) {
      await interaction.reply({ ...privateMessage('Registration session is invalid. Use /register again.'), flags: EPHEMERAL });
      return true;
    }
    // Opening a modal is the initial acknowledgement. No asynchronous database
    // request can precede it; stale tokens are rejected by the later service write.
    if (isButton && ['edit','alt'].includes(kind)) {
      await interaction.showModal(buildModal(token, kind === 'alt'));
      return true;
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    try {
      let result;
      if ((isCommand || isButton) && kind === 'start') {
        result = await service.startOrResume(context);
      } else if (isModal && kind === 'submit') {
        let input;
        try { input = parseRegistrationInput(interaction.fields.getTextInputValue('main_rsn'), interaction.fields.getTextInputValue('alternate_rsns')); }
        catch (error) { await interaction.editReply(privateMessage(error.message)); return true; }
        // Explicitly not consenting. The service must stage intake independently
        // from acceptance; the existing SQL draft routine is not a direct UI adapter.
        result = await service.saveIntake(context, { token, ...input, requirementsAccepted: false });
      } else if (isModal && kind === 'alt_submit') {
        let alternateRsns;
        try { alternateRsns = parseAlternates(interaction.fields.getTextInputValue('alternate_rsns')); if (!alternateRsns.length) throw Error('Enter at least one alternate name.'); }
        catch (error) { await interaction.editReply(privateMessage(error.message)); return true; }
        result = await service.addAlternates(context, { token, alternateRsns });
      } else if (isButton && kind === 'accept') {
        result = await service.acceptRequirements(context, { token });
      } else if (isButton && kind === 'confirm') {
        result = await service.confirmAccount(context, { token });
      } else if (isButton && kind === 'track') {
        // A separate explicit click; server must verify not-found state, consent,
        // deduplication and shared rate budget. No tracking implementation here.
        result = await service.trackUnresolved(context, { token, explicitlyRequested: true });
      } else {
        await interaction.editReply(privateMessage('Registration action is unavailable. Use /register again.'));
        return true;
      }
      await interaction.editReply(renderStatus(result));
    } catch {
      // Never echo raw provider/DB errors, other owners, or sensitive data.
      await interaction.editReply(privateMessage('Registration could not be confirmed. Use /register to check your saved status.'));
    }
    return true;
  };
}
module.exports = { createRegistrationQuestionnaire, registrationEntryMessage, buildModal, parseRegistrationInput, parseAlternates, renderStatus };
