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
    async list({ prefix }: { prefix: string }) {
      lists.push(prefix);
      return {
        list_complete: true,
        keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name, metadata: metadata.get(name) })),
      };
    },
  } as unknown as KVNamespace;
  const env = { kv, DISCORD_TOKEN: "test", DISCORD_PUBLIC_KEY: publicKeyHex };
  return { reads, writes, lists, values, cachedValues, metadata, env };
}

async function subscribe(env: ReturnType<typeof fixture>["env"]) {
  const body = JSON.stringify({ type: 2, data: { name: "subscribe" }, guild_id: guildId, channel_id: subscription.channelId });
  const timestamp = "1";
  const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
  const response = await app.fetch(new Request("https://worker.example", {
    method: "POST",
    headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp },
    body,
  }), env);
  expect(await response.json()).toMatchObject({ data: { content: "🔔 **Example** の更新をこのチャンネルで受け取ります。" } });
}

function cron(env: ReturnType<typeof fixture>["env"]) {
  return app.scheduled({ cron: "0 * * * *", type: "scheduled", scheduledTime: 0 }, env);
}

function arrivalHtml(id: string) {
  return `<li class="book"><h3 class="item-id-titles"><a href="/opac/detail?rgtn=${id}">Book ${id}</a></h3></li>`;
}

const fetchTarget: { fetch: (...args: Parameters<typeof fetch>) => Promise<Response> } = globalThis;
const mockFetch = () => spyOn(fetchTarget, "fetch");
let fetchMock: ReturnType<typeof mockFetch>;
beforeEach(() => { fetchMock = mockFetch(); });
afterEach(() => fetchMock.mockRestore());

test("cron uses listed subscriber metadata and skips unchanged arrival writes", async () => {
  fetchMock.mockImplementation(async () => new Response(arrivalHtml("42")));
  const { env, reads, writes, lists } = fixture({ guildIds: [guildId], metadata: { guildIds: [guildId] } });
  await cron(env);
  expect(lists).toEqual(["subscription-index:library:"]);
  expect(reads).toEqual([subscriptionKey, libraryKey]);
  expect(writes).toEqual([]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("cron reads legacy indexes, checks subscriptions and saves changed arrivals", async () => {
  fetchMock.mockImplementation(async (url) => new Response(
    String(url).startsWith("https://discord.com/") ? null : arrivalHtml("43"),
  ));
  const { env, reads, writes, values } = fixture({ guildIds: [guildId, "stale"] });
  await cron(env);
  expect(reads).toEqual([indexKey, subscriptionKey, libraryKey, "subscription:guild:stale"]);
  expect(writes).toEqual([libraryKey]);
  expect(JSON.parse(values.get(libraryKey) ?? "null").seenArrivalIds).toEqual(["rgtn:43"]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const [url, init] = fetchMock.mock.calls[1] ?? [];
  expect(String(url)).toEndWith("/channels/channel/messages");
  expect(init?.body).toContain("Book 43");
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

test("subscribe still repairs the index without exceeding the KV metadata limit", async () => {
  const guildIds = Array.from({ length: 49 }, (_, i) => String(200 + i).padStart(18, "0"));
  const { env, writes, metadata, values } = fixture({ guildIds });
  await subscribe(env);
  expect(writes).toEqual([subscriptionKey, indexKey]);
  expect(metadata.has(indexKey)).toBe(false);
  expect(JSON.parse(values.get(indexKey) ?? "null")).toEqual([...guildIds, guildId]);
});
