'use strict';

const utils = require('@iobroker/adapter-core');
const DunePlayer = require('./lib/dune-player');
const PwaServer = require('./lib/pwa-server');
const { checkTcpPort, registerTcpPort } = require('./lib/used-resources');
const DuneNotify = require('./lib/dune-notify');
const { handleCommand } = require('./lib/commands');

class DuneHdRemote extends utils.Adapter {
    constructor(options = {}) {
        super({ ...options, name: 'dune-hd-remote' });

        this.player = null;
        this._pollingTimer = null;
        this._wasDisconnected = false;
        this._pollingIntervalMs = 5000;
        this._pwaServer = null;
        this._notify = null;

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.on('message', this.onMessage.bind(this));
    }

    async onReady() {
        // Create the object tree first, so it exists even before the player is configured
        await this._createObjects();

        const ip = this.config.playerIP;
        if (!ip) {
            this.log.error('Player IP not configured!');
            await this.setStateAsync('info.connection', { val: false, ack: true });
            return;
        }

        const port = this.config.playerPort || 80;
        const timeout = this.config.connectionTimeout || 5000;

        this.player = new DunePlayer(ip, port, timeout);
        this.log.info(`Dune HD Remote: connecting to ${ip}:${port}`);

        await this.subscribeStatesAsync('control.*');
        await this.subscribeStatesAsync('navigation.*');
        await this.subscribeStatesAsync('media.*');
        await this.subscribeStatesAsync('notify.*');

        await this._updateStatus();

        if (this.config.pollingEnabled) {
            this._pollingIntervalMs = (this.config.pollingInterval || 5) * 1000;
            this._scheduleNextPoll();
        }

        // PWA server
        if (this.config.enablePwa) {
            const pwaPort = this.config.pwaPort || 8765;
            const bindIp = this.config.pwaBindIp || '0.0.0.0';
            this._pwaServer = new PwaServer({
                playerIp: ip,
                playerPort: port,
                playerTimeout: timeout,
                pwaPort,
                bindIp,
                log: (level, msg) => this.log[level](msg),
            });
            await checkTcpPort(this, pwaPort, bindIp, 'PWA server');
            try {
                const displayHost = await this._pwaServer.start();
                await registerTcpPort(this, pwaPort, bindIp);
                const pwaUrl = `http://${displayHost}:${pwaPort}/`;
                await this.setStateAsync('info.pwaUrl', { val: pwaUrl, ack: true });
                this.log.info(`PWA remote available at: http://<iobroker-host>:${pwaPort}/`);
            } catch (err) {
                this.log.error(`Failed to start PWA server: ${err.message}`);
            }
        }

        // dune-notify plugin integration
        if (this.config.notifyEnabled) {
            this._notify = new DuneNotify({
                playerIp: ip,
                playerPort: port,
                timeout: this.config.notifyTimeout || 3000,
                log: (level, msg) => this.log[level](msg),
            });
            this.log.info(`Dune Notify: plugin integration enabled`);
        }
    }

    async onUnload(callback) {
        try {
            if (this._pollingTimer) {
                this.clearTimeout(this._pollingTimer);
                this._pollingTimer = null;
            }
            if (this._pwaServer) {
                await this._pwaServer.stop();
                this._pwaServer = null;
            }
            await this.setStateAsync('info.connection', { val: false, ack: true });
        } finally {
            callback();
        }
    }

    async onStateChange(id, state) {
        if (!state || state.ack) {
            return;
        }

        const parts = id.split('.');
        const channel = parts[2];
        const name = parts[3];

        try {
            switch (channel) {
                case 'control':
                    await this._handleControl(name, state.val);
                    break;
                case 'navigation':
                    await this._handleNavigation(name, state.val);
                    break;
                case 'media':
                    await this._handleMedia(name, state.val);
                    break;
                case 'notify':
                    await this._handleNotify(name, state.val);
                    break;
            }
        } catch (err) {
            this.log.error(`Error handling ${id}: ${err.message}`);
        }
    }

    async onMessage(obj) {
        if (!obj?.command) {
            return;
        }
        if (obj.command !== 'testConnection') {
            // Agent commands and `help` (lib/commands.js); testConnection below is admin-only
            const answer = await handleCommand(this.player, obj.command, obj.message);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, answer, obj.callback);
            }
            return;
        }
        try {
            // Use the values currently entered in the admin form (may be unsaved), fall back to saved config
            const msg = obj.message && typeof obj.message === 'object' ? obj.message : {};
            const ip = String(msg.playerIP || this.config.playerIP || '').trim();
            const port = Number(msg.playerPort || this.config.playerPort) || 80;
            const timeout = Math.min(Number(msg.connectionTimeout || this.config.connectionTimeout) || 5000, 10000);
            if (!ip) {
                this.sendTo(obj.from, obj.command, { error: 'Player IP address is not configured' }, obj.callback);
                return;
            }
            const player = new DunePlayer(ip, port, timeout);
            const result = await player.testConnection();
            if (result.success) {
                const s = result.status || {};
                const info = s.firmware_version ? ` (firmware ${s.firmware_version})` : '';
                this.sendTo(obj.from, obj.command, { result: `Connected to ${ip}:${port}${info}` }, obj.callback);
            } else {
                this.sendTo(
                    obj.from,
                    obj.command,
                    { error: `Player not reachable at ${ip}:${port}${result.error ? `: ${result.error}` : ''}` },
                    obj.callback,
                );
            }
        } catch (err) {
            this.sendTo(obj.from, obj.command, { error: err.message }, obj.callback);
        }
    }

    // ── Control handler ──────────────────────────────────────────────────────

    async _handleControl(command, value) {
        if (!this.player) {
            return;
        }

        switch (command) {
            case 'power':
                await this.player.power();
                break;
            case 'play':
                if (value) {
                    await this.player.play();
                }
                break;
            case 'pause':
                if (value) {
                    await this.player.pause();
                }
                break;
            case 'stop':
                if (value) {
                    await this.player.stop();
                }
                break;
            case 'resume':
                if (value) {
                    await this.player.resumePlayback();
                }
                break;
            case 'prev':
                if (value) {
                    await this.player.prev();
                }
                break;
            case 'next':
                if (value) {
                    await this.player.next();
                }
                break;
            case 'rewind':
                if (value) {
                    await this.player.rewind();
                }
                break;
            case 'forward':
                if (value) {
                    await this.player.forward();
                }
                break;
            case 'mute':
                if (value) {
                    await this.player.mute();
                }
                break;
            case 'volume':
                await this.player.setVolume(value);
                await this.setStateAsync('status.volume', { val: value, ack: true });
                return; // no reset for volume
        }

        // Reset button state
        if (command !== 'volume') {
            await this.setStateAsync(`control.${command}`, { val: false, ack: true });
        }
    }

    // ── Navigation handler ───────────────────────────────────────────────────

    async _handleNavigation(command, value) {
        if (!this.player || !value) {
            return;
        }

        const map = {
            up: () => this.player.up(),
            down: () => this.player.down(),
            left: () => this.player.left(),
            right: () => this.player.right(),
            ok: () => this.player.ok(),
            back: () => this.player.back(),
            menu: () => this.player.menu(),
            home: () => this.player.mainScreen(),
        };

        if (map[command]) {
            await map[command]();
        }
        await this.setStateAsync(`navigation.${command}`, {
            val: false,
            ack: true,
        });
    }

    // ── Media handler ────────────────────────────────────────────────────────

    async _handleMedia(command, value) {
        if (!this.player) {
            return;
        }

        switch (command) {
            case 'playUrl':
                if (value) {
                    await this.player.launchMediaUrl(value);
                    await this.setStateAsync('status.currentUrl', {
                        val: value,
                        ack: true,
                    });
                }
                break;
            case 'seek':
                if (typeof value === 'number') {
                    await this.player.seek(value);
                }
                break;
            case 'setText':
                if (value) {
                    await this.player.sendCommand('set_text', { text: value });
                    await this.setStateAsync('media.setText', { val: '', ack: true });
                }
                break;
        }
    }

    // ── Notify handler ──────────────────────────────────────────────────────

    async _handleNotify(command, value) {
        if (!this._notify) {
            this.log.warn('Notify: dune-notify plugin not enabled in config');
            return;
        }

        switch (command) {
            case 'send': {
                if (!value) {
                    return;
                }
                // Accept plain string or JSON object
                let params = {};
                if (typeof value === 'string') {
                    try {
                        params = JSON.parse(value);
                    } catch {
                        params = { text: value };
                    }
                } else if (typeof value === 'object') {
                    params = value;
                }
                const result = await this._notify.show(params);
                await this.setStateAsync('notify.lastResult', {
                    val: result.status === 'ok' ? 'ok' : result.message || 'error',
                    ack: true,
                });
                // Reset send state
                await this.setStateAsync('notify.send', { val: '', ack: true });
                break;
            }
            case 'hide':
                if (value) {
                    await this._notify.hide();
                    await this.setStateAsync('notify.hide', { val: false, ack: true });
                }
                break;
        }
    }

    // ── Polling scheduler ────────────────────────────────────────────────────

    _scheduleNextPoll() {
        if (this._pollingTimer) {
            this.clearTimeout(this._pollingTimer);
        }
        const interval = this._wasDisconnected
            ? (this.config.offlinePollingInterval || 30) * 1000
            : this._pollingIntervalMs;
        this._pollingTimer = this.setTimeout(() => this._pollAndReschedule(), interval);
    }

    async _pollAndReschedule() {
        await this._updateStatus();
        if (this.config.pollingEnabled) {
            this._scheduleNextPoll();
        }
    }

    // ── Status polling ───────────────────────────────────────────────────────

    async _updateStatus() {
        if (!this.player) {
            return;
        }

        try {
            const s = await this.player.getStatus(false);
            const connected = s.command_status === 'ok';

            // Log reconnection
            if (connected && this._wasDisconnected) {
                this.log.info(`Player reconnected (${this.config.playerIP})`);
                this._wasDisconnected = false;
                // reschedule immediately with normal interval
                if (this.config.pollingEnabled) {
                    this._scheduleNextPoll();
                }
            }

            await this.setStateAsync('info.connection', {
                val: connected,
                ack: true,
            });

            if (!connected) {
                this.log.debug(`Player responded but command_status=${s.command_status}`);
                return;
            }

            // player_state → simplified status
            const stateMap = {
                file_playback: 'playing',
                dvd_playback: 'playing',
                bluray_playback: 'playing',
                navigator: 'stopped',
                black_screen: 'stopped',
                standby: 'stopped',
            };
            const playerStatus = stateMap[s.player_state] || s.player_state || 'stopped';
            await this.setStateAsync('status.playerStatus', {
                val: playerStatus,
                ack: true,
            });

            if (s.playback_position !== undefined) {
                await this.setStateAsync('status.position', {
                    val: parseInt(s.playback_position) || 0,
                    ack: true,
                });
            }
            if (s.playback_duration !== undefined) {
                await this.setStateAsync('status.duration', {
                    val: parseInt(s.playback_duration) || 0,
                    ack: true,
                });
            }
            // XML uses playback_volume, text/json uses volume
            const vol = s.playback_volume !== undefined ? s.playback_volume : s.volume;
            if (vol !== undefined) {
                await this.setStateAsync('status.volume', {
                    val: parseInt(vol) || 0,
                    ack: true,
                });
            }
            // XML uses playback_mute
            const mute = s.playback_mute !== undefined ? s.playback_mute : s.mute;
            if (mute !== undefined) {
                await this.setStateAsync('status.mute', {
                    val: mute === '1' || mute === true,
                    ack: true,
                });
            }
            if (s.playback_url !== undefined) {
                await this.setStateAsync('status.currentUrl', {
                    val: s.playback_url,
                    ack: true,
                });
            }
            // Extra info from XML
            if (s.playback_caption !== undefined) {
                await this.setStateAsync('status.caption', {
                    val: s.playback_caption,
                    ack: true,
                });
            }
            if (s.playback_picture !== undefined) {
                await this.setStateAsync('status.picture', {
                    val: s.playback_picture,
                    ack: true,
                });
            }
            if (s.playback_state !== undefined) {
                await this.setStateAsync('status.playbackState', {
                    val: s.playback_state,
                    ack: true,
                });
            }
            if (s.playback_current_bitrate !== undefined) {
                await this.setStateAsync('status.bitrate', {
                    val: parseInt(s.playback_current_bitrate) || 0,
                    ack: true,
                });
            }
            if (s.playback_is_buffering !== undefined) {
                await this.setStateAsync('status.isBuffering', {
                    val: s.playback_is_buffering === '1' || s.playback_is_buffering === true,
                    ack: true,
                });
            }
            if (s['audio_track.0.lang'] !== undefined) {
                await this.setStateAsync('status.audioLang', {
                    val: s['audio_track.0.lang'],
                    ack: true,
                });
            }
            if (s.playback_video_width !== undefined) {
                await this.setStateAsync('status.videoWidth', {
                    val: parseInt(s.playback_video_width) || 0,
                    ack: true,
                });
            }
            if (s.playback_video_height !== undefined) {
                await this.setStateAsync('status.videoHeight', {
                    val: parseInt(s.playback_video_height) || 0,
                    ack: true,
                });
            }
            if (s.product_name !== undefined) {
                await this.setStateAsync('info.playerModel', {
                    val: s.product_name,
                    ack: true,
                });
            }
            if (s.firmware_version !== undefined) {
                await this.setStateAsync('info.firmwareVersion', {
                    val: s.firmware_version,
                    ack: true,
                });
            }
        } catch (err) {
            if (!this._wasDisconnected) {
                this.log.warn(`Player unreachable (${this.config.playerIP}:${this.config.playerPort}): ${err.message}`);
                this._wasDisconnected = true;
            } else {
                this.log.debug(`Player still unreachable (${this.config.playerIP}): ${err.message}`);
            }
            await this.setStateAsync('info.connection', { val: false, ack: true });
        }
    }

    // ── Object creation ──────────────────────────────────────────────────────

    async _createObjects() {
        // control channel
        await this.extendObjectAsync('control', {
            type: 'channel',
            common: { name: 'Control' },
            native: {},
        });

        const buttons = ['power', 'play', 'pause', 'stop', 'resume', 'prev', 'next', 'rewind', 'forward', 'mute'];
        for (const btn of buttons) {
            await this.extendObjectAsync(`control.${btn}`, {
                type: 'state',
                common: {
                    name: btn,
                    type: 'boolean',
                    role: `button.${btn}`,
                    read: true,
                    write: true,
                    def: false,
                },
                native: {},
            });
        }
        await this.extendObjectAsync('control.volume', {
            type: 'state',
            common: {
                name: 'Volume',
                type: 'number',
                role: 'level.volume',
                read: true,
                write: true,
                min: 0,
                max: 100,
                def: 50,
                unit: '%',
            },
            native: {},
        });

        // navigation channel
        await this.extendObjectAsync('navigation', {
            type: 'channel',
            common: { name: 'Navigation' },
            native: {},
        });
        for (const btn of ['up', 'down', 'left', 'right', 'ok', 'back', 'menu', 'home']) {
            await this.extendObjectAsync(`navigation.${btn}`, {
                type: 'state',
                common: {
                    name: btn,
                    type: 'boolean',
                    role: 'button',
                    read: true,
                    write: true,
                    def: false,
                },
                native: {},
            });
        }

        // media channel
        await this.extendObjectAsync('media', {
            type: 'channel',
            common: { name: 'Media' },
            native: {},
        });
        await this.extendObjectAsync('media.playUrl', {
            type: 'state',
            common: {
                name: 'Play URL',
                type: 'string',
                role: 'media.url',
                read: true,
                write: true,
                def: '',
            },
            native: {},
        });
        await this.extendObjectAsync('media.seek', {
            type: 'state',
            common: {
                name: 'Seek (seconds)',
                type: 'number',
                role: 'media.seek',
                read: true,
                write: true,
                def: 0,
                unit: 's',
            },
            native: {},
        });
        await this.extendObjectAsync('media.setText', {
            type: 'state',
            common: {
                name: 'Set Text (player keyboard)',
                type: 'string',
                role: 'text',
                read: true,
                write: true,
                def: '',
            },
            native: {},
        });

        // status channel
        await this.extendObjectAsync('status', {
            type: 'channel',
            common: { name: 'Status' },
            native: {},
        });
        await this.extendObjectAsync('status.playerStatus', {
            type: 'state',
            common: {
                name: 'Player Status',
                type: 'string',
                role: 'media.state',
                read: true,
                write: false,
                def: 'stopped',
                states: { stopped: 'Stopped', paused: 'Paused', playing: 'Playing' },
            },
            native: {},
        });
        await this.extendObjectAsync('status.position', {
            type: 'state',
            common: {
                name: 'Position',
                type: 'number',
                role: 'media.elapsed',
                read: true,
                write: false,
                def: 0,
                unit: 's',
            },
            native: {},
        });
        await this.extendObjectAsync('status.duration', {
            type: 'state',
            common: {
                name: 'Duration',
                type: 'number',
                role: 'media.duration',
                read: true,
                write: false,
                def: 0,
                unit: 's',
            },
            native: {},
        });
        await this.extendObjectAsync('status.volume', {
            type: 'state',
            common: {
                name: 'Volume',
                type: 'number',
                role: 'level.volume',
                read: true,
                write: false,
                def: 0,
                unit: '%',
            },
            native: {},
        });
        await this.extendObjectAsync('status.mute', {
            type: 'state',
            common: {
                name: 'Mute',
                type: 'boolean',
                role: 'media.mute',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.extendObjectAsync('status.currentUrl', {
            type: 'state',
            common: {
                name: 'Current URL',
                type: 'string',
                role: 'media.url',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.extendObjectAsync('status.caption', {
            type: 'state',
            common: {
                name: 'Caption / Channel Name',
                type: 'string',
                role: 'media.title',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.extendObjectAsync('status.picture', {
            type: 'state',
            common: {
                name: 'Channel Logo URL',
                type: 'string',
                role: 'media.cover',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.extendObjectAsync('status.playbackState', {
            type: 'state',
            common: {
                name: 'Playback State',
                type: 'string',
                role: 'media.state',
                read: true,
                write: false,
                def: '',
                states: {
                    playing: 'Playing',
                    paused: 'Paused',
                    buffering: 'Buffering',
                },
            },
            native: {},
        });
        await this.extendObjectAsync('status.bitrate', {
            type: 'state',
            common: {
                name: 'Current Bitrate',
                type: 'number',
                role: 'media.bitrate',
                read: true,
                write: false,
                def: 0,
                unit: 'bit/s',
            },
            native: {},
        });
        await this.extendObjectAsync('status.isBuffering', {
            type: 'state',
            common: {
                name: 'Is Buffering',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.extendObjectAsync('status.audioLang', {
            type: 'state',
            common: {
                name: 'Audio Language',
                type: 'string',
                role: 'media.track',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.extendObjectAsync('status.videoWidth', {
            type: 'state',
            common: {
                name: 'Video Width',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
                def: 0,
                unit: 'px',
            },
            native: {},
        });
        await this.extendObjectAsync('status.videoHeight', {
            type: 'state',
            common: {
                name: 'Video Height',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
                def: 0,
                unit: 'px',
            },
            native: {},
        });
        // info extras
        await this.extendObjectAsync('info.playerModel', {
            type: 'state',
            common: {
                name: 'Player Model',
                type: 'string',
                role: 'info.hardware',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.extendObjectAsync('info.firmwareVersion', {
            type: 'state',
            common: {
                name: 'Firmware Version',
                type: 'string',
                role: 'info.firmware',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.extendObjectAsync('info.pwaUrl', {
            type: 'state',
            common: {
                name: 'PWA Remote URL',
                type: 'string',
                role: 'info.ip',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });

        // notify channel
        await this.extendObjectAsync('notify', {
            type: 'channel',
            common: { name: 'Notifications (dune-notify plugin)' },
            native: {},
        });
        await this.extendObjectAsync('notify.send', {
            type: 'state',
            common: {
                name: 'Send Notification',
                type: 'string',
                role: 'text',
                read: true,
                write: true,
                def: '',
                desc: 'Plain text or JSON: {"text":"...","title":"...","duration":5,"icon":"info"}',
            },
            native: {},
        });
        await this.extendObjectAsync('notify.hide', {
            type: 'state',
            common: {
                name: 'Hide Notification',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: false,
            },
            native: {},
        });
        await this.extendObjectAsync('notify.lastResult', {
            type: 'state',
            common: {
                name: 'Last Notification Result',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
    }
}

if (require.main !== module) {
    module.exports = options => new DuneHdRemote(options);
} else {
    new DuneHdRemote();
}
