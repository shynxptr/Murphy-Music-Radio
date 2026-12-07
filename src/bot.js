'use strict';

const { ActivityType, Client, Events, GatewayIntentBits, Options } = require('discord.js');
const config = require('./config');
const logger = require('./core/logger');
const { loadCommands } = require('./commands');
const { MusicManager } = require('./music/manager');
const { onInteraction } = require('./handlers/interactions');
const { onMessage } = require('./handlers/prefix');
const ytdlp = require('./music/ytdlp');

const log = logger.createLogger('bot');
logger.setDebug(config.debug);

/**
 * Create the Discord client with the music system attached. Exported for tests.
 */
function createClient() {
    const intents = [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
    ];
    if (config.bot.messageContentIntent) intents.push(GatewayIntentBits.MessageContent);

    const client = new Client({
        intents,
        presence: { activities: [{ name: config.bot.status, type: ActivityType.Listening }] },
        makeCache: Options.cacheWithLimits({
            ...Options.DefaultMakeCacheSettings,
            MessageManager: 10,
            GuildBanManager: 0,
            GuildInviteManager: 0,
            GuildScheduledEventManager: 0,
            PresenceManager: 0,
            ReactionManager: 0,
            ReactionUserManager: 0,
            StageInstanceManager: 0,
            GuildStickerManager: 0,
            AutoModerationRuleManager: 0,
            ThreadManager: 20,
        }),
        sweepers: {
            ...Options.DefaultSweeperSettings,
            messages: { interval: 300, lifetime: 600 },
            threads: { interval: 600, lifetime: 1800 },
        },
    });

    client.commands = loadCommands();
    client.commandIds = new Map();
    client.music = new MusicManager(client);

    client.on(Events.InteractionCreate, onInteraction);
    client.on(Events.MessageCreate, onMessage);
    client.on(Events.VoiceStateUpdate, (oldState, newState) => {
        client.music.handleVoiceStateUpdate(oldState, newState).catch((error) => log.warn('Voice state handling failed:', error.message));
    });
    client.on(Events.Error, (error) => log.error('Client error:', error));
    client.on(Events.Warn, (message) => log.warn(message));

    client.once(Events.ClientReady, async (ready) => {
        log.ok(`Logged in as ${ready.user.tag} · ${ready.guilds.cache.size} servers on this shard`);
        try {
            const commands = await ready.application.commands.fetch(config.discord.guildId ? { guildId: config.discord.guildId } : {});
            for (const command of commands.values()) client.commandIds.set(command.name, command.id);
        } catch (error) {
            log.warn('Could not fetch command ids:', error.message);
        }
        await client.music.restoreSessions().catch((error) => log.error('Session restore failed:', error));
    });

    let stopping = null;
    client.shutdown = () => {
        stopping ??= (async () => {
            log.info('Shutting down...');
            await client.music.shutdown().catch((error) => log.error('Music shutdown failed:', error));
            await client.destroy();
            return true;
        })();
        return stopping;
    };

    return client;
}

async function start() {
    if (!config.discord.token) {
        log.error('DISCORD_TOKEN is missing. Copy .env.example to .env and fill it in.');
        process.exit(1);
    }

    const ytdlpStatus = await ytdlp.version();
    if (ytdlpStatus.version) log.info(`yt-dlp ${ytdlpStatus.version} (${ytdlp.binary})`);
    else log.error(`yt-dlp at "${ytdlp.binary}" does not work: ${ytdlpStatus.error}. YouTube will not play until this is fixed.`);

    const client = createClient();
    const managed = Boolean(process.env.SHARDING_MANAGER || process.env.MURPHY_EXTRA_BOT);

    const exit = async (code) => {
        await client.shutdown();
        process.exit(code);
    };

    if (managed) {
        // The sharding manager coordinates shutdown; ignore terminal signals here so a
        // shard is never respawned halfway through stopping. Exit if the manager dies.
        process.on('SIGINT', () => undefined);
        process.on('SIGTERM', () => undefined);
        if (process.send) process.on('disconnect', () => exit(0));
    } else {
        process.once('SIGINT', () => exit(0));
        process.once('SIGTERM', () => exit(0));
    }

    process.on('unhandledRejection', (reason) => log.error('Unhandled rejection:', reason));
    process.on('uncaughtException', (error) => {
        // State is undefined after an uncaught exception: save sessions and restart cleanly.
        log.error('Uncaught exception:', error);
        exit(1);
    });

    await client.login(config.discord.token);
    return client;
}

if (require.main === module) start();

module.exports = { createClient, start };
