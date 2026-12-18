import { beforeEach, expect, test, vi } from "vitest";

const store = vi.hoisted(() => ({
  sets: new Map<string, Set<string>>(),
  strings: new Map<string, string>(),
}));

vi.mock("../redis.js", () => ({
  getRedisClient: () => ({
    sadd: async (key: string, member: string) => {
      const set = store.sets.get(key) ?? new Set();
      store.sets.set(key, set);
      if (set.has(member)) return 0;
      set.add(member);
      return 1;
    },
    get: async (key: string) => store.strings.get(key) ?? null,
    set: async (key: string, value: string) => void store.strings.set(key, value),
    del: async (key: string) => void store.strings.delete(key),
  }),
}));

import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import {
  handleGuessMessage,
  planGuessPermissions,
  scheduleRulesRefresh,
} from "../handlers/guessGame.js";
import { BOT_ADMIN_IDS, hasPermission } from "../permissions.js";

beforeEach(() => {
  store.sets.clear();
  store.strings.clear();
});

function makeChannel() {
  let nextId = 0;
  const channel = {
    id: "guess",
    guildId: "guild-1",
    sent: [] as any[],
    deleted: [] as string[],
    send: async (payload: any) => {
      channel.sent.push(payload);
      return { id: `rules-${++nextId}` };
    },
    messages: { delete: async (id: string) => void channel.deleted.push(id) },
  };
  return channel;
}

const config = {
  guessChannelId: "guess",
  guessRoleId: "player",
  guessDoneRoleId: "done",
};

function makeMember(roles: string[], mod = false) {
  const cache = new Set(roles);
  return {
    permissionsIn: () => ({ has: () => mod }),
    roles: {
      cache,
      add: async (id: string) => void cache.add(id),
      remove: async (id: string) => void cache.delete(id),
    },
  };
}

function makeMessage(
  channel: ReturnType<typeof makeChannel>,
  userId: string,
  member = makeMember(["player"]),
) {
  const message = {
    channelId: channel.id,
    channel,
    guild: { id: "guild-1" },
    author: { id: userId },
    member,
    deleted: false,
    delete: async () => void (message.deleted = true),
  };
  return message as any;
}

test("handleGuessMessage – ignores other channels", async () => {
  const channel = makeChannel();
  const member = makeMember(["player"]);
  expect(
    await handleGuessMessage(makeMessage(channel, "u1", member), { ...config, guessChannelId: "other" }),
  ).toBe(false);
  expect([...member.roles.cache]).toEqual(["player"]);
});

test("handleGuessMessage – keeps the first message and swaps to the done role", async () => {
  const channel = makeChannel();
  const member = makeMember(["player"]);
  const message = makeMessage(channel, "u1", member);

  expect(await handleGuessMessage(message, config)).toBe(false);
  expect(message.deleted).toBe(false);
  expect([...member.roles.cache]).toEqual(["done"]);
});

test("handleGuessMessage – just removes the guess role when no done role is set", async () => {
  const member = makeMember(["player"]);
  await handleGuessMessage(makeMessage(makeChannel(), "u1", member), {
    ...config,
    guessDoneRoleId: null,
  });
  expect(member.roles.cache.size).toBe(0);
});

test("handleGuessMessage – deletes any later message", async () => {
  const channel = makeChannel();
  await handleGuessMessage(makeMessage(channel, "u1"), config);

  const second = makeMessage(channel, "u1");
  expect(await handleGuessMessage(second, config)).toBe(true);
  expect(second.deleted).toBe(true);
});

test("handleGuessMessage – lets moderators post freely", async () => {
  const channel = makeChannel();
  const member = makeMember(["player"], true);
  for (let i = 0; i < 2; i++) {
    const message = makeMessage(channel, "mod", member);
    expect(await handleGuessMessage(message, config)).toBe(false);
    expect(message.deleted).toBe(false);
  }
  expect([...member.roles.cache]).toEqual(["player"]);
});

test("scheduleRulesRefresh – reposts the rules and removes the old copy", async () => {
  const channel = makeChannel();
  store.strings.set("guess_rules:guild-1", "One guess each.");

  await scheduleRulesRefresh(channel as any);
  await scheduleRulesRefresh(channel as any);

  expect(channel.sent).toHaveLength(2);
  expect(channel.sent[1].embeds[0].data.description).toBe("One guess each.");
  expect(channel.deleted).toEqual(["rules-1"]);
  expect(store.strings.get("guess_rules_message:guess")).toBe("rules-2");
});

test("scheduleRulesRefresh – collapses a burst into one repost", async () => {
  const channel = makeChannel();
  store.strings.set("guess_rules:guild-1", "One guess each.");

  await Promise.all([1, 2, 3].map(() => scheduleRulesRefresh(channel as any)));
  expect(channel.sent).toHaveLength(1);
});

test("hasPermission – bot admins bypass server permissions", () => {
  const none = new PermissionsBitField();
  const [adminId] = BOT_ADMIN_IDS;
  expect(hasPermission({ user: { id: adminId }, memberPermissions: none }, PermissionFlagsBits.ManageGuild)).toBe(true);
  expect(hasPermission({ user: { id: "someone" }, memberPermissions: none }, PermissionFlagsBits.ManageGuild)).toBe(false);
  expect(hasPermission({ user: { id: "someone" }, memberPermissions: null }, PermissionFlagsBits.ManageGuild)).toBe(false);
});

test("planGuessPermissions – lets the bot in before hiding the channel", () => {
  const plan = planGuessPermissions("guild", "bot", "player", "done");
  expect(plan.map((p) => p.id)).toEqual(["bot", "guild", "player", "done"]);
  expect(plan[0].permissions).toMatchObject({ ViewChannel: true, SendMessages: true });
  expect(plan[1].permissions).toEqual({ ViewChannel: false });
  expect(plan[2].permissions).toMatchObject({ ViewChannel: true, SendMessages: true });
  expect(plan[3].permissions).toMatchObject({ ViewChannel: true, SendMessages: false });
});

test("planGuessPermissions – skips the done role when there isn't one", () => {
  expect(planGuessPermissions("guild", "bot", "player", null).map((p) => p.id)).toEqual([
    "bot",
    "guild",
    "player",
  ]);
});
