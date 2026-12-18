import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  LabelBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  RoleSelectMenuBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Guild,
  GuildMember,
  Message,
  ModalSubmitInteraction,
  PermissionOverwriteOptions,
  Role,
  TextChannel,
} from "discord.js";

import { getGuildConfig, setGuildConfigValue } from "../config.js";
import type { GuildConfig } from "../config.js";
import { BOT_ADMIN_IDS, hasPermission } from "../permissions.js";
import { getRedisClient } from "../redis.js";

export const GUESS_COMMAND_NAME = "guess-game";

const JOIN_BUTTON_ID = "spam-nuker:guess-join";
const SETUP_MODAL_ID = "spam-nuker:guess-setup";
const SETUP_CHANNEL_ID = "channel";
const SETUP_ROLE_ID = "role";
const SETUP_DONE_ROLE_ID = "done-role";
const SETUP_RULES_ID = "rules";
/** Embed descriptions max out at 4096; the modal input caps at 4000. */
const MAX_RULES_LENGTH = 4000;
const DEFAULT_BUTTON_TEXT =
  "Click below to join the guess channel. You get one message, so make it count.";
const NO_MENTIONS = { parse: [] as [] };

export const guessCommand = new SlashCommandBuilder()
  .setName(GUESS_COMMAND_NAME)
  .setDescription("Manage the guess game")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub
      .setName("post-button")
      .setDescription("Post a button here that lets members join the guess channel")
      .addStringOption((opt) =>
        opt
          .setName("message")
          .setDescription("Text shown above the button")
          .setMaxLength(2000),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("setup")
      .setDescription("Pick the channel, roles and rules, and set the channel's permissions"),
  );

/** Members who have used their one message, per server. */
function guessedKey(guildId: string) {
  return `guess_guessed:${guildId}`;
}

function rulesKey(guildId: string) {
  return `guess_rules:${guildId}`;
}

function rulesMessageKey(channelId: string) {
  return `guess_rules_message:${channelId}`;
}

type GuessRoles = Pick<GuildConfig, "guessRoleId" | "guessDoneRoleId">;

async function fetchGuessChannel(guild: Guild, channelId: string | null) {
  if (!channelId) return null;
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  return channel?.isTextBased() && !channel.isThread() && !channel.isDMBased()
    ? (channel as TextChannel)
    : null;
}

/**
 * Swaps the guess role for the done role. The done role goes on first so a
 * member who can still read the channel never briefly loses sight of it.
 */
async function lockOut(member: GuildMember, roles: GuessRoles) {
  const reason = "Guess game: used their one message";
  if (roles.guessDoneRoleId && !member.roles.cache.has(roles.guessDoneRoleId)) {
    await member.roles.add(roles.guessDoneRoleId, reason);
  }
  if (roles.guessRoleId && member.roles.cache.has(roles.guessRoleId)) {
    await member.roles.remove(roles.guessRoleId, reason);
  }
}

// ── Rules ────────────────────────────────────────────────────────────────────

/** Posts the rules as the newest message, then removes the previous copy. */
async function repostRules(channel: TextChannel) {
  const redis = getRedisClient();
  const [rules, oldId] = await Promise.all([
    redis.get(rulesKey(channel.guildId)),
    redis.get(rulesMessageKey(channel.id)),
  ]);

  if (rules) {
    const message = await channel.send({
      embeds: [new EmbedBuilder().setTitle("Rules").setDescription(rules)],
      allowedMentions: NO_MENTIONS,
    });
    await redis.set(rulesMessageKey(channel.id), message.id);
  } else {
    await redis.del(rulesMessageKey(channel.id));
  }

  if (oldId) await channel.messages.delete(oldId).catch(() => {});
}

const rulesTails = new Map<string, Promise<void>>();
const rulesQueued = new Set<string>();

/**
 * Reposts the rules, one refresh at a time per channel. A burst of messages
 * collapses into a single repost, since a refresh that hasn't started yet
 * already covers them.
 */
export function scheduleRulesRefresh(channel: TextChannel) {
  const id = channel.id;
  if (rulesQueued.has(id)) return rulesTails.get(id)!;
  rulesQueued.add(id);

  const tail = (rulesTails.get(id) ?? Promise.resolve())
    .then(() => {
      rulesQueued.delete(id);
      return repostRules(channel);
    })
    .catch((err) =>
      console.error("[spam-nuker] Failed to repost guess rules:", err?.message ?? err),
    );
  rulesTails.set(id, tail);
  void tail.then(() => {
    if (rulesTails.get(id) === tail) rulesTails.delete(id);
  });
  return tail;
}

// ── Messages in the guess channel ────────────────────────────────────────────

/**
 * Enforces one message per member in the guess channel and keeps the rules at
 * the bottom. Returns true when the message was removed, so nothing else
 * should handle it.
 */
export async function handleGuessMessage(
  message: Message,
  config: Pick<GuildConfig, "guessChannelId"> & GuessRoles,
) {
  if (
    !config.guessChannelId ||
    message.channelId !== config.guessChannelId ||
    !message.guild ||
    !message.member
  ) {
    return false;
  }
  const channel = message.channel as TextChannel;

  const exempt =
    BOT_ADMIN_IDS.has(message.author.id) ||
    message.member.permissionsIn(channel).has(PermissionFlagsBits.ManageMessages);
  if (exempt) {
    void scheduleRulesRefresh(channel);
    return false;
  }

  const first =
    (await getRedisClient().sadd(guessedKey(message.guild.id), message.author.id)) === 1;

  // Re-apply on later messages too, in case the first lock failed.
  await lockOut(message.member, config).catch((err) =>
    console.error("[spam-nuker] Failed to swap guess roles:", err?.message ?? err),
  );

  if (!first) {
    await message.delete().catch(() => {});
    return true;
  }

  void scheduleRulesRefresh(channel);
  return false;
}

// ── Join button ──────────────────────────────────────────────────────────────

/**
 * Handles the join button. Returns true when the interaction was for it.
 */
export async function handleGuessJoinButton(interaction: ButtonInteraction) {
  if (interaction.customId !== JOIN_BUTTON_ID) return false;
  if (!interaction.guild) return true;

  const { guessChannelId, guessRoleId } = await getGuildConfig(interaction.guild.id);
  const channel = await fetchGuessChannel(interaction.guild, guessChannelId);
  const role = guessRoleId
    ? await interaction.guild.roles.fetch(guessRoleId).catch(() => null)
    : null;
  if (!channel || !role) {
    await interaction.reply({
      content: "The guess game isn't set up on this server right now.",
      ephemeral: true,
    });
    return true;
  }
  if (!role.editable) {
    await interaction.reply({
      content: "I can't give out the guess role. Ask a moderator to move my role above it.",
      ephemeral: true,
    });
    return true;
  }

  const guessed = await getRedisClient().sismember(
    guessedKey(interaction.guild.id),
    interaction.user.id,
  );
  if (guessed) {
    await interaction.reply({
      content: `You've already made your guess in <#${channel.id}>.`,
      ephemeral: true,
    });
    return true;
  }

  const member = await interaction.guild.members.fetch(interaction.user.id);
  await member.roles.add(role, "Guess game: joined");
  await interaction.reply({
    content: `You're in. Head to <#${channel.id}>. You get one message, so make it count.`,
    ephemeral: true,
  });
  return true;
}

// ── /guess-game ──────────────────────────────────────────────────────────────

/**
 * Handles /guess-game. Returns true when the interaction was for this command.
 */
export async function handleGuessCommand(interaction: ChatInputCommandInteraction) {
  if (interaction.commandName !== GUESS_COMMAND_NAME) return false;

  const guildId = interaction.guildId;
  if (!guildId || !interaction.guild) {
    await interaction.reply({
      content: "This command can only be used in a server.",
      ephemeral: true,
    });
    return true;
  }

  if (!hasPermission(interaction, PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({
      content: "You need the Manage Server permission to run the guess game.",
      ephemeral: true,
    });
    return true;
  }

  const subcommand = interaction.options.getSubcommand();

  if (subcommand === "post-button") {
    const { guessChannelId, guessRoleId } = await getGuildConfig(guildId);
    if (!(await fetchGuessChannel(interaction.guild, guessChannelId)) || !guessRoleId) {
      await interaction.reply({
        content: "Set up the game first with `/guess-game setup`.",
        ephemeral: true,
      });
      return true;
    }
    if (!interaction.channel?.isSendable()) {
      await interaction.reply({ content: "I can't post in this channel.", ephemeral: true });
      return true;
    }

    await interaction.channel.send({
      embeds: [
        new EmbedBuilder().setDescription(
          interaction.options.getString("message") ?? DEFAULT_BUTTON_TEXT,
        ),
      ],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(JOIN_BUTTON_ID)
            .setLabel("Join")
            .setStyle(ButtonStyle.Primary),
        ),
      ],
      allowedMentions: NO_MENTIONS,
    });
    await interaction.reply({ content: "Posted the join button.", ephemeral: true });
    return true;
  }

  if (subcommand === "setup") {
    await interaction.showModal(await buildSetupModal(interaction.guild));
    return true;
  }

  return true;
}

// ── /guess-game setup ────────────────────────────────────────────────────────

const OVERWRITE_REASON = "Guess game setup";

/**
 * Permissions the bot needs in the guess channel: everything it grants or
 * denies below (Discord refuses overwrites for permissions the bot lacks),
 * plus what it uses to run the game.
 */
const BOT_CHANNEL_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.CreatePrivateThreads,
];

export interface GuessPermissionPlan {
  id: string;
  permissions: PermissionOverwriteOptions;
}

/**
 * The channel overwrites setup applies, in order. The bot's own access comes
 * first so hiding the channel from @everyone doesn't lock the bot out too.
 */
export function planGuessPermissions(
  guildId: string,
  botId: string,
  guessRoleId: string,
  doneRoleId: string | null,
): GuessPermissionPlan[] {
  const plan: GuessPermissionPlan[] = [
    {
      id: botId,
      permissions: {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
        EmbedLinks: true,
        ManageMessages: true,
      },
    },
    { id: guildId, permissions: { ViewChannel: false } },
    {
      id: guessRoleId,
      permissions: { ViewChannel: true, ReadMessageHistory: true, SendMessages: true },
    },
  ];
  if (doneRoleId) {
    plan.push({
      id: doneRoleId,
      permissions: {
        ViewChannel: true,
        ReadMessageHistory: true,
        SendMessages: false,
        SendMessagesInThreads: false,
        CreatePublicThreads: false,
        CreatePrivateThreads: false,
      },
    });
  }
  return plan;
}

/** "ViewChannel" -> "View Channel" */
function permissionName(flag: string) {
  return flag.replace(/([a-z])([A-Z])/g, "$1 $2");
}

async function buildSetupModal(guild: Guild) {
  const config = await getGuildConfig(guild.id);
  const rules = await getRedisClient().get(rulesKey(guild.id));
  // Only pre-fill things that still exist.
  const channel = await fetchGuessChannel(guild, config.guessChannelId);
  const [role, doneRole] = await Promise.all(
    [config.guessRoleId, config.guessDoneRoleId].map((id) =>
      id ? guild.roles.fetch(id).catch(() => null) : null,
    ),
  );

  const channelSelect = new ChannelSelectMenuBuilder()
    .setCustomId(SETUP_CHANNEL_ID)
    .setChannelTypes(ChannelType.GuildText)
    .setRequired(true);
  if (channel) channelSelect.setDefaultChannels(channel.id);

  const roleSelect = new RoleSelectMenuBuilder().setCustomId(SETUP_ROLE_ID).setRequired(true);
  if (role) roleSelect.setDefaultRoles(role.id);

  const doneRoleSelect = new RoleSelectMenuBuilder()
    .setCustomId(SETUP_DONE_ROLE_ID)
    .setRequired(false);
  if (doneRole) doneRoleSelect.setDefaultRoles(doneRole.id);

  const rulesInput = new TextInputBuilder()
    .setCustomId(SETUP_RULES_ID)
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(MAX_RULES_LENGTH);
  if (rules) rulesInput.setValue(rules);

  return new ModalBuilder()
    .setCustomId(SETUP_MODAL_ID)
    .setTitle("Guess game setup")
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("Guess channel")
        .setDescription("Hidden from everyone except players and the done role")
        .setChannelSelectMenuComponent(channelSelect),
      new LabelBuilder()
        .setLabel("Player role")
        .setDescription("Given by the Join button; can view and type in the channel")
        .setRoleSelectMenuComponent(roleSelect),
      new LabelBuilder()
        .setLabel("Done role")
        .setDescription("Optional. Given after a guess; can read but not type")
        .setRoleSelectMenuComponent(doneRoleSelect),
      new LabelBuilder()
        .setLabel("Rules")
        .setDescription("Kept as the last message in the channel. Leave empty for none")
        .setTextInputComponent(rulesInput),
    );
}

/** Returns why the bot can't hand out the role, or null when it can. */
function roleProblem(role: Role | null, guildId: string) {
  if (!role) return "That role no longer exists.";
  if (role.id === guildId) return "@everyone can't be a guess game role.";
  if (role.managed) return `<@&${role.id}> is managed by an integration, so I can't assign it.`;
  if (!role.editable) {
    return `I can't assign <@&${role.id}>. Move my role above it in Server Settings → Roles.`;
  }
  return null;
}

/**
 * Applies the setup form: checks the bot can run the game, sets the channel
 * permissions, then saves the settings. Returns true when the interaction was
 * for the setup modal.
 */
export async function handleGuessSetupModal(interaction: ModalSubmitInteraction) {
  if (interaction.customId !== SETUP_MODAL_ID) return false;
  const guild = interaction.guild;
  if (!guild) return true;

  if (!hasPermission(interaction, PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({
      content: "You need the Manage Server permission to set up the guess game.",
      ephemeral: true,
    });
    return true;
  }

  await interaction.deferReply({ ephemeral: true });
  const fail = (content: string) =>
    interaction.editReply({ content, allowedMentions: NO_MENTIONS });

  const channelId = interaction.fields.getSelectedChannels(SETUP_CHANNEL_ID, true).first()!.id;
  const roleId = interaction.fields.getSelectedRoles(SETUP_ROLE_ID, true).first()!.id;
  const doneRoleId = interaction.fields.getSelectedRoles(SETUP_DONE_ROLE_ID)?.first()?.id ?? null;
  const rules = interaction.fields.getTextInputValue(SETUP_RULES_ID).trim();

  if (roleId === doneRoleId) {
    await fail("The player role and the done role must be different.");
    return true;
  }

  const channel = await fetchGuessChannel(guild, channelId);
  const me = guild.members.me ?? (await guild.members.fetchMe());
  if (!channel) {
    await fail("I can't find that channel.");
    return true;
  }

  const [role, doneRole] = await Promise.all([
    guild.roles.fetch(roleId).catch(() => null),
    doneRoleId ? guild.roles.fetch(doneRoleId).catch(() => null) : null,
  ]);
  const problem = roleProblem(role, guild.id) ?? (doneRoleId ? roleProblem(doneRole, guild.id) : null);
  if (problem) {
    await fail(problem);
    return true;
  }

  const missing = me.permissionsIn(channel).missing(BOT_CHANNEL_PERMISSIONS);
  if (missing.length) {
    await fail(
      `I need these permissions in <#${channel.id}> first: ${missing.map(permissionName).join(", ")}.`,
    );
    return true;
  }

  for (const { id, permissions } of planGuessPermissions(guild.id, me.id, roleId, doneRoleId)) {
    await channel.permissionOverwrites.edit(id, permissions, { reason: OVERWRITE_REASON });
  }

  // Save only once the channel is ready, so a failure leaves the old setup.
  await Promise.all([
    setGuildConfigValue(guild.id, "guessChannelId", channel.id),
    setGuildConfigValue(guild.id, "guessRoleId", roleId),
    setGuildConfigValue(guild.id, "guessDoneRoleId", doneRoleId ?? ""),
    rules
      ? getRedisClient().set(rulesKey(guild.id), rules)
      : getRedisClient().del(rulesKey(guild.id)),
  ]);
  await scheduleRulesRefresh(channel);

  const lines = [
    `The guess game runs in <#${channel.id}>.`,
    `• Hidden from @everyone`,
    `• <@&${roleId}> can view and type`,
    doneRoleId
      ? `• <@&${doneRoleId}> can read but not type`
      : `• Members lose access after their guess (no done role)`,
    rules ? "• Rules posted at the bottom" : "• No rules",
    "",
    "Moderators need a role that can view the channel. Run `/guess-game post-button` where members should join.",
  ];
  await interaction.editReply({ content: lines.join("\n"), allowedMentions: NO_MENTIONS });
  return true;
}
