'use strict';

const fs = require('node:fs');
const { DisTube, DisTubeError, Events: DisTubeEvents, Playlist, RepeatMode, isNsfwChannel } = require('distube');
const { SpotifyPlugin } = require('@distube/spotify');
const { AuditLogEvent, RESTJSONErrorCodes } = require('discord.js');
const config = require('../config');
const i18n = require('../core/i18n');
const murphy = require('../murphy');
const vip = require('../murphy_vip');
const { YouTubePlugin, GenericPlugin, RelayedSoundCloudPlugin, RelayedDirectLinkPlugin } = require('./plugins');
const { getRelay } = require('./relay');
const { SessionStore } = require('./session');
const { describeError, hostHint } = require('./errors');
const views = require('../ui/views');
const log = require('../core/logger').createLogger('music');

const SESSION_SAVE_INTERVAL_MS = 15_000;
const PANEL_DEBOUNCE_MS = 750;

/**
 * ffmpeg: FFMPEG_PATH > ffmpeg-static (if installed) > ffmpeg on PATH.
 */
function resolveFfmpeg() {
    if (config.ffmpegPath) return config.ffmpegPath;
    try {
        const bundled = require('ffmpeg-static');
        if (bundled && fs.existsSync(bundled)) return bundled;
    } catch {
        // optional dependency not installed
    }
    return 'ffmpeg';
}


const DISCORD_GONE = new Set([
    RESTJSONErrorCodes.UnknownMessage,
    RESTJSONErrorCodes.UnknownChannel,
    RESTJSONErrorCodes.MissingAccess,
    RESTJSONErrorCodes.MissingPermissions,
]);

class MusicManager {
    constructor(client) {
        this.client = client;
        this.shuttingDown = false;
        this.guilds = new Map();

        this.relay = getRelay();
        this.soundcloud = new RelayedSoundCloudPlugin({ relay: this.relay });
        this.youtube = new YouTubePlugin({ relay: this.relay, fallback: config.youtubeFallback ? this.soundcloud : null });
        this.soundcloud.relatedFallback = this.youtube;
        this.spotify = new SpotifyPlugin(config.spotify.clientId && config.spotify.clientSecret
            ? { api: { clientId: config.spotify.clientId, clientSecret: config.spotify.clientSecret } }
            : {});
        const origSpotifyGetData = this.spotify.api.getData.bind(this.spotify.api);
        this.spotify.api.getData = async (url) => {
            const scrapeFallback = async () => {
                const prevToken = this.spotify.api._tokenAvailable;
                const prevExp = this.spotify.api._expirationTime;
                try {
                    this.spotify.api._tokenAvailable = false;
                    this.spotify.api._expirationTime = Date.now() + 60_000;
                    return await origSpotifyGetData(url);
                } finally {
                    this.spotify.api._tokenAvailable = prevToken;
                    this.spotify.api._expirationTime = prevExp;
                }
            };
            try {
                const data = await origSpotifyGetData(url);
                if (data && data.type !== 'track' && (!Array.isArray(data.tracks) || data.tracks.length === 0)) {
                    const scraped = await scrapeFallback().catch(() => null);
                    if (scraped?.tracks?.length) return scraped;
                }
                return data;
            } catch (error) {
                // Spotify Web API returns 403 for Development Mode apps on playlists; fall back to public embed scraping.
                try {
                    return await scrapeFallback();
                } catch {
                    throw error;
                }
            }
        };
        this.direct = new RelayedDirectLinkPlugin({ relay: this.relay });
        this.generic = new GenericPlugin({ relay: this.relay, relatedFallback: this.youtube });

        this.distube = new DisTube(client, {
            // Order matters: the first extractor handles text searches (YouTube); the generic yt-dlp plugin must be last.
            plugins: [this.youtube, this.spotify, this.soundcloud, this.direct, this.generic],
            customFilters: {
                slowed: 'asetrate=44100*0.85,aresample=44100,aecho=0.8:0.88:60:0.4',
                lofi: 'lowpass=f=3200,highpass=f=120,asetrate=44100*0.95,aresample=44100',
                treble: 'treble=g=5',
            },
            savePreviousSongs: true,
            emitAddSongWhenCreatingQueue: false,
            emitAddListWhenCreatingQueue: false,
            joinNewVoiceChannel: false,
            ffmpeg: {
                path: resolveFfmpeg(),
                // ffmpeg only reads from the local relay; reconnecting would restart the song.
                args: { input: { reconnect: 0, reconnect_streamed: 0, reconnect_delay_max: null } },
            },
        });

        this.sessions = new SessionStore({
            youtube: this.youtube,
            spotify: this.spotify,
            soundcloud: this.soundcloud,
            direct: this.direct,
            generic: this.generic,
        });

        this.#bindEvents();
        this.saveTimer = setInterval(() => {
            this.saveAllSessions();
            this.ensureAfkConnections().catch(() => undefined);
            murphy.syncClusterState(this.client);
        }, SESSION_SAVE_INTERVAL_MS);
        this.saveTimer.unref();

        this.statsTimer = setInterval(() => {
            for (const queue of this.distube.queues.collection.values()) {
                if (!queue || queue.stopped || queue.paused || !queue.songs[0]) continue;
                const guild = this.client.guilds.cache.get(queue.id);
                if (guild) vip.recordListeningTick(guild, queue.songs[0], 30).catch(() => undefined);
            }
        }, 30_000);
        this.statsTimer.unref();
    }

    // ─── Per guild runtime state ───────────────────────────────────────

    state(guildId) {
        let state = this.guilds.get(guildId);
        if (!state) {
            state = { panel: null, chain: Promise.resolve(), playLock: Promise.resolve(), debounce: null, refresh: null, leave: null, empty: null, sleep: null, sleepEndsAt: null, pausedForEmpty: false, autoplayNext: null };
            this.guilds.set(guildId, state);
        }
        return state;
    }

    translator(guildId) {
        return i18n.forGuild(this.client.guilds.cache.get(guildId));
    }

    getQueue(guildId) {
        return this.distube.getQueue(guildId);
    }

    /**
     * Plain snapshot of a queue for the panel view.
     */
    snapshot(queue) {
        const upcoming = queue.songs.slice(1);
        const state = this.state(queue.id);
        const session = murphy.getSession(queue.id);
        const sessionIsPremium = Boolean(session?.ownerId && murphy.isPremiumUser(session.ownerId));
        const vipPrefs = sessionIsPremium ? vip.getVipPrefs(session.ownerId) : null;
        return {
            song: queue.songs[0],
            paused: queue.paused,
            currentTime: queue.currentTime,
            volume: queue.volume,
            repeatMode: queue.repeatMode,
            autoplay: queue.autoplay,
            autoplayNext: !upcoming.length && queue.autoplay ? (state.autoplayNext?.song || null) : null,
            filter: queue.filters.names[0] || null,
            afk: murphy.isAfk(queue.id),
            sessionOwnerId: session?.ownerId || null,
            sessionAllowedCount: Array.isArray(session?.allowedIds) ? session.allowedIds.length : 0,
            sessionIsPremium,
            sessionColor: vipPrefs?.color || null,
            sessionRadioName: vipPrefs?.radioName || null,
            upcoming,
            upcomingDuration: upcoming.reduce((sum, song) => sum + (song.duration || 0), 0),
        };
    }

    panelPayload(queue) {
        return views.playerPanel(this.translator(queue.id), this.snapshot(queue));
    }

    // ─── Errors ────────────────────────────────────────────────────────

    /**
     * Translation key for an error shown to users; logs setup instructions for the bot owner when needed.
     */
    explainError(error, since = 0) {
        const key = describeError(error, { youtube: this.youtube, since });
        const hint = hostHint(key);
        if (hint) log.warn(hint);
        return key;
    }

    // ─── Playing ───────────────────────────────────────────────────────

    /**
     * Resolve a query/URL and add it to the queue. Joining the voice channel and resolving the
     * song run in parallel, so the first song starts as early as possible.
     */
    async play({ voiceChannel, textChannel, member, query, position = 0, onQueued = null }) {
        const guildId = voiceChannel.guild.id;
        const sessionOwnerId = murphy.getSession(guildId)?.ownerId || member?.id;
        const limits = murphy.getUserLimits(sessionOwnerId);
        const maxQueue = Math.min(config.bot.maxQueueSize, limits.maxQueueSize);
        if (this.#remaining(guildId, maxQueue) <= 0) throw this.#queueFull(maxQueue);

        const requestedAt = Date.now();
        const metadata = { requesterId: member.id, guildId };
        const existing = this.getQueue(guildId);
        const joining = existing ? null : this.distube.voices.join(voiceChannel).then(() => null, (error) => error);

        let resolvedQuery = query;
        if (typeof query === 'string' && /^https?:\/\/spotify\.(?:app\.)?link\//i.test(query.trim())) {
            try {
                const res = await fetch(query.trim(), { redirect: 'follow', signal: AbortSignal.timeout(5000) });
                if (res?.url && res.url.includes('open.spotify.com')) resolvedQuery = res.url;
            } catch {
                // fall back to original URL
            }
        }

        let resolved;
        try {
            resolved = typeof resolvedQuery === 'object' && resolvedQuery !== null
                ? resolvedQuery
                : await this.distube.handler.resolve(resolvedQuery, { member, metadata });
        } catch (error) {
            if (joining && !(await joining) && !this.getQueue(guildId)) {
                if (murphy.isAfk(guildId)) this.#scheduleLeave(guildId);
                else this.distube.voices.leave(guildId);
            }
            throw error;
        }
        const resolvedAt = Date.now();
        if (joining) {
            const joinError = await joining;
            if (joinError) throw joinError;
        }

        // Adding to the queue is serialized per guild: two /play commands at the same moment
        // must not both create a queue (DisTube registers a new queue only after joining).
        return this.#withPlayLock(guildId, async () => {
            const capacity = this.#remaining(guildId, maxQueue);
            if (capacity <= 0) throw this.#queueFull(maxQueue);
            let truncated = false;
            const maxAllowed = Math.min(capacity, limits.maxPlaylistSize);
            if (resolved instanceof Playlist && resolved.songs.length > maxAllowed) {
                resolved.songs = resolved.songs.slice(0, maxAllowed);
                truncated = true;
            }
            const queue = this.getQueue(guildId);
            const started = !queue;
            const nsfwAllowed = isNsfwChannel(queue?.textChannel || textChannel);
            // Same rules DisTube applies, checked here so the user is answered before the stream starts.
            if (resolved instanceof Playlist) {
                if (!nsfwAllowed && resolved.songs.every((song) => song.ageRestricted)) throw new DisTubeError('EMPTY_FILTERED_PLAYLIST');
            } else if (!nsfwAllowed && resolved.ageRestricted) {
                throw new DisTubeError('NON_NSFW');
            }

            const first = resolved instanceof Playlist ? resolved.songs[0] : resolved;
            first.timing = { requestedAt, resolvedAt };
            const outcome = {
                resolved,
                truncated,
                started,
                position: started ? 0 : position > 0 ? position : queue.songs.length,
            };
            // Answer the user now: starting the audio stream can take a moment more.
            if (onQueued) await Promise.resolve(onQueued(outcome)).catch((error) => log.debug(`Reply failed: ${error.message}`));

            // Auto-save Spotify/YouTube link playlists for Murphy Premium users
            if (resolved instanceof Playlist && resolved.url && member?.id && murphy.isPremiumUser(member.id)) {
                vip.savePlaylistEntry(member.id, {
                    type: 'link',
                    name: resolved.name || 'Saved Playlist',
                    url: resolved.url,
                    source: resolved.source || 'spotify',
                    count: resolved.songs.length,
                    thumbnail: resolved.thumbnail || resolved.songs[0]?.thumbnail || null,
                }).catch(() => undefined);
            }

            await this.distube.play(voiceChannel, resolved, { member, textChannel, metadata, position });
            const current = this.getQueue(guildId);
            if (current && !current.textChannel && textChannel) current.textChannel = textChannel;
            if (current) outcome.position = current.songs.indexOf(first);
            return outcome;
        });
    }

    #remaining(guildId, maxQueue = config.bot.maxQueueSize) {
        return maxQueue - (this.getQueue(guildId)?.songs.length || 0);
    }

    #queueFull(maxQueue = config.bot.maxQueueSize) {
        return new DisTubeError('QUEUE_FULL', `Queue is full (${maxQueue})`);
    }

    #withPlayLock(guildId, task) {
        const state = this.state(guildId);
        const run = state.playLock.then(task);
        state.playLock = run.catch(() => undefined);
        return run;
    }

    /**
     * After the queue was edited outside of DisTube events (remove, move, clear, shuffle...).
     */
    changed(queue, { refresh = true } = {}) {
        if (refresh) this.refreshPanel(queue.id);
        this.prefetchNext(queue);
        if (!this.shuttingDown) this.sessions.save(queue);
    }

    // ─── Panel lifecycle ───────────────────────────────────────────────

    /**
     * Run panel operations for a guild one after another so sends/edits never race.
     */
    #enqueue(guildId, task) {
        const state = this.state(guildId);
        state.chain = state.chain.then(task).catch((error) => log.warn(`Panel update failed in ${guildId}: ${error.message}`));
        return state.chain;
    }

    #forgetPanelOnError(state, error) {
        if (DISCORD_GONE.has(error?.code)) {
            state.panel = null;
            return true;
        }
        return false;
    }

    /**
     * Send a fresh panel for a new song. Re-uses the old panel when it is still the latest
     * message in the channel, otherwise deletes it and posts a new one at the bottom.
     */
    sendPanel(queue) {
        return this.#enqueue(queue.id, async () => {
            const state = this.state(queue.id);
            const channel = queue.textChannel;
            if (!channel || queue.stopped || !queue.songs.length) return;
            const payload = this.panelPayload(queue);

            if (state.panel && state.panel.channelId === channel.id && channel.lastMessageId === state.panel.id) {
                try {
                    await state.panel.edit(payload);
                    return;
                } catch (error) {
                    if (!this.#forgetPanelOnError(state, error)) throw error;
                }
            }
            if (state.panel) {
                const old = state.panel;
                state.panel = null;
                old.delete().catch(() => undefined);
            }
            state.panel = await channel.send(payload);
        });
    }

    /**
     * Edit the current panel (debounced) after a state change.
     */
    refreshPanel(guildId, { immediate = false } = {}) {
        const state = this.state(guildId);
        clearTimeout(state.debounce);
        const run = () => this.#enqueue(guildId, async () => {
            const queue = this.getQueue(guildId);
            if (!state.panel || !queue || queue.stopped || !queue.songs.length) return;
            try {
                await state.panel.edit(this.panelPayload(queue));
            } catch (error) {
                if (!this.#forgetPanelOnError(state, error)) throw error;
            }
        });
        if (immediate) return run();
        state.debounce = setTimeout(run, PANEL_DEBOUNCE_MS);
        state.debounce.unref?.();
        return undefined;
    }

    /**
     * Replace the panel with a final, control-less message.
     */
    endPanel(guildId, { titleKey, descriptionKey, song } = {}) {
        const state = this.state(guildId);
        clearTimeout(state.debounce);
        this.#stopRefresh(state);
        return this.#enqueue(guildId, async () => {
            if (!state.panel) return;
            const t = this.translator(guildId);
            const panel = state.panel;
            state.panel = null;
            await panel.edit(views.endedPanel(t, {
                title: t(titleKey),
                description: descriptionKey ? t(descriptionKey) : null,
                song,
            })).catch(() => undefined);
        });
    }

    /**
     * Make `message` the panel (e.g. /nowplaying reply) and delete the previous one.
     */
    replacePanel(guildId, message) {
        return this.#enqueue(guildId, async () => {
            const state = this.state(guildId);
            clearTimeout(state.debounce);
            const old = state.panel;
            state.panel = message;
            if (old && old.id !== message.id) await old.delete().catch(() => undefined);
        });
    }

    isCurrentPanel(guildId, messageId) {
        return this.state(guildId).panel?.id === messageId;
    }

    /**
     * Called after a button already updated the panel through the interaction.
     */
    adoptPanel(guildId, message) {
        const state = this.state(guildId);
        clearTimeout(state.debounce);
        if (message) state.panel = message;
    }

    #startRefresh(queue) {
        const state = this.state(queue.id);
        this.#stopRefresh(state);
        if (!config.bot.panelRefreshMs) return;
        state.refresh = setInterval(() => {
            const current = this.getQueue(queue.id);
            if (!current || current.stopped) return this.#stopRefresh(state);
            if (!current.paused) this.refreshPanel(queue.id, { immediate: true });
        }, config.bot.panelRefreshMs);
        state.refresh.unref?.();
    }

    #stopRefresh(state) {
        clearInterval(state.refresh);
        state.refresh = null;
    }

    // ─── Timers: leave when idle / alone ───────────────────────────────

    #clearLeave(state) {
        clearTimeout(state.leave);
        state.leave = null;
    }

    cancelLeaveTimers(guildId) {
        const state = this.state(guildId);
        this.#clearLeave(state);
        clearTimeout(state.empty);
        state.empty = null;
    }

    #scheduleLeave(guildId) {
        const state = this.state(guildId);
        this.#clearLeave(state);
        if (murphy.isAfk(guildId)) return;
        const guild = this.client.guilds?.cache?.get(guildId);
        if (murphy.getSession(guildId) && guild && this.listenerCount(guild) === 0) {
            murphy.clearSession(guildId, this.client).catch(() => undefined);
            this.distube.voices.leave(guildId);
            return;
        }
        if (!config.bot.leaveOnFinishMs) {
            murphy.clearSession(guildId, this.client).catch(() => undefined);
            return;
        }
        state.leave = setTimeout(() => {
            state.leave = null;
            if (!this.getQueue(guildId) && !murphy.isAfk(guildId)) {
                murphy.clearSession(guildId, this.client).catch(() => undefined);
                this.distube.voices.leave(guildId);
            }
        }, config.bot.leaveOnFinishMs);
        state.leave.unref?.();
    }

    /**
     * Humans (non-bot users) in the bot's voice channel. Uses voice states so it works
     * without the privileged GuildMembers intent.
     */
    listenerCount(guild, channelId = guild.members.me?.voice?.channelId) {
        if (!channelId) return 0;
        return guild.voiceStates.cache.filter((voiceState) =>
            voiceState.channelId === channelId && voiceState.id !== this.client.user.id && !voiceState.member?.user?.bot).size;
    }

    async #wasAdminDisconnected(guild, targetUserId) {
        if (!guild?.fetchAuditLogs) return false;
        try {
            const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberDisconnect, limit: 3 });
            const now = Date.now();
            return logs.entries.some((entry) =>
                now - entry.createdTimestamp < 6000
                && entry.executorId
                && entry.executorId !== targetUserId
                && (!entry.target?.id || entry.target.id === targetUserId));
        } catch {
            return false;
        }
    }

    /**
     * Pause when everyone leaves, resume when someone returns, leave after LEAVE_ON_EMPTY.
     * When a Session Owner is active, the bot stays in the channel and keeps playing even if
     * the owner leaves, unless an Admin forcibly disconnects the bot or the Session Owner.
     */
    async handleVoiceStateUpdate(oldState, newState) {
        const guild = newState.guild || oldState.guild;
        if (!guild) return;

        // If the bot itself was disconnected from the voice channel:
        // - If AFK 24/7 is active and the channel still exists, keep AFK enabled and auto-rejoin.
        // - Otherwise reset the session immediately.
        if (oldState.id === this.client.user?.id && oldState.channelId && !newState.channelId) {
            if (murphy.isAfk(guild.id)) {
                const afkData = murphy.getAfk(guild.id);
                const targetId = afkData?.voiceChannelId || oldState.channelId;
                const channelStillExists = await guild.channels.fetch(targetId).catch(() => null);
                if (channelStillExists?.isVoiceBased?.()) {
                    setTimeout(async () => {
                        if (this.shuttingDown || !murphy.isAfk(guild.id)) return;
                        const ch = await guild.channels.fetch(targetId).catch(() => null);
                        if (ch?.isVoiceBased?.() && ch.joinable) {
                            const existingVoice = this.distube.voices.get(guild.id);
                            if (existingVoice && ['destroyed', 'disconnected'].includes(existingVoice.connection?.state?.status)) {
                                try { this.distube.voices.leave(guild.id); } catch {}
                            }
                            if (guild.members?.me?.voice?.channelId !== ch.id || !this.distube.voices.get(guild.id)) {
                                await this.distube.voices.join(ch).catch((err) => log.warn(`AFK rejoin failed in ${guild.id}: ${err.message}`));
                            }
                            const song = this.getQueue(guild.id)?.songs?.[0] || null;
                            await murphy.syncVoiceStatus(this.client, guild.id, ch.id, song);
                        }
                    }, 1500).unref?.();
                    return;
                }
            }
            this.cancelLeaveTimers(guild.id);
            await murphy.setAfk(guild.id, { enabled: false }, this.client);
            await murphy.clearSession(guild.id, this.client);
            const activeQueue = this.getQueue(guild.id);
            if (activeQueue) {
                await this.endPanel(guild.id, { titleKey: 'musicmanager.playback_ended' });
                await activeQueue.stop().catch(() => undefined);
            }
            return;
        }

        const session = murphy.getSession(guild.id);

        // If the Session Owner was disconnected from the voice channel by an Admin (and AFK is not active), release the session and leave.
        if (!murphy.isAfk(guild.id) && session?.ownerId && oldState.id === session.ownerId && oldState.channelId && !newState.channelId) {
            if (await this.#wasAdminDisconnected(guild, session.ownerId)) {
                this.cancelLeaveTimers(guild.id);
                await murphy.setAfk(guild.id, { enabled: false }, this.client);
                await murphy.clearSession(guild.id, this.client);
                const activeQueue = this.getQueue(guild.id);
                if (activeQueue) {
                    await this.endPanel(guild.id, { titleKey: 'musicmanager.playback_ended' });
                    await activeQueue.stop().catch(() => undefined);
                }
                this.distube.voices.leave(guild.id);
                return;
            }
        }

        // Follow-Me Mode (Premium): if the Session Owner moves to another voice channel, follow them there.
        if (session?.ownerId && oldState.id === session.ownerId && oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
            const botChannelId = guild.members?.me?.voice?.channelId;
            if (botChannelId !== newState.channelId && murphy.isPremiumUser(session.ownerId) && vip.getVipPrefs(session.ownerId).followMe) {
                const targetChannel = newState.channel || guild.channels?.cache?.get(newState.channelId);
                if (targetChannel?.joinable) {
                    await this.distube.voices.join(targetChannel).catch(() => undefined);
                    await murphy.claimSession(guild.id, session.ownerId, targetChannel.id, this.client);
                    const currentSong = this.getQueue(guild.id)?.songs?.[0] || null;
                    await murphy.clearVoiceStatus(this.client, oldState.channelId);
                    await murphy.syncVoiceStatus(this.client, guild.id, targetChannel.id, currentSong);
                }
            }
            return;
        }

        // While a Session Owner holds the bot, never pause or leave on empty when the owner steps out.
        if (session?.ownerId) return;

        const queue = this.getQueue(guild.id);
        if (!queue) return;
        const state = this.state(guild.id);
        const listeners = this.listenerCount(guild);
        const afk = murphy.isAfk(guild.id);

        if (listeners === 0 && !state.empty && (config.bot.leaveOnEmptyMs || afk)) {
            if (!afk && config.bot.leaveOnEmptyMs) {
                // Arm the timer before any await so concurrent voice updates can't start a second one.
                state.empty = setTimeout(async () => {
                    state.empty = null;
                    const current = this.getQueue(guild.id);
                    if (!current || this.listenerCount(guild) > 0 || murphy.isAfk(guild.id)) return;
                    state.pausedForEmpty = false;
                    await this.endPanel(guild.id, { titleKey: 'musicmanager.playback_ended', descriptionKey: 'ui.left_empty' });
                    await current.stop().catch(() => undefined);
                    this.distube.voices.leave(guild.id);
                }, config.bot.leaveOnEmptyMs);
                state.empty.unref?.();
            }
            if (!queue.paused) {
                state.pausedForEmpty = true;
                await queue.pause().catch(() => undefined);
                this.refreshPanel(guild.id);
            }
        } else if (listeners > 0 && (state.empty || state.pausedForEmpty)) {
            clearTimeout(state.empty);
            state.empty = null;
            if (state.pausedForEmpty && queue.paused) {
                await queue.resume().catch(() => undefined);
                this.refreshPanel(guild.id);
            }
            state.pausedForEmpty = false;
        }
    }

    // ─── Prefetch ──────────────────────────────────────────────────────

    /**
     * Resolve and pre-cache the next song's audio stream in the background so transitions are instant,
     * and prefetch metadata for the following 2 songs in the queue.
     */
    prefetchNext(queue) {
        if (queue.repeatMode === RepeatMode.SONG) return;
        const next = queue.songs[1];
        if (!next) {
            if (queue.autoplay) this.prefetchAutoplay(queue);
            return;
        }
        let task = null;
        if (next.stream.playFromSource) {
            if (!next.stream.url && typeof next.plugin?.prefetch === 'function') {
                task = Promise.resolve(next.plugin.prefetch(next)).then(async () => {
                    if (!next.stream.url && typeof next.plugin?.getStreamURL === 'function') {
                        next.stream.url = await next.plugin.getStreamURL(next);
                    }
                });
            }
        } else if (!next.stream.song && typeof next.plugin?.createSearchQuery === 'function') {
            task = Promise.resolve(this.youtube.prefetchQuery(next.plugin.createSearchQuery(next), queue.id)).then(async (info) => {
                if (info?.id && !next.stream.song && typeof this.youtube.precacheResolved === 'function') {
                    next.stream.song = await this.youtube.precacheResolved(info, next);
                }
            });
        }
        task?.then(() => {
            for (const upcoming of queue.songs.slice(2, 4)) {
                if (upcoming.stream.playFromSource) {
                    if (!upcoming.stream.url && typeof upcoming.plugin?.prefetch === 'function') {
                        upcoming.plugin.prefetch(upcoming).catch(() => undefined);
                    }
                } else if (!upcoming.stream.song && typeof upcoming.plugin?.createSearchQuery === 'function') {
                    this.youtube.prefetchQuery(upcoming.plugin.createSearchQuery(upcoming), queue.id).catch(() => undefined);
                }
            }
        }).catch((error) => log.debug(`Prefetch failed for ${next.name}: ${error.message}`));
    }

    clearAutoplayNext(guildId) {
        const state = this.state(guildId);
        state.autoplayNext = null;
        this.youtube.clearRelated(guildId);
    }

    prefetchAutoplay(queue) {
        if (!queue?.autoplay || queue.songs.length !== 1 || queue.repeatMode === RepeatMode.SONG) return;
        const current = queue.songs[0];
        if (!current) return;
        const state = this.state(queue.id);
        if (state.autoplayNext?.forSongId === current.id) return;

        const seed = current.stream?.playFromSource === false && current.stream?.song ? current.stream.song : current;
        const plugin = typeof seed.plugin?.getRelatedSongs === 'function' ? seed.plugin : this.youtube;
        const entry = { forSongId: current.id, song: null };
        state.autoplayNext = entry;

        Promise.resolve(plugin.getRelatedSongs(seed)).then(async (candidates) => {
            if (state.autoplayNext !== entry || this.getQueue(queue.id)?.songs?.[0]?.id !== current.id) return;
            const prevIds = new Set((queue.previousSongs || []).map((p) => p.id).concat(current.id));
            const filtered = (Array.isArray(candidates) ? candidates : []).filter((s) => s?.id && !prevIds.has(s.id));
            const picked = filtered[0];
            if (!picked) {
                if (state.autoplayNext === entry) state.autoplayNext = null;
                return;
            }
            picked.metadata = current.metadata;
            picked.member = current.member;
            entry.song = picked;
            this.youtube.rememberRelated(queue.id, [current.id, seed.id], filtered);
            if (!this.getQueue(queue.id)?.songs?.[1]) this.refreshPanel(queue.id);

            // Pre-warm audio stream in background so transition is instant when current song ends
            if (!picked.stream?.url && typeof picked.plugin?.getStreamURL === 'function') {
                picked.stream.url = await picked.plugin.getStreamURL(picked).catch(() => null);
            }
        }).catch((error) => {
            if (state.autoplayNext === entry) state.autoplayNext = null;
            log.debug(`Autoplay prefetch failed in ${queue.id}: ${error.message}`);
        });
    }

    // ─── Sessions ──────────────────────────────────────────────────────

    saveAllSessions() {
        if (this.shuttingDown) return Promise.resolve();
        return Promise.all([...this.distube.queues.collection.values()]
            .filter((queue) => !queue.stopped && queue.songs.length)
            .map((queue) => this.sessions.save(queue)));
    }

    /**
     * Restore saved queues for guilds on this shard.
     */
    async restoreSessions() {
        let restored = 0;
        for (const guildId of this.sessions.guildIds()) {
            const guild = this.client.guilds.cache.get(guildId);
            if (!guild) continue; // belongs to another shard
            const data = this.sessions.load(guildId);
            try {
                if (!data) continue;
                const voiceChannel = await guild.channels.fetch(data.voiceChannelId).catch(() => null);
                const textChannel = data.textChannelId ? await guild.channels.fetch(data.textChannelId).catch(() => null) : null;
                if (!voiceChannel?.isVoiceBased() || !voiceChannel.joinable) continue;
                if (!this.listenerCount(guild, voiceChannel.id) && !murphy.isAfk(guildId)) continue;

                const songs = this.sessions.buildSongs(data, guild);
                if (!songs.length) continue;

                const ok = await this.#withPlayLock(guildId, async () => {
                    if (this.getQueue(guildId)) return false; // someone started music meanwhile
                    const queue = await this.distube.queues.create(voiceChannel, textChannel?.isTextBased() ? textChannel : undefined);
                    queue.addToQueue(songs);
                    queue.volume = data.volume ?? config.bot.defaultVolume;
                    queue.repeatMode = [0, 1, 2].includes(data.repeatMode) ? data.repeatMode : 0;
                    queue.autoplay = Boolean(data.autoplay);
                    for (const name of data.filters || []) {
                        if (this.distube.filters[name]) queue.filters.collection.set(name, { name, value: this.distube.filters[name] });
                    }
                    // Same mechanism Queue#seek uses: the first stream starts at this offset.
                    if (songs[0].duration && data.position > 0 && data.position < songs[0].duration - 2) queue._beginTime = data.position;
                    await queue.play();
                    return true;
                });
                if (ok) restored++;
            } catch (error) {
                log.warn(`Could not restore session for ${guild.name} (${guildId}): ${error.message}`);
            } finally {
                if (!this.getQueue(guildId)) await this.sessions.remove(guildId);
            }
        }
        if (restored) log.ok(`Restored ${restored} music session(s)`);
        await this.ensureAfkConnections();
        await murphy.syncClusterState(this.client);
        return restored;
    }

    async ensureAfkConnections() {
        if (this.shuttingDown) return;
        for (const guildId of murphy.afkGuildIds()) {
            const guild = this.client.guilds.cache.get(guildId);
            if (!guild) continue;
            const afkData = murphy.getAfk(guildId);
            if (!afkData?.voiceChannelId) continue;

            const currentChannelId = guild.members?.me?.voice?.channelId;
            const voice = this.distube.voices.get(guildId);
            const connStatus = voice?.connection?.state?.status;
            const healthy = currentChannelId === afkData.voiceChannelId
                && voice
                && connStatus !== 'destroyed'
                && connStatus !== 'disconnected';
            if (healthy) continue;

            try {
                const voiceChannel = await guild.channels.fetch(afkData.voiceChannelId).catch(() => null);
                if (voiceChannel?.isVoiceBased() && voiceChannel.joinable) {
                    if (voice) {
                        try { this.distube.voices.leave(guildId); } catch {}
                    }
                    await this.distube.voices.join(voiceChannel).catch((err) => log.warn(`AFK watchdog join failed in ${guildId}: ${err.message}`));
                    const song = this.getQueue(guildId)?.songs?.[0] || null;
                    await murphy.syncVoiceStatus(this.client, guildId, voiceChannel.id, song);
                }
            } catch {
                // ignore transient fetch/join error; next tick will retry
            }
        }
    }

    /**
     * Save every queue and disconnect cleanly (SIGINT/SIGTERM).
     */
    clearSleepTimer(guildId) {
        const state = this.state(guildId);
        clearTimeout(state.sleep);
        state.sleep = null;
        state.sleepEndsAt = null;
    }

    setSleepTimer(guildId, ms) {
        const state = this.state(guildId);
        this.clearSleepTimer(guildId);
        state.sleepEndsAt = Date.now() + ms;
        state.sleep = setTimeout(async () => {
            state.sleep = null;
            state.sleepEndsAt = null;
            const queue = this.getQueue(guildId);
            await murphy.setAfk(guildId, { enabled: false }, this.client);
            if (queue) {
                await this.endPanel(guildId, { titleKey: 'musicmanager.playback_ended' });
                await queue.stop().catch(() => undefined);
            }
            await murphy.clearSession(guildId, this.client);
            this.distube.voices.leave(guildId);
        }, ms);
        state.sleep.unref?.();
        return state.sleepEndsAt;
    }

    async shutdown() {
        await this.saveAllSessions();
        await murphy.removeClusterState(this.client);
        this.shuttingDown = true;
        clearInterval(this.saveTimer);
        clearInterval(this.statsTimer);
        await this.sessions.drain();
        for (const state of this.guilds.values()) {
            clearTimeout(state.debounce);
            clearTimeout(state.leave);
            clearTimeout(state.empty);
            clearTimeout(state.sleep);
            clearInterval(state.refresh);
        }
        for (const voice of [...this.distube.voices.collection.values()]) {
            try {
                voice.leave();
            } catch {
                // already gone
            }
        }
    }

    // ─── DisTube events ────────────────────────────────────────────────

    #bindEvents() {
        const d = this.distube;

        d.on(DisTubeEvents.INIT_QUEUE, (queue) => {
            const session = murphy.getSession(queue.id);
            const isVip = session?.ownerId && murphy.isPremiumUser(session.ownerId);
            const prefs = isVip ? vip.getVipPrefs(session.ownerId) : null;
            queue.volume = Number.isInteger(prefs?.defaultVolume) ? prefs.defaultVolume : config.bot.defaultVolume;
            this.#clearLeave(this.state(queue.id));
        });

        d.on(DisTubeEvents.PLAY_SONG, (queue, song) => {
            if (song?.timing) {
                const { requestedAt, resolvedAt } = song.timing;
                delete song.timing;
                const source = song.fallbackFrom ? 'soundcloud (youtube failed)' : song.source;
                log.info(`Playing "${song.name}" from ${source}: found in ${((resolvedAt - requestedAt) / 1000).toFixed(1)}s, audio after ${((Date.now() - requestedAt) / 1000).toFixed(1)}s`);
            }
            const state = this.state(queue.id);
            state.autoplayNext = null;
            this.#clearLeave(state);
            if (Array.isArray(queue.previousSongs) && queue.previousSongs.length > 30) {
                queue.previousSongs.splice(0, queue.previousSongs.length - 30);
            }
            if (!murphy.getSession(queue.id) && song?.user?.id && !song.user.bot) {
                const vcId = queue.voiceChannel?.id || this.client.guilds.cache.get(queue.id)?.members?.me?.voice?.channelId || null;
                murphy.claimSession(queue.id, song.user.id, vcId, this.client).catch(() => undefined);
            }
            this.sendPanel(queue);
            this.#startRefresh(queue);
            this.prefetchNext(queue);
            murphy.syncVoiceStatus(this.client, queue.id, queue.voiceChannel?.id, song);
            const requesterId = (song?.user && !song.user.bot ? song.user.id : null) || murphy.getSession(queue.id)?.ownerId;
            if (requesterId) {
                vip.addHistory(requesterId, song).catch(() => undefined);
                vip.incrementPlayCount(requesterId).catch(() => undefined);
            }
            if (!this.shuttingDown) this.sessions.save(queue);
        });

        const onQueueChange = (queue) => this.changed(queue);
        d.on(DisTubeEvents.ADD_SONG, onQueueChange);
        d.on(DisTubeEvents.ADD_LIST, onQueueChange);

        d.on(DisTubeEvents.FINISH, (queue) => {
            this.endPanel(queue.id, { titleKey: 'musicplayer.queue_completed', descriptionKey: 'musicplayer.queue_completed_desc' });
            murphy.syncVoiceStatus(this.client, queue.id, queue.voiceChannel?.id, null);
            this.#scheduleLeave(queue.id);
        });

        d.on(DisTubeEvents.DISCONNECT, (queue) => {
            this.endPanel(queue.id, { titleKey: 'musicmanager.playback_ended' });
            murphy.clearVoiceStatus(this.client, queue.voiceChannel?.id);
            if (!murphy.isAfk(queue.id)) {
                murphy.clearSession(queue.id, this.client).catch(() => undefined);
            }
        });

        d.on(DisTubeEvents.DELETE_QUEUE, (queue) => {
            const state = this.state(queue.id);
            state.autoplayNext = null;
            this.youtube.clearRelated(queue.id);
            clearTimeout(state.empty);
            state.empty = null;
            state.pausedForEmpty = false;
            this.#stopRefresh(state);
            if (!this.shuttingDown) this.sessions.remove(queue.id);
        });

        d.on(DisTubeEvents.NO_RELATED, (queue) => {
            const t = this.translator(queue.id);
            queue.textChannel?.send(views.notice(t('ui.no_related'), { ephemeral: false })).catch(() => undefined);
        });

        d.on(DisTubeEvents.ERROR, (error, queue, song) => {
            // ffmpeg only reports "exited with code 1"; the relay knows what yt-dlp said.
            const played = song?.stream?.playFromSource ? song : song?.stream?.song;
            const cause = this.relay.errorFor(played?.stream?.url);
            log.warn(`[${queue?.id ?? '?'}] ${song ? `${song.name}: ` : ''}${error.message}${cause ? ` (cause: ${cause.message})` : ''}`);
            if (!queue?.textChannel || this.shuttingDown) return;
            const t = this.translator(queue.id);
            const header = song ? `${t('musicplayer.track_could_not_play')} **${song.name}**\n` : '';
            const key = this.explainError(cause || error, Date.now() - 60_000);
            queue.textChannel.send(views.notice(`${header}${t(key)}`, { ephemeral: false })).catch(() => undefined);
        });

        if (config.debug) {
            d.on(DisTubeEvents.DEBUG, (message) => log.debug(message));
            d.on(DisTubeEvents.FFMPEG_DEBUG, (message) => log.debug(message));
        }
    }
}

module.exports = { MusicManager, resolveFfmpeg };
