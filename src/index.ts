import {
  DiscordHono,
  makeIntegerOption,
  makeLabel,
  makeModal,
  makeSlashCommand,
  makeStringOption,
  makeTextInput,
} from "discord-hono";
import { load } from "cheerio";

/** Supported library-system provider. OPAC is the first supported provider. */
export type LibraryProvider = "opac" | "unknown";

export interface LibraryRegistration {
  id: string;
  url: string;
  provider: LibraryProvider;
  label: string;
  addedBy: string;
  createdAt: string;
  seenArrivalIds?: string[];
}

export interface Subscription {
  scope: string;
  channelId: string;
  libraryId: string;
  createdAt: string;
}

export interface SearchResult {
  id: string;
  title: string;
  url: string;
  description?: string;
}

export interface NewArrival {
  id: string;
  isbn?: string;
  title: string;
  url: string;
}

interface ProviderFeedback {
  scope: string;
  channelId?: string;
  userId: string;
  url: string;
  details: string;
  notifyChannel: boolean;
  createdAt: string;
}

type Env = { Bindings: { kv: KVNamespace; DISCORD_TOKEN?: string; DISCORD_APPLICATION_ID?: string; DISCORD_PUBLIC_KEY?: string } };

const LIBRARIES_PREFIX = "library:";
const SUBSCRIPTIONS_PREFIX = "subscription:";
const LIBRARY_SUBSCRIBERS_PREFIX = "subscription-index:library:";
const MASTER_INDEX_KEY = "subscription-index:libraries";
const PENDING_PROVIDER_PREFIX = "pending-provider:";
const PROVIDER_FEEDBACK_PREFIX = "provider-feedback:";
const MAX_RESULTS = 10;
const MAX_TRACKED_ARRIVALS = 100;
const MAX_KV_METADATA_BYTES = 1024;

interface LibrarySubscribersMetadata {
  guildIds: string[];
}

type MasterIndex = Record<string, string[]>;

/** Normalize an OPAC URL and reject non-web URLs before persisting it. */
export function normalizeLibraryUrl(input: string): string {
  const value = input.trim();
  if (!value) throw new Error("URLを入力してください。");
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  let parsed: URL;
  try { parsed = new URL(withScheme); } catch { throw new Error("有効なURLを入力してください。"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("http または https のURLを入力してください。");
  if (parsed.username || parsed.password) throw new Error("認証情報を含むURLは登録できません。");
  parsed.hash = "";
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(utm_[^=]+|fbclid|gclid)$/i.test(key)) parsed.searchParams.delete(key);
  }
  parsed.hostname = parsed.hostname.toLowerCase();
  parsed.pathname = parsed.pathname.replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
  const normalized = parsed.toString();
  if (normalized.length > 2048) throw new Error("URLが長すぎます。");
  return normalized;
}

/** Heuristic provider detection; it works without a request to the remote OPAC. */
export function detectProvider(input: string): LibraryProvider {
  const url = new URL(normalizeLibraryUrl(input));
  const haystack = `${url.hostname}${url.pathname}`.toLowerCase();
  if (/\.opac\.|\/opac(?:\/|$)|opac\./.test(haystack)) return "opac";
  return "unknown";
}

export function providerLabel(provider: LibraryProvider): string {
  return { opac: "OPAC（図書館システム）", unknown: "未対応" }[provider];
}

function scopeFor(interaction: any): { key: string; label: string } {
  if (interaction.guild_id) return { key: `guild:${interaction.guild_id}`, label: "このサーバー" };
  const channel = interaction.channel_id ?? interaction.user?.id ?? interaction.member?.user?.id;
  return { key: `dm:${channel ?? "unknown"}`, label: "このDM" };
}

function actorId(interaction: any): string {
  return interaction.user?.id ?? interaction.member?.user?.id ?? "unknown";
}

function option(c: any, key: string): unknown { return c.get(key); }

function pendingProviderKey(scope: string, userId: string): string {
  return `${PENDING_PROVIDER_PREFIX}${scope}:${userId}`;
}

function libraryKey(scope: string): string { return `${LIBRARIES_PREFIX}${scope}`; }
function subscriptionKey(scope: string): string { return `${SUBSCRIPTIONS_PREFIX}${scope}`; }
function librarySubscribersKey(libraryId: string): string { return `${LIBRARY_SUBSCRIBERS_PREFIX}${libraryId}`; }

/** Return guild IDs currently subscribed to a library registration ID. */
export async function getGuildIdsForLibrary(kv: KVNamespace, libraryId: string): Promise<string[]> {
  const value = await kv.get<string[]>(librarySubscribersKey(libraryId), { type: "json" });
  return normalizeGuildIds(value);
}

function normalizeGuildIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.filter((guildId): guildId is string => typeof guildId === "string" && guildId.length > 0)));
}

async function writeLibraryIndex(kv: KVNamespace, libraryId: string, guildIds: string[]): Promise<void> {
  const metadata: LibrarySubscribersMetadata = { guildIds };
  const fits = new TextEncoder().encode(JSON.stringify(metadata)).byteLength <= MAX_KV_METADATA_BYTES;
  await kv.put(librarySubscribersKey(libraryId), JSON.stringify(guildIds), fits ? { metadata } : undefined);
}

async function addGuildToLibraryIndex(kv: KVNamespace, libraryId: string, guildId: string): Promise<string[]> {
  const guildIds = await getGuildIdsForLibrary(kv, libraryId);
  if (guildIds.includes(guildId)) return guildIds;
  guildIds.push(guildId);
  await writeLibraryIndex(kv, libraryId, guildIds);
  return guildIds;
}

async function removeGuildFromLibraryIndex(kv: KVNamespace, libraryId: string, guildId: string): Promise<string[]> {
  const guildIds = (await getGuildIdsForLibrary(kv, libraryId)).filter((id) => id !== guildId);
  if (guildIds.length === 0) await kv.delete(librarySubscribersKey(libraryId));
  else await writeLibraryIndex(kv, libraryId, guildIds);
  return guildIds;
}

function readMasterIndex(kv: KVNamespace): Promise<MasterIndex | null> {
  return kv.get<MasterIndex>(MASTER_INDEX_KEY, { type: "json" }).catch(() => null);
}

async function writeMasterIndex(kv: KVNamespace, index: Map<string, string[]>): Promise<void> {
  try {
    await kv.put(MASTER_INDEX_KEY, JSON.stringify(Object.fromEntries(index)));
  } catch { /* The per-library index remains authoritative. */ }
}

async function updateMasterIndex(kv: KVNamespace, changes: Map<string, string[]>): Promise<void> {
  const cached = await readMasterIndex(kv);
  if (cached === null) return;
  const index = new Map(Object.entries(cached));
  let changed = false;
  for (const [libraryId, guildIds] of changes) {
    if (!guildIds.length) {
      changed = index.delete(libraryId) || changed;
    } else {
      const previous = index.get(libraryId);
      if (previous?.length === guildIds.length && previous.every((id, i) => id === guildIds[i])) continue;
      index.set(libraryId, guildIds);
      changed = true;
    }
  }
  if (changed) await writeMasterIndex(kv, index);
}

async function readLibrary(kv: KVNamespace, scope: string): Promise<LibraryRegistration | null> {
  const value = await kv.get<LibraryRegistration>(libraryKey(scope), { type: "json" });
  return value && typeof value === "object" && !Array.isArray(value) ? value as LibraryRegistration : null;
}

async function writeLibrary(kv: KVNamespace, scope: string, library: LibraryRegistration | null): Promise<void> {
  if (library) await kv.put(libraryKey(scope), JSON.stringify(library));
  else await kv.delete(libraryKey(scope));
}

function makeId(url: string): string {
  return `lib_${Array.from(url).reduce((hash, char) => ((hash * 31 + char.charCodeAt(0)) >>> 0), 7).toString(36)}`;
}

function displayHost(url: string): string { return new URL(url).hostname; }

function buildOpacSearchUrl(library: LibraryRegistration, query: string): string {
  const url = new URL(library.url);
  const marker = url.pathname.toLowerCase().indexOf("/opac/");
  const opacRoot = marker >= 0 ? url.pathname.slice(0, marker + "/opac/".length) : "/opac/";
  // OPAC's free-word search endpoint is shared by the supported systems.
  // Preserve optional filters such as `mtl`, but always replace the query.
  url.pathname = `${opacRoot}Free_word_search/search`;
  for (const key of ["q", "query", "keyword", "search", "page"]) url.searchParams.delete(key);
  url.searchParams.set("q", query.trim());
  return url.toString();
}

export function parseSearchResults(html: string, baseUrl: string): SearchResult[] {
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  const $ = load(html);
  // OPAC search pages render each hit as a `li.book`. The page also has many
  // navigation anchors, so parsing every `a[href]` produces false results.
  const cards = $("li.book, article.book, .book-list-item, .search-result-item, .result-item");
  cards.each((_index, element) => {
    const card = $(element);
    const titleElement = card.find("h3.item-id-titles, h3.item-id-title-vol-series, .item-id-titles, .item-id-title-vol-series").first();
    const title = titleElement.text().replace(/\s+/g, " ").trim();
    if (!title || title.length < 2 || title.length > 180) return;
    const link = titleElement.find("a[href]").first().length
      ? titleElement.find("a[href]").first()
      : card.find("a[href*='/hlist'], a[href*='/detail'], a[href*='/show']").first();
    const href = link.attr("href");
    if (!href || /^javascript:/i.test(href)) return;
    let url: string;
    try { url = new URL(href, baseUrl).toString(); } catch { return; }
    if (seen.has(url)) return;
    seen.add(url);
    results.push({ id: url, title, url });
    if (results.length >= MAX_RESULTS) return false;
  });
  return results;
}

interface LibrarySystemProvider {
  buildSearchUrl(library: LibraryRegistration, query: string): string;
  parseSearchResults(html: string, baseUrl: string): SearchResult[];
  buildNewArrivalsUrl(library: LibraryRegistration): string;
  parseNewArrivals(html: string, baseUrl: string): NewArrival[];
}

const librarySystemProviders: Record<Exclude<LibraryProvider, "unknown">, LibrarySystemProvider> = {
  opac: {
    buildSearchUrl: buildOpacSearchUrl,
    parseSearchResults,
    buildNewArrivalsUrl: (library) => {
      const base = new URL(library.url);
      const marker = base.pathname.toLowerCase().indexOf("/opac/");
      const opacRoot = marker >= 0 ? base.pathname.slice(0, marker + "/opac/".length) : "/opac/";
      return new URL(`${opacRoot}Newly_arrived`, base).toString();
    },
    parseNewArrivals,
  },
};

function providerFor(library: LibraryRegistration): LibrarySystemProvider {
  return librarySystemProviders[library.provider as keyof typeof librarySystemProviders] ?? librarySystemProviders.opac;
}

export function buildSearchUrl(library: LibraryRegistration, query: string): string {
  return providerFor(library).buildSearchUrl(library, query);
}

/** Search one registered OPAC, returning an empty result when it blocks bots. */
export async function searchLibrary(library: LibraryRegistration, query: string): Promise<SearchResult[]> {
  const provider = providerFor(library);
  const target = provider.buildSearchUrl(library, query);
  try {
    const response = await fetch(target, { signal: AbortSignal.timeout(6000), headers: { accept: "text/html", "user-agent": "tosyokan-bot/0.1" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return provider.parseSearchResults(await response.text(), target);
  } catch { return []; }
}

async function postChannelMessage(rest: any, channelId: string, payload: Record<string, unknown>): Promise<void> {
  await rest("POST", "/channels/{channel.id}/messages" as any, [channelId], payload);
}

function normalizeIsbn(value: string): string | undefined {
  const compact = value.replace(/[\s-]/g, "").toUpperCase();
  if (/^(?:97[89]\d{10}|\d{9}[\dX])$/.test(compact)) return compact;
  return undefined;
}

/** Extract OPAC new-arrival cards, including records that have no ISBN field. */
export function parseNewArrivals(html: string, baseUrl: string): NewArrival[] {
  const results: NewArrival[] = [];
  const seen = new Set<string>();
  const $ = load(html);
  const containers = $("li.book, article.book, .book-list-item, .search-result-item, .result-item");
  containers.each((_index, element) => {
    const container = $(element);
    const isbnValue = container.find(".item-id-isbn-1").first().text().trim()
      || container.find("[data-isbn]").first().attr("data-isbn")
      || "";
    const isbn = normalizeIsbn(isbnValue);
    const titleElement = container.find("h3.item-id-titles, h3.item-id-title-vol-series, .item-id-titles, .item-id-title-vol-series").first();
    const link = titleElement.find("a[href]").first().length
      ? titleElement.find("a[href]").first()
      : container.find("a[href*='/hlist'], a[href*='/detail'], a[href*='/show']").first();
    const href = link.attr("href");
    if (!href) return;
    let url: string;
    try { url = new URL(href, baseUrl).toString(); } catch { return; }
    const title = titleElement.text().replace(/\s+/g, " ").trim() || link.text().replace(/\s+/g, " ").trim();
    if (!title) return;
    const registrationNo = container.find(".item-id-registration-no").first().text().replace(/\s+/g, " ").trim();
    const recordNo = new URL(url).searchParams.get("rgtn")?.trim();
    const id = registrationNo || recordNo ? `rgtn:${registrationNo || recordNo}` : isbn ? `isbn:${isbn}` : `url:${url}`;
    if (seen.has(id)) return;
    seen.add(id);
    results.push({ id, ...(isbn ? { isbn } : {}), title, url });
    if (results.length >= MAX_TRACKED_ARRIVALS) return false;
  });
  return results;
}

async function fetchNewArrivals(library: LibraryRegistration): Promise<NewArrival[]> {
  const provider = providerFor(library);
  const target = provider.buildNewArrivalsUrl(library);
  try {
    const response = await fetch(target, { signal: AbortSignal.timeout(6000), headers: { accept: "text/html", "user-agent": "tosyokan-bot/0.1" } });
    if (!response.ok) return [];
    return provider.parseNewArrivals(await response.text(), target);
  } catch { return []; }
}

async function rebuildMasterIndex(kv: KVNamespace): Promise<MasterIndex> {
  const index = new Map<string, string[]>();
  let cursor: string | undefined;
  do {
    const listed = await kv.list<LibrarySubscribersMetadata>({ prefix: LIBRARY_SUBSCRIBERS_PREFIX, ...(cursor ? { cursor } : {}) });
    for (const key of listed.keys) {
      const libraryId = key.name.slice(LIBRARY_SUBSCRIBERS_PREFIX.length);
      if (!libraryId) continue;
      const guildIds = Array.isArray(key.metadata?.guildIds)
        ? normalizeGuildIds(key.metadata.guildIds)
        : await getGuildIdsForLibrary(kv, libraryId);
      if (guildIds.length) index.set(libraryId, guildIds);
    }
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);
  await writeMasterIndex(kv, index);
  return Object.fromEntries(index);
}

async function processSubscriptions(env: Env["Bindings"], rest: any, scheduledTime: number): Promise<void> {
  const cached = new Date(scheduledTime).getUTCHours() === 0 ? null : await readMasterIndex(env.kv);
  const index = cached ?? await rebuildMasterIndex(env.kv);
  for (const [libraryId, guildIds] of Object.entries(index)) {
    const entries: Array<{ guildId: string; subscription: Subscription; library: LibraryRegistration }> = [];
    for (const guildId of guildIds) {
      const scope = `guild:${guildId}`;
      const subscription = await env.kv.get<Subscription>(subscriptionKey(scope), { type: "json" });
      if (!subscription || subscription.libraryId !== libraryId) continue;
      const library = await readLibrary(env.kv, scope);
      if (library?.id !== libraryId) continue;
      entries.push({ guildId, subscription, library });
    }
    if (!entries.length) continue;

    // All entries in this index point to the same normalized library ID.
    const firstEntry = entries[0];
    if (!firstEntry) continue;
    const updates = await fetchNewArrivals(firstEntry.library);
    if (!updates.length) continue;
    const arrivalIds = updates.map((item) => item.id).slice(0, MAX_TRACKED_ARRIVALS);
    for (const entry of entries) {
      const previousIds = entry.library.seenArrivalIds ?? [];
      if (previousIds.length === arrivalIds.length && previousIds.every((id, i) => id === arrivalIds[i])) continue;
      const previous = new Set(previousIds);
      const fresh = updates.filter((item) => !previous.has(item.id));
      if (previous.size > 0 && fresh.length > 0) {
        const content = [`📚 **${entry.library.label}** に新着資料があります。`, ...fresh.slice(0, 5).map((item) => `・[${item.title}](${item.url})${item.isbn ? `（ISBN: \`${item.isbn}\`）` : ""}`)].join("\n");
        try { await postChannelMessage(rest, entry.subscription.channelId, { content }); } catch { /* channel may have been deleted */ }
      }
      await writeLibrary(env.kv, `guild:${entry.guildId}`, { ...entry.library, seenArrivalIds: arrivalIds });
    }
  }
}

const providerInfoModal = makeModal("provider-info", "対応図書館の情報提供", [
  makeLabel("図書館・システム情報", makeTextInput("details", "図書館名、URL、システム名、検索方法").required(true).max_length(1000)),
  makeLabel("チャンネル通知", makeTextInput("notify", "yes または no").required(false).max_length(10).placeholder("yes / no")),
]);

export const commands = [
  makeSlashCommand("ping", "接続状態を確認します"),
  makeSlashCommand("register", "図書館のURLを登録します").options([makeStringOption("url", "図書館システムのURL（https://example.jp）").required(true)]),
  makeSlashCommand("unregister", "登録済みの図書館を削除します"),
  makeSlashCommand("subscribe", "このチャンネルに登録図書館の更新を通知します"),
  makeSlashCommand("unsubscribe", "このサーバーの更新通知を解除します"),
  makeSlashCommand("search", "登録した図書館を横断検索します").options([makeStringOption("query", "書名・著者・キーワード").required(true), makeIntegerOption("limit", "表示件数（1〜10）").required(false).min_value(1).max_value(10)]),
];

const app = new DiscordHono<Env>()
  .command("ping", (c) => c.res("Pong! 図書館ボットは稼働中です。"))
  .command("register", async (c) => {
    const scope = scopeFor(c.interaction);
    try {
      const url = normalizeLibraryUrl(String(option(c, "url") ?? ""));
      const provider = detectProvider(url);
      if (provider === "unknown") {
        await c.env.kv.put(pendingProviderKey(scope.key, actorId(c.interaction)), JSON.stringify({
          scope: scope.key,
          channelId: c.interaction.channel_id,
          userId: actorId(c.interaction),
          url,
        }), { expirationTtl: 600 });
        return c.resModal(providerInfoModal);
      }
      const library = await readLibrary(c.env.kv, scope.key);
      if (library) return c.flags("EPHEMERAL").res(`このスコープには既に図書館が登録されています（${library.id}）。\n先に \`/unregister\` で解除してください。`);
      const registration: LibraryRegistration = { id: makeId(url), url, provider, label: displayHost(url), addedBy: actorId(c.interaction), createdAt: new Date().toISOString() };
      await writeLibrary(c.env.kv, scope.key, registration);
      return c.res(`✅ ${scope.label} に登録しました\n**${registration.label}**（${providerLabel(provider)}）\n${url}\nID: \`${registration.id}\`\n\`/subscribe\` で通知を有効にできます。`);
    } catch (error) { return c.flags("EPHEMERAL").res(`登録できませんでした: ${error instanceof Error ? error.message : "URLを確認してください。"}`); }
  })
  .command("unregister", async (c) => {
    const scope = scopeFor(c.interaction);
    const library = await readLibrary(c.env.kv, scope.key);
    if (!library) return c.flags("EPHEMERAL").res("このスコープには図書館が登録されていません。");
    const current = c.interaction.guild_id
      ? await c.env.kv.get<Subscription>(subscriptionKey(scope.key), { type: "json" })
      : null;
    await writeLibrary(c.env.kv, scope.key, null);
    if (c.interaction.guild_id) {
      await c.env.kv.delete(subscriptionKey(scope.key));
      const changes = new Map<string, string[]>();
      for (const libraryId of new Set([library.id, current?.libraryId].filter((id): id is string => Boolean(id)))) {
        changes.set(libraryId, await removeGuildFromLibraryIndex(c.env.kv, libraryId, c.interaction.guild_id));
      }
      if (changes.size) await updateMasterIndex(c.env.kv, changes);
    }
    return c.res(`🗑️ **${library.label}** を${scope.label}から解除しました。`);
  })
  .command("subscribe", async (c) => {
    if (!c.interaction.guild_id) return c.flags("EPHEMERAL").res("`/subscribe` はサーバー内で設定してください。DMに登録した図書館はサーバーの購読対象にはなりません。");
    const scope = scopeFor(c.interaction);
    const channelId = c.interaction.channel_id;
    if (!channelId) return c.flags("EPHEMERAL").res("通知先チャンネルを特定できませんでした。");
    const current = await c.env.kv.get<Subscription>(subscriptionKey(scope.key), { type: "json" });
    if (current && current.channelId !== channelId) {
      return c.flags("EPHEMERAL").res(`このサーバーはすでに <#${current.channelId}> を購読チャンネルに設定しています。\n先に現在のチャンネルで \`/unsubscribe\` を実行してから、こちらで購読してください。`);
    }
    const library = await readLibrary(c.env.kv, scope.key);
    if (!library) return c.flags("EPHEMERAL").res("先に `/register url:...` で図書館を登録してください。");
    const changes = new Map<string, string[]>();
    if (current?.libraryId && current.libraryId !== library.id) {
      changes.set(current.libraryId, await removeGuildFromLibraryIndex(c.env.kv, current.libraryId, c.interaction.guild_id));
    }
    const subscription: Subscription = { scope: scope.key, channelId, libraryId: library.id, createdAt: current?.createdAt ?? new Date().toISOString() };
    await c.env.kv.put(subscriptionKey(scope.key), JSON.stringify(subscription));
    changes.set(library.id, await addGuildToLibraryIndex(c.env.kv, library.id, c.interaction.guild_id));
    await updateMasterIndex(c.env.kv, changes);
    return c.res(`🔔 **${library.label}** の更新をこのチャンネルで受け取ります。`);
  })
  .command("unsubscribe", async (c) => {
    if (!c.interaction.guild_id) return c.flags("EPHEMERAL").res("`/unsubscribe` はサーバー内で実行してください。");
    const scope = scopeFor(c.interaction);
    const channelId = c.interaction.channel_id;
    if (!channelId) return c.flags("EPHEMERAL").res("解除元チャンネルを特定できませんでした。");
    const current = await c.env.kv.get<Subscription>(subscriptionKey(scope.key), { type: "json" });
    if (!current) return c.flags("EPHEMERAL").res("このサーバーには購読チャンネルが設定されていません。");
    if (current.channelId !== channelId) {
      return c.flags("EPHEMERAL").res(`現在の購読チャンネルは <#${current.channelId}> です。そこで \`/unsubscribe\` を実行してください。`);
    }
    await c.env.kv.delete(subscriptionKey(scope.key));
    if (current.libraryId) {
      const guildIds = await removeGuildFromLibraryIndex(c.env.kv, current.libraryId, c.interaction.guild_id);
      await updateMasterIndex(c.env.kv, new Map([[current.libraryId, guildIds]]));
    }
    return c.res("🔕 このサーバーの図書館更新通知を解除しました。");
  })
  .command("search", async (c) => {
    const scope = scopeFor(c.interaction);
    const query = String(option(c, "query") ?? "").trim();
    const limit = Math.min(10, Math.max(1, Number(option(c, "limit") ?? 5)));
    if (!query) return c.flags("EPHEMERAL").res("検索語を入力してください。");
    return c.resDefer(async () => {
      const library = await readLibrary(c.env.kv, scope.key);
      if (!library) return c.followup("先に `/register` で図書館を登録してください。");
      const results = await searchLibrary(library, query);
      const lines = results.slice(0, limit).map((item) => `**${library.label}** · [${item.title}](${item.url})`);
      if (!lines.length) return c.followup(`「${query}」に一致する結果が見つかりませんでした。\n検索リンク: [${library.label}](${buildSearchUrl(library, query)})`);
      const body = lines.join("\n");
      return c.followup(`🔎 「${query}」の検索結果\n${body.slice(0, 1850)}${body.length > 1850 ? "\n…（結果を一部省略）" : ""}`);
    });
  })
  .modal("provider-info", async (c) => {
    const scope = scopeFor(c.interaction);
    const userId = actorId(c.interaction);
    const pendingKey = pendingProviderKey(scope.key, userId);
    const pending = await c.env.kv.get<{ scope: string; channelId?: string; userId: string; url: string }>(pendingKey, { type: "json" });
    if (!pending) return c.flags("EPHEMERAL").res("この入力フォームは期限切れです。もう一度 `/register` を実行してください。");
    const details = String(option(c, "details") ?? "").trim();
    if (!details) return c.flags("EPHEMERAL").res("対応情報が空です。もう一度入力してください。");
    const notifyValue = String(option(c, "notify") ?? "").trim().toLowerCase();
    const notifyChannel = /^(yes|y|true|1|はい|通知|する)$/i.test(notifyValue);
    const feedback: ProviderFeedback = { ...pending, details, notifyChannel, createdAt: new Date().toISOString() };
    await c.env.kv.put(`${PROVIDER_FEEDBACK_PREFIX}${scope.key}:${Date.now()}`, JSON.stringify(feedback));
    await c.env.kv.delete(pendingKey);
    if (notifyChannel && pending.channelId) {
      try { await postChannelMessage(c.rest, pending.channelId, { content: `📝 <@${userId}> さんから対応図書館追加の情報提供を受け付けました。\n${pending.url}` }); } catch { /* channel may no longer be available */ }
    }
    return c.res(`対応図書館追加の情報を受け付けました。\n${notifyChannel ? "このチャンネルにも受付通知を送りました。" : "チャンネル通知は送信しませんでした。"}`);
  })
  .cron("0 * * * *", async (c) => processSubscriptions(c.env, c.rest, c.interaction.scheduledTime));

export default app;
