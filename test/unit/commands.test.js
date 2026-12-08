'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { HELP, COMMANDS, KEYS, handleCommand } = require('../../lib/commands');
const DunePlayer = require('../../lib/dune-player');

/**
 * Fake player that records the IR buttons and API commands it was asked for.
 *
 * @param {object} [opts] - Behaviour
 * @param {string} [opts.state] - player_state reported by the status
 * @param {Error} [opts.fail] - Every request rejects with it
 * @param {object} [opts.answer] - Answer of every command
 * @returns {any} Fake DunePlayer
 */
function fakePlayer({ state = 'navigator', fail, answer = { command_status: 'ok' } } = {}) {
    const p = new DunePlayer('192.0.2.1');
    p.calls = [];
    p.sendCommand = async (cmd, params = {}) => {
        p.calls.push([cmd, params]);
        if (fail) {
            throw fail;
        }
        if (cmd === 'status') {
            return { command_status: 'ok', player_state: state, android_app_active: '0' };
        }
        return answer;
    };
    return p;
}
const issued = p => p.calls.filter(([cmd]) => cmd !== 'status');

describe('commands: help', () => {
    it('answers {help: string, commands: [{command, write: boolean}]}', async () => {
        const a = await handleCommand(null, 'help', {});
        assert.equal(typeof a.help, 'string');
        assert.ok(a.help.length > 100 && a.help.length < 20000);
        assert.ok(Array.isArray(a.commands));
        for (const c of a.commands) {
            assert.equal(typeof c.command, 'string');
            assert.match(c.command, /^[A-Za-z][A-Za-z0-9_.:-]{0,39}$/);
            assert.equal(typeof c.write, 'boolean');
        }
        assert.equal(a.error, undefined);
    });

    it('is stable text without live values', async () => {
        const a = await handleCommand(fakePlayer(), 'help');
        const b = await handleCommand(null, 'help');
        assert.equal(a.help, b.help);
        assert.equal(a.help, HELP);
    });

    it('marks the shared commands with their family standard', () => {
        const std = COMMANDS.filter(c => c.standard);
        assert.deepEqual(std.map(c => c.standard).sort(), ['tv.power', 'tv.remote']);
        for (const c of std) {
            assert.match(c.standard, /^tv\.[a-z][A-Za-z]+$/);
            assert.equal(c.command, c.standard);
            assert.equal(c.write, true);
        }
    });

    it('handles every listed command (no NOT_SUPPORTED for them)', async () => {
        for (const { command } of COMMANDS) {
            const a = await handleCommand(fakePlayer(), command, { key: 'ok', on: true });
            assert.notEqual(a.reason, 'NOT_SUPPORTED', command);
            assert.equal(a.error, undefined, command);
        }
    });

    it('lists every command the handler knows (nothing hidden but testConnection)', () => {
        const src = fs.readFileSync(path.join(__dirname, '../../lib/commands.js'), 'utf8');
        const handled = [...src.matchAll(/command [!=]== '([^']+)'/g)].map(m => m[1]);
        const listed = COMMANDS.map(c => c.command);
        for (const c of handled) {
            assert.ok(listed.includes(c), `${c} is handled but not listed`);
        }
        assert.ok(!listed.includes('testConnection'));
    });

    it('io-package.json declares help and keeps the message box', () => {
        const io = JSON.parse(fs.readFileSync(path.join(__dirname, '../../io-package.json'), 'utf8'));
        assert.equal(io.common.messagebox, true);
        assert.equal(io.common.supportedMessages?.help, true);
        // a supportedMessages object with only false values would switch the message box off
        assert.ok(Object.values(io.common.supportedMessages).some(v => v !== false));
    });
});

describe('commands: tv.remote', () => {
    it('maps every standard key of the catalog except channelUp/channelDown', async () => {
        const std = ['up', 'down', 'left', 'right', 'ok', 'back', 'home', 'menu', 'play', 'pause'];
        std.push('volumeUp', 'volumeDown', 'mute', ...'0123456789'.split(''));
        for (const key of std) {
            const p = fakePlayer();
            const a = await handleCommand(p, 'tv.remote', { key, device: 'whatever' });
            assert.deepEqual(a, { ok: true, key }, key);
            assert.equal(issued(p).length, 1, key);
        }
        for (const key of ['channelUp', 'channelDown']) {
            const a = await handleCommand(fakePlayer(), 'tv.remote', { key });
            assert.equal(a.reason, 'NOT_SUPPORTED');
            assert.equal(typeof a.error, 'string');
        }
    });

    it('sends the right codes', async () => {
        let p = fakePlayer();
        await handleCommand(p, 'tv.remote', { key: 'OK' });
        assert.deepEqual(issued(p), [['ir_code', { ir_code: DunePlayer.IR_CODES.ENTER }]]);
        p = fakePlayer();
        await handleCommand(p, 'tv.remote', { key: 'home' });
        assert.deepEqual(issued(p), [['main_screen', {}]]);
        p = fakePlayer();
        await handleCommand(p, 'tv.remote', { key: 7 });
        assert.deepEqual(issued(p), [['ir_code', { ir_code: DunePlayer.IR_CODES[7] }]]);
    });

    it('refuses a missing or unknown key with BAD_REQUEST', async () => {
        assert.equal((await handleCommand(fakePlayer(), 'tv.remote', {})).reason, 'BAD_REQUEST');
        assert.equal((await handleCommand(fakePlayer(), 'tv.remote')).reason, 'BAD_REQUEST');
        assert.equal((await handleCommand(fakePlayer(), 'tv.remote', { key: 'warp' })).reason, 'BAD_REQUEST');
    });

    it('answers NOT_CONNECTED without a player and on a network error, TIMEOUT on a timeout', async () => {
        assert.equal((await handleCommand(null, 'tv.remote', { key: 'up' })).reason, 'NOT_CONNECTED');
        const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        assert.equal((await handleCommand(fakePlayer({ fail: refused }), 'tv.remote', { key: 'up' })).reason, 'NOT_CONNECTED');
        const timeout = new Error('Request timeout');
        assert.equal((await handleCommand(fakePlayer({ fail: timeout }), 'tv.remote', { key: 'up' })).reason, 'TIMEOUT');
    });

    it('reports a command the player refused as an error', async () => {
        const a = await handleCommand(fakePlayer({ answer: { command_status: 'failed' } }), 'tv.remote', { key: 'up' });
        assert.equal(typeof a.error, 'string');
    });

    it('has an action for every documented extra key', () => {
        for (const k of ['stop', 'next', 'previous', 'rewind', 'forward', 'info', 'audio', 'subtitle', 'popupmenu', 'power']) {
            assert.equal(typeof KEYS[k], 'function', k);
        }
    });
});

describe('commands: tv.power', () => {
    it('wakes a player in standby with POWER', async () => {
        const p = fakePlayer({ state: 'standby' });
        assert.deepEqual(await handleCommand(p, 'tv.power', { on: true }), { ok: true, on: true });
        assert.deepEqual(issued(p), [['ir_code', { ir_code: DunePlayer.IR_CODES.POWER }]]);
    });

    it('sends a running player to standby', async () => {
        const p = fakePlayer({ state: 'file_playback' });
        assert.deepEqual(await handleCommand(p, 'tv.power', { on: false }), { ok: true, on: false });
        assert.deepEqual(issued(p), [['standby', {}]]);
    });

    it('does nothing when the player is already in the wanted state', async () => {
        let p = fakePlayer({ state: 'navigator' });
        assert.deepEqual(await handleCommand(p, 'tv.power', { on: true }), { ok: true, on: true });
        assert.equal(issued(p).length, 0);
        p = fakePlayer({ state: 'standby' });
        assert.deepEqual(await handleCommand(p, 'tv.power', { on: false }), { ok: true, on: false });
        assert.equal(issued(p).length, 0);
    });

    it('refuses a missing or non-boolean "on" with BAD_REQUEST', async () => {
        assert.equal((await handleCommand(fakePlayer(), 'tv.power', {})).reason, 'BAD_REQUEST');
        assert.equal((await handleCommand(fakePlayer(), 'tv.power', { on: 'yes' })).reason, 'BAD_REQUEST');
    });

    it('answers NOT_CONNECTED / TIMEOUT', async () => {
        assert.equal((await handleCommand(null, 'tv.power', { on: true })).reason, 'NOT_CONNECTED');
        const timeout = new Error('Request timeout');
        assert.equal((await handleCommand(fakePlayer({ fail: timeout }), 'tv.power', { on: true })).reason, 'TIMEOUT');
    });
});

describe('commands: unknown', () => {
    it('answers NOT_SUPPORTED for commands Dune HD does not have', async () => {
        for (const c of ['tv.getApps', 'tv.launchApp', 'tv.getInputs', 'tv.setInput', 'tv.getChannels', 'foo']) {
            const a = await handleCommand(fakePlayer(), c, {});
            assert.equal(a.reason, 'NOT_SUPPORTED', c);
            assert.equal(typeof a.error, 'string', c);
        }
    });
});
