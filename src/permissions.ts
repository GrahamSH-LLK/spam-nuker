import type { PermissionResolvable, PermissionsBitField } from "discord.js";

/** Users who may use every command and button, regardless of server permissions. */
export const BOT_ADMIN_IDS: ReadonlySet<string> = new Set(["567320070951403531"]);

/** True when the user is a bot admin or the member has the permission. */
export function hasPermission(
  interaction: { user: { id: string }; memberPermissions: Readonly<PermissionsBitField> | null },
  permission: PermissionResolvable,
) {
  return (
    BOT_ADMIN_IDS.has(interaction.user.id) ||
    (interaction.memberPermissions?.has(permission) ?? false)
  );
}
