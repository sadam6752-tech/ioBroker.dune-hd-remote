'use strict';

/**
 * sendTo commands for AI agents and scripts, and the self-description `help`
 * (common.supportedMessages.help, js-controller PR 3638).
 *
 * Shared commands follow the catalog of ioBroker.assistant (HELP.md, family `tv`).
 * Dune HD has no app list, no inputs and no channel list over its IP control, so only
 * tv.remote and tv.power are offered; every other command answers NOT_SUPPORTED.
 *
 * Not listed on purpose: `testConnection` only serves the test button of the admin
 * settings (it takes unsaved form values) and is not meant for agents.
 */

const HELP = [
    'Dune HD Remote controls one Dune HD media player per instance over its IP control (HTTP).',
    '',
    'Commands (sendTo("dune-hd-remote.<n>", command, message)):',
    '- help {} -> {help, commands}: this text.',
    '- tv.remote {key, device?} -> {ok: true, key}: presses one remote key.',
    '  Keys: up, down, left, right, ok, back, home, menu, play, pause, stop, next, previous, rewind, forward,',
    '  volumeUp, volumeDown, mute, 0-9, info, audio, subtitle, popupMenu, power.',
    '  channelUp and channelDown do not exist on Dune HD (NOT_SUPPORTED).',
    '- tv.power {on: true|false, device?} -> {ok: true, on}: on wakes the player from standby, false sends it to standby.',
    'The instance controls exactly one player, so `device` is accepted and ignored.',
    '',
    'Errors are answered as {error, reason}: NOT_CONNECTED (player IP not configured or player unreachable),',
    'TIMEOUT (player did not answer in time), BAD_REQUEST (missing or unknown parameter), NOT_SUPPORTED',
    '(command or key the player does not have, e.g. tv.getApps, tv.getInputs, tv.getChannels).',
    '',
    'States (dune-hd-remote.<n>.):',
    '- info.connection (read): player reachable.',
    '- control.power, control.play, control.pause, control.stop, control.resume, control.prev, control.next,',
    '  control.rewind, control.forward, control.mute (buttons, write true); control.volume (0-100, Android models).',
    '- navigation.up/down/left/right/ok/back/menu/home (buttons, write true).',
    '- media.playUrl (write a media URL to play it), media.seek (seconds), media.setText (text into an input field).',
    '- status.* (read only): playerStatus, playbackState, position, duration, volume, mute, currentUrl, caption,',
    '  picture, bitrate, isBuffering, audioLang, videoWidth, videoHeight.',
    '- notify.send (text or JSON {text, ...}, needs the dune-notify plugin enabled), notify.hide, notify.lastResult.',
].join('\n');

const COMMANDS = [
    { command: 'help', write: false },
    { command: 'tv.remote', write: true, standard: 'tv.remote' },
    { command: 'tv.power', write: true, standard: 'tv.power' },
];

/** Standard key names of the catalog (and a few Dune extras) → action on the player. */
const KEYS = {
    up: p => p.up(),
    down: p => p.down(),
    left: p => p.left(),
    right: p => p.right(),
    ok: p => p.ok(),
    back: p => p.back(),
    home: p => p.mainScreen(),
    menu: p => p.menu(),
    play: p => p.play(),
    pause: p => p.pause(),
    stop: p => p.stop(),
    next: p => p.next(),
    previous: p => p.prev(),
    rewind: p => p.rewind(),
    forward: p => p.forward(),
    volumeup: p => p.volumeUp(),
    volumedown: p => p.volumeDown(),
    mute: p => p.mute(),
    info: p => p.pressButton('INFO'),
    audio: p => p.audio(),
    subtitle: p => p.subtitle(),
    popupmenu: p => p.popupMenu(),
    power: p => p.power(),
};
for (let n = 0; n <= 9; n++) {
    KEYS[String(n)] = p => p.number(n);
}
const UNSUPPORTED_KEYS = new Set(['channelup', 'channeldown']);

/**
 * @param {string} error - Text for a human
 * @param {string} reason - Code of the catalog
 * @returns {{error: string, reason: string}} Failure answer
 */
const fail = (error, reason) => ({ error, reason });

/**
 * Turn a failed request into a catalog answer.
 *
 * @param {Error & {code?: string}} err - Error of the HTTP request
 * @returns {{error: string, reason: string}} Failure answer
 */
function requestError(err) {
    const msg = (err && err.message) || String(err);
    if (/timeout/i.test(msg) || err?.code === 'ETIMEDOUT') {
        return fail(`Player did not answer in time: ${msg}`, 'TIMEOUT');
    }
    return fail(`Player not reachable: ${msg}`, 'NOT_CONNECTED');
}

/**
 * A command the player refused (status other than ok).
 *
 * @param {Record<string, unknown>} result - Parsed answer of the player
 * @returns {string|null} Error text or null when the player accepted it
 */
function refused(result) {
    const status = result?.command_status;
    if (status === undefined || status === 'ok') {
        return null;
    }
    return `Player refused the command (status ${status}${result.error_name ? `, ${result.error_name}` : ''})`;
}

/**
 * Answer one agent command.
 *
 * @param {import('./dune-player') | null} player - DunePlayer of the instance, or null when no IP is configured
 * @param {string} command - sendTo command
 * @param {Record<string, unknown>} [message] - sendTo message
 * @returns {Promise<object>} Answer: success without `error`, failure {error, reason}
 */
async function handleCommand(player, command, message) {
    const msg = message && typeof message === 'object' ? message : {};
    if (command === 'help') {
        return { help: HELP, commands: COMMANDS };
    }
    if (command !== 'tv.remote' && command !== 'tv.power') {
        return fail(`Unknown command "${command}". Send "help" for the list of commands.`, 'NOT_SUPPORTED');
    }

    if (command === 'tv.remote') {
        const key = typeof msg.key === 'string' || typeof msg.key === 'number' ? String(msg.key).trim() : '';
        if (!key) {
            return fail('Parameter "key" is missing', 'BAD_REQUEST');
        }
        const k = key.toLowerCase();
        if (UNSUPPORTED_KEYS.has(k)) {
            return fail(`Dune HD has no key "${key}"`, 'NOT_SUPPORTED');
        }
        const action = KEYS[k];
        if (!action) {
            return fail(`Unknown key "${key}". Send "help" for the list of keys.`, 'BAD_REQUEST');
        }
        if (!player) {
            return fail('Player IP address is not configured', 'NOT_CONNECTED');
        }
        try {
            const why = refused(await action(player));
            return why ? { error: why } : { ok: true, key };
        } catch (err) {
            return requestError(err);
        }
    }

    // tv.power
    if (typeof msg.on !== 'boolean') {
        return fail('Parameter "on" must be true or false', 'BAD_REQUEST');
    }
    if (!player) {
        return fail('Player IP address is not configured', 'NOT_CONNECTED');
    }
    try {
        const status = await player.getStatus(false);
        const inStandby = status?.player_state === 'standby';
        if (msg.on === !inStandby) {
            return { ok: true, on: msg.on }; // already in the wanted state
        }
        // POWER toggles; from standby it wakes the player, the API command `standby` switches it off
        const why = refused(msg.on ? await player.power() : await player.standby());
        return why ? { error: why } : { ok: true, on: msg.on };
    } catch (err) {
        return requestError(err);
    }
}

module.exports = { HELP, COMMANDS, KEYS, handleCommand };
