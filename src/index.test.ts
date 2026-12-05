import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import app from "./index";
import type { LibraryRegistration, Subscription } from "./index";

const library: LibraryRegistration = {
  id: "lib_example",
  url: "https://library.example/opac/top",
  provider: "opac",
  label: "Example",
  addedBy: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  seenArrivalIds: ["rgtn:42"],
};
const indexKey = `subscription-index:library:${library.id}`;
const masterIndexKey = "subscription-index:libraries";
const guildId = "123456789012345678";
const scope = `guild:${guildId}`;
const libraryKey = `library:${scope}`;
const subscriptionKey = `subscription:${scope}`;
const subscription: Subscription = { scope, libraryId: library.id, channelId: "channel", createdAt: library.createdAt };
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

function fixture(index?: { guildIds: string[]; metadata?: { guildIds: string[] } }) {
  const values = new Map<string, string>([[libraryKey, JSON.stringify(library)]]);
  const cachedValues = new Map<string, string>();
  const metadata = new Map<string, unknown>();
  if (index) {
    values.set(indexKey, JSON.stringify(index.guildIds));
    values.set(subscriptionKey, JSON.stringify(subscription));
    if (index.metadata) metadata.set(indexKey, index.metadata);
  }
  const reads: string[] = [];
  const writes: string[] = [];
  const deletes: string[] = [];
  const lists: string[] = [];
  const kv = {
    async get(key: string) {
      reads.push(key);
      return JSON.parse(cachedValues.get(key) ?? values.get(key) ?? "null");
    },
    async put(key: string, value: string, options?: KVNamespacePutOptions) {
      writes.push(key);
      values.set(key, value);
      if (options?.metadata) metadata.set(key, options.metadata);
      else metadata.delete(key);
    },
    async delete(key: string) {
      deletes.push(key);
      values.delete(key);
      metadata.delete(key);
    },
    async list({ prefix }: { prefix: string }) {
      lists.push(prefix);
      return {
        list_complete: true,
        keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name, metadata: metadata.get(name) })),
      };
    },
  } as unknown as KVNamespace;
  const env = { kv, DISCORD_TOKEN: "test", DISCORD_PUBLIC_KEY: publicKeyHex };
  return { reads, writes, deletes, lists, values, cachedValues, metadata, env };
}

async function command(
  env: ReturnType<typeof fixture>["env"],
  name: "subscribe" | "unsubscribe",
  content: string,
  target = { guildId, channelId: subscription.channelId },
) {
  const body = JSON.stringify({ type: 2, data: { name }, guild_id: target.guildId, channel_id: target.channelId });
  const timestamp = "1";
  const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
  const response = await app.fetch(new Request("https://worker.example", {
    method: "POST",
    headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp },
    body,
  }), env);
  expect(await response.json()).toMatchObject({ data: { content } });
}

function subscribe(env: ReturnType<typeof fixture>["env"]) {
  return command(env, "subscribe", "🔔 **Example** の更新をこのチャンネルで受け取ります。");
}

function cron(env: ReturnType<typeof fixture>["env"], utcHour = 1) {
  return app.scheduled({ cron: "0 * * * *", type: "scheduled", scheduledTime: Date.UTC(2026, 0, 2, utcHour) }, env);
}

function arrivalHtml(id: string) {
  return `<li class="book"><h3 class="item-id-titles"><a href="/opac/detail?rgtn=${id}">Book ${id}</a></h3></li>`;
}

const fetchTarget: { fetch: (...args: Parameters<typeof fetch>) => Promise<Response> } = globalThis;
const mockFetch = () => spyOn(fetchTarget, "fetch");
let fetchMock: ReturnType<typeof mockFetch>;
beforeEach(() => { fetchMock = mockFetch(); });
afterEach(() => fetchMock.mockRestore());

test("steady-state cron uses the master index without listing or writing unchanged arrivals", async () => {
  fetchMock.mockImplementation(async () => new Response(arrivalHtml("42")));
  const { env, reads, writes, lists, values } = fixture({ guildIds: [guildId], metadata: { guildIds: [guildId] } });
  values.set(masterIndexKey, JSON.stringify({ [library.id]: [guildId] }));
  await cron(env);
  expect(lists).toEqual([]);
  expect(reads).toEqual([masterIndexKey, subscriptionKey, libraryKey]);
  expect(writes).toEqual([]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  reads.length = 0;
  await cron(env, 0);
  expect(lists).toEqual(["subscription-index:library:"]);
  expect(reads).toEqual([subscriptionKey, libraryKey]);
  expect(writes).toEqual([masterIndexKey]);
});

test("midnight cron restores a lost entry from the legacy index and notifies about changed arrivals", async () => {
  fetchMock.mockImplementation(async (url) => new Response(
    String(url).startsWith("https://discord.com/") ? null : arrivalHtml("43"),
  ));
  const { env, reads, writes, lists, values } = fixture({ guildIds: [guildId, "stale"] });
  values.set(masterIndexKey, "{}");
  await cron(env);
  expect(lists).toEqual([]);
  expect(reads).toEqual([masterIndexKey]);
  expect(fetchMock).not.toHaveBeenCalled();
  reads.length = 0;
  await cron(env, 0);
  expect(lists).toEqual(["subscription-index:library:"]);
  expect(reads).toEqual([indexKey, subscriptionKey, libraryKey, "subscription:guild:stale"]);
  expect(writes).toEqual([masterIndexKey, libraryKey]);
  expect(JSON.parse(values.get(masterIndexKey) ?? "null")).toEqual({ [library.id]: [guildId, "stale"] });
  expect(JSON.parse(values.get(libraryKey) ?? "null").seenArrivalIds).toEqual(["rgtn:43"]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const [url, init] = fetchMock.mock.calls[1] ?? [];
  expect(String(url)).toEndWith("/channels/channel/messages");
  expect(init?.body).toContain("Book 43");
});

test("a missing master index rebuilds once and stores an empty object when there are no subscriptions", async () => {
  const { env, reads, writes, lists, values } = fixture();
  await cron(env);
  expect(lists).toEqual(["subscription-index:library:"]);
  expect(writes).toEqual([masterIndexKey]);
  expect(values.get(masterIndexKey)).toBe("{}");
  await cron(env, 2);
  expect(lists).toHaveLength(1);
  expect(writes).toEqual([masterIndexKey]);
  expect(reads).toEqual([masterIndexKey, masterIndexKey]);
});

test("subscribe writes index metadata and restores a deleted subscription despite a stale read", async () => {
  const { env, reads, writes, metadata, values, cachedValues } = fixture();
  await subscribe(env);
  expect(writes).toEqual([subscriptionKey, indexKey]);
  expect(metadata.get(indexKey)).toEqual({ guildIds: [guildId] });
  expect(JSON.parse(values.get(indexKey) ?? "null")).toEqual([guildId]);
  const originalSubscription = values.get(subscriptionKey)!;
  cachedValues.set(subscriptionKey, originalSubscription);
  values.delete(subscriptionKey);
  reads.length = 0;
  writes.length = 0;
  await subscribe(env);
  expect(reads).toEqual([subscriptionKey, libraryKey, indexKey]);
  expect(writes).toEqual([subscriptionKey]);
  expect(values.get(subscriptionKey)).toBe(originalSubscription);
});

test("concurrent subscriptions invalidate the cache and the next cron notifies both guilds", async () => {
  const { env, values, writes, deletes, lists } = fixture();
  const otherGuild = "234567890123456789";
  const otherChannel = "other-channel";
  const otherLibrary = { ...library, id: "lib_other", url: "https://other.example/opac/top", label: "Other" };
  const otherIndexKey = `subscription-index:library:${otherLibrary.id}`;
  values.set(`library:guild:${otherGuild}`, JSON.stringify(otherLibrary));
  values.set(masterIndexKey, "{}");
  await Promise.all([
    subscribe(env),
    command(env, "subscribe", "🔔 **Other** の更新をこのチャンネルで受け取ります。", { guildId: otherGuild, channelId: otherChannel }),
  ]);
  expect(writes).toHaveLength(4);
  expect(writes).not.toContain(masterIndexKey);
  expect(deletes).toEqual([masterIndexKey, masterIndexKey]);
  expect(values.has(masterIndexKey)).toBe(false);
  expect(JSON.parse(values.get(indexKey) ?? "null")).toEqual([guildId]);
  expect(JSON.parse(values.get(otherIndexKey) ?? "null")).toEqual([otherGuild]);

  fetchMock.mockImplementation(async (url) => new Response(
    String(url).startsWith("https://discord.com/") ? null : arrivalHtml("43"),
  ));
  await cron(env);
  expect(lists).toEqual(["subscription-index:library:"]);
  expect(JSON.parse(values.get(masterIndexKey) ?? "null")).toEqual({ [library.id]: [guildId], [otherLibrary.id]: [otherGuild] });
  const notifications = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("https://discord.com/"));
  expect(notifications.map(([url]) => new URL(String(url)).pathname.split("/").at(-2)).sort()).toEqual([subscription.channelId, otherChannel]);
  for (const [, init] of notifications) expect(init?.body).toContain("Book 43");
});

test("unsubscribe deletes the per-library index and invalidates the master cache", async () => {
  const { env, values, writes, deletes } = fixture({ guildIds: [guildId] });
  values.set(masterIndexKey, JSON.stringify({ [library.id]: [guildId] }));
  await command(env, "unsubscribe", "🔕 このサーバーの図書館更新通知を解除しました。");
  expect(writes).toEqual([]);
  expect(deletes).toEqual([subscriptionKey, indexKey, masterIndexKey]);
  expect(values.has(indexKey)).toBe(false);
  expect(values.has(masterIndexKey)).toBe(false);
});

test("subscribe still repairs the index without exceeding the KV metadata limit", async () => {
  const guildIds = Array.from({ length: 49 }, (_, i) => String(200 + i).padStart(18, "0"));
  const { env, writes, metadata, values } = fixture({ guildIds });
  await subscribe(env);
  expect(writes).toEqual([subscriptionKey, indexKey]);
  expect(metadata.has(indexKey)).toBe(false);
  expect(JSON.parse(values.get(indexKey) ?? "null")).toEqual([...guildIds, guildId]);
});
