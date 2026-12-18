import "dotenv/config";

import { Client, GatewayIntentBits, Partials } from "discord.js";
import {
  handleCrossChannelImageSpam,
  handleStoreImageHashesButton,
} from "./handlers/imageSpam.js";
import { handleCrossChannelSpam } from "./handlers/crossChannelSpam.js";
import {
  configCommand,
  handleConfigCommand,
} from "./handlers/configCommand.js";
import { getGuildConfig } from "./config.js";
import { handleJevModeration } from "./handlers/jevModeration.js";
import { handleSpamBan, handleSpamUnban } from "./handlers/banAlerts.js";
import {
  emojiSubmitCommand,
  handleEmojiReviewButton,
  handleEmojiSubmitCommand,
} from "./handlers/emojiSubmission.js";
import {
  guessCommand,
  handleGuessCommand,
  handleGuessJoinButton,
  handleGuessMessage,
  handleGuessSetupModal,
} from "./handlers/guessGame.js";
import { reminderCommand, cancelReminderCommand, handleReminderCommand, handleCancelReminderCommand, handleChatReminderCommand, handleChatCancelReminderCommand, deliverDueReminders } from "./handlers/reminderCommand.js";

// ── Configuration ─────────────────────────────────────────────────────────────

const TOKEN = process.env.DISCORD_TOKEN;
if (!TOKEN) {
  console.error("[spam-nuker] DISCORD_TOKEN is not set. Please configure .env");
  process.exit(1);
}

// ── Discord client ─────────────────────────────────────────────────────────────

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // privileged intent – must be enabled in the Developer Portal
    GatewayIntentBits.GuildModeration, // ban and unban events
  ],
  partials: [Partials.Message, Partials.Channel],
});

// ── Event handlers ─────────────────────────────────────────────────────────────

client.once("ready", async () => {
  console.log(`[spam-nuker] Logged in as ${client.user?.tag}`);

  try {
    await client.application?.commands.set([configCommand.toJSON(), reminderCommand.toJSON(), cancelReminderCommand.toJSON(), emojiSubmitCommand.toJSON(), guessCommand.toJSON()]);
    console.log("[spam-nuker] Registered slash commands");
  } catch (err: any) {
    console.error(
      "[spam-nuker] Failed to register slash commands:",
      err?.message ?? err,
    );
  }

  setInterval(() => {
    deliverDueReminders(client).catch((err) =>
      console.error("[spam-nuker] Reminder check failed:", err),
    );
  }, 10_000);
  deliverDueReminders(client).catch((err) =>
    console.error("[spam-nuker] Reminder check failed:", err),
  );
});

client.on("messageCreate", async (message) => {
  // Ignore bots, DMs, and system messages
  if (message.author.bot) return;
  if (!message.guild) return;
  if (message.system) return;

  const config = await getGuildConfig(message.guild.id);

  try {
    if (await handleGuessMessage(message, config)) return;
  } catch (err: any) {
    console.error("[spam-nuker] Guess game check failed:", err?.message ?? err);
  }

  if (await handleChatReminderCommand(message)) return;
  if (await handleChatCancelReminderCommand(message)) return;

  const opts = {
    timeoutMs: config.timeoutDuration * 1000,
    logChannelId: config.logChannelId,
  };

  const crossChannelImageFlagged = await handleCrossChannelImageSpam(message, {
    ...opts,
    imageThreshold: config.imageThreshold,
    channelThreshold: config.imageChannelThreshold,
    maxDistance: config.imageMaxDistance,
    window: config.imageWindow,
  });

  if (crossChannelImageFlagged) return;

  const crossChannelSpamFlagged = await handleCrossChannelSpam(message, {
    ...opts,
    threshold: config.messageThreshold,
    window: config.messageWindow,
  });
  if (crossChannelSpamFlagged) return;

  try {
    await handleJevModeration(message, config.logChannelId);
  } catch (err: any) {
    console.error("[spam-nuker] Jev moderation failed:", err?.message ?? err);
  }
});

client.on("guildBanAdd", async (ban) => {
  try {
    await handleSpamBan(ban);
  } catch (err) {
    console.error("[spam-nuker] Failed to update spam alerts after ban:", err);
  }
});

client.on("guildBanRemove", async (ban) => {
  try {
    await handleSpamUnban(ban);
  } catch (err) {
    console.error("[spam-nuker] Failed to clear spam ban marker:", err);
  }
});

client.on("interactionCreate", async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      if (await handleConfigCommand(interaction)) return;
      if (await handleReminderCommand(interaction)) return;
      if (await handleEmojiSubmitCommand(interaction)) return;
      if (await handleGuessCommand(interaction)) return;
      await handleCancelReminderCommand(interaction);
      return;
    }

    if (interaction.isButton()) {
      if (await handleEmojiReviewButton(interaction)) return;
      if (await handleGuessJoinButton(interaction)) return;
      await handleStoreImageHashesButton(interaction);
      return;
    }

    if (interaction.isModalSubmit()) {
      await handleGuessSetupModal(interaction);
    }
  } catch (err: any) {
    console.error(
      "[spam-nuker] Failed to handle interaction:",
      err?.message ?? err,
    );

    if (interaction.isRepliable()) {
      if (interaction.deferred) {
        await interaction.editReply({ content: "Something went wrong." }).catch(() => {});
      } else if (!interaction.replied) {
        await interaction.reply({ content: "Something went wrong.", ephemeral: true }).catch(() => {});
      }
    }
  }
});

// ── Start ──────────────────────────────────────────────────────────────────────

client.login(TOKEN).catch((err) => {
  console.error("[spam-nuker] Failed to log in:", err.message);
  process.exit(1);
});
