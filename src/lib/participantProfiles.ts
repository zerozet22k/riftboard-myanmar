import { buildOpggSummonerUrl } from "@/lib/opgg";
import {
  getAccountByPuuid,
  getLeagueEntriesByPuuid,
  getSummonerByPuuid,
} from "@/lib/riot";
import { ParticipantProfile, type ParticipantProfileDoc } from "@/models/participantProfile";
import { Player, type RankSnapshot } from "@/models/player";

const SOLO_QUEUE = "RANKED_SOLO_5x5";
const FLEX_QUEUE = "RANKED_FLEX_SR";

export const PARTICIPANT_PROFILE_STALE_MS = 24 * 60 * 60 * 1000;

export type MatchParticipantSeed = {
  puuid: string | null;
  isMe: boolean;
  riotId: string | null;
  summonerName: string | null;
  championId: number | null;
  champLevel?: number | null;
  teamId: number | null;
  teamPosition: string | null;
  win: boolean | null;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  cs: number | null;
  gold: number | null;
  damage?: number | null;
  visionScore?: number | null;
  wardsPlaced?: number | null;
  wardsKilled?: number | null;
  summonerSpells: number[];
  items: number[];
};

export type EnrichedMatchParticipant = MatchParticipantSeed & {
  gameName: string | null;
  tagLine: string | null;
  platform: string | null;
  profileIconId: number | null;
  summonerLevel: number | null;
  solo: RankSnapshot | null;
  flex: RankSnapshot | null;
  opggUrl: string | null;
  lastSeenAt: string | null;
  lastRankFetchAt: string | null;
  rankSource: "self" | "live" | "cache" | "none";
  rankStale: boolean;
  /** RiftBoard profile path when this participant is a tracked player. */
  riftboardPath: string | null;
};

type TrackedSelfProfile = {
  puuid: string;
  gameName: string;
  tagLine: string;
  platform: string;
  profileIconId?: number | null;
  summonerLevel?: number | null;
  solo?: RankSnapshot | null;
  flex?: RankSnapshot | null;
};

function safeDate(value: unknown) {
  const d = value instanceof Date ? value : new Date(String(value ?? ""));
  return Number.isNaN(d.getTime()) ? null : d;
}

function isoOrNull(value: unknown) {
  const d = safeDate(value);
  return d ? d.toISOString() : null;
}

function normalizePuuid(value: unknown) {
  return String(value ?? "").trim();
}

function splitRiotId(riotId: string | null) {
  const raw = String(riotId ?? "").trim();
  const hash = raw.lastIndexOf("#");
  if (hash <= 0) return { gameName: null, tagLine: null };

  const gameName = raw.slice(0, hash).trim();
  const tagLine = raw.slice(hash + 1).trim();
  return {
    gameName: gameName || null,
    tagLine: tagLine || null,
  };
}

function rankSnapshotFromEntries(
  entries: Array<{
    queueType: string;
    tier: string;
    rank: string;
    leaguePoints: number;
    wins: number;
    losses: number;
  }>,
  queueType: string,
  now: Date
): RankSnapshot {
  const found = entries.find((entry) => entry.queueType === queueType);
  if (!found) return { fetchedAt: now };

  return {
    tier: found.tier,
    division: found.rank,
    lp: found.leaguePoints,
    wins: found.wins,
    losses: found.losses,
    fetchedAt: now,
  };
}

function isSnapshotRanked(snapshot: RankSnapshot | null | undefined) {
  return !!snapshot?.tier;
}

function cacheIsStale(profile: ParticipantProfileDoc | null | undefined, now: Date) {
  const lastFetched = safeDate(profile?.lastRankFetchAt ?? profile?.solo?.fetchedAt ?? profile?.flex?.fetchedAt);
  if (!lastFetched) return true;
  return now.getTime() - lastFetched.getTime() > PARTICIPANT_PROFILE_STALE_MS;
}

function profileToOutput(
  seed: MatchParticipantSeed,
  profile: ParticipantProfileDoc | null | undefined,
  rankSource: EnrichedMatchParticipant["rankSource"],
  rankStale: boolean
): EnrichedMatchParticipant {
  const fallbackRiotId = splitRiotId(seed.riotId);
  const gameName = profile?.gameName ?? fallbackRiotId.gameName;
  const tagLine = profile?.tagLine ?? fallbackRiotId.tagLine;
  const platform = profile?.platform ?? null;

  const solo = profile?.solo && (isSnapshotRanked(profile.solo) || profile.solo.fetchedAt) ? profile.solo : null;
  const flex = profile?.flex && (isSnapshotRanked(profile.flex) || profile.flex.fetchedAt) ? profile.flex : null;

  return {
    ...seed,
    gameName,
    tagLine,
    platform,
    profileIconId: profile?.profileIconId ?? null,
    summonerLevel: profile?.summonerLevel ?? null,
    solo,
    flex,
    opggUrl: buildOpggSummonerUrl(platform, gameName, tagLine),
    lastSeenAt: isoOrNull(profile?.lastSeenAt),
    lastRankFetchAt: isoOrNull(profile?.lastRankFetchAt),
    rankSource,
    rankStale,
    riftboardPath:
      rankSource === "self" && gameName && tagLine
        ? `/p/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine.toLowerCase())}`
        : null,
  };
}

async function runWithConcurrency<TInput, TOutput>(
  items: TInput[],
  limit: number,
  work: (item: TInput) => Promise<TOutput>
) {
  const results: TOutput[] = new Array(items.length);
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const current = index++;
      results[current] = await work(items[current]);
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, limit) }, () => worker()));
  return results;
}

async function upsertParticipantProfile(
  puuid: string,
  updates: Partial<ParticipantProfileDoc>
) {
  const safeUpdates: Partial<ParticipantProfileDoc> = { ...updates };
  delete safeUpdates.puuid;
  await ParticipantProfile.updateOne(
    { puuid },
    {
      $set: safeUpdates,
      $setOnInsert: { puuid },
    },
    { upsert: true }
  );
}

async function fetchLiveParticipantProfile(
  puuid: string,
  platform: string,
  fallbackGameName: string | null,
  fallbackTagLine: string | null
) {
  const now = new Date();

  const [accountResult, summonerResult, entriesResult] = await Promise.allSettled([
    getAccountByPuuid(puuid),
    getSummonerByPuuid(platform, puuid),
    getLeagueEntriesByPuuid(platform, puuid),
  ]);

  const account =
    accountResult.status === "fulfilled"
      ? accountResult.value
      : { gameName: fallbackGameName ?? undefined, tagLine: fallbackTagLine ?? undefined };

  const summoner = summonerResult.status === "fulfilled" ? summonerResult.value : null;
  const entries = entriesResult.status === "fulfilled" ? entriesResult.value : [];

  const solo = rankSnapshotFromEntries(entries, SOLO_QUEUE, now);
  const flex = rankSnapshotFromEntries(entries, FLEX_QUEUE, now);

  const payload: ParticipantProfileDoc = {
    puuid,
    gameName: account.gameName ?? fallbackGameName ?? undefined,
    tagLine: account.tagLine ?? fallbackTagLine ?? undefined,
    platform,
    profileIconId: summoner?.profileIconId,
    summonerLevel: summoner?.summonerLevel,
    solo,
    flex,
    lastSeenAt: now,
    lastRankFetchAt: now,
  };

  await upsertParticipantProfile(puuid, payload);
  return payload;
}

// Puuids with a background rank refresh in flight on this instance, so repeat
// opens of the same match do not spend the Riot key twice.
const inFlightRankRefresh = new Set<string>();

/**
 * Refresh one participant's rank with a single Riot call (league entries).
 * The Riot ID comes from the match data, so account/summoner calls are skipped.
 */
async function refreshParticipantRank(
  puuid: string,
  platform: string,
  existing: ParticipantProfileDoc | null,
  fallbackGameName: string | null,
  fallbackTagLine: string | null
): Promise<ParticipantProfileDoc> {
  const now = new Date();
  const entries = await getLeagueEntriesByPuuid(platform, puuid);
  const updates: Partial<ParticipantProfileDoc> = {
    gameName: fallbackGameName ?? existing?.gameName ?? undefined,
    tagLine: fallbackTagLine ?? existing?.tagLine ?? undefined,
    platform,
    solo: rankSnapshotFromEntries(entries, SOLO_QUEUE, now),
    flex: rankSnapshotFromEntries(entries, FLEX_QUEUE, now),
    lastSeenAt: now,
    lastRankFetchAt: now,
  };
  await upsertParticipantProfile(puuid, updates);
  return { ...(existing ?? {}), ...updates, puuid } as ParticipantProfileDoc;
}

function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  if (ms <= 0) return Promise.resolve(null);
  return Promise.race([
    promise.then((value) => value, () => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

// Total time a match-detail request may wait for first-time rank lookups.
const FIRST_VIEW_RANK_BUDGET_MS = 3000;

function toTrackedProfile(player: {
  puuid?: string | null;
  gameName?: string | null;
  tagLine?: string | null;
  platform?: string | null;
  profileIconId?: number | null;
  summonerLevel?: number | null;
  solo?: RankSnapshot | null;
  flex?: RankSnapshot | null;
}): TrackedSelfProfile {
  return {
    puuid: String(player.puuid ?? ""),
    gameName: String(player.gameName ?? ""),
    tagLine: String(player.tagLine ?? ""),
    platform: String(player.platform ?? ""),
    profileIconId: player.profileIconId ?? null,
    summonerLevel: player.summonerLevel ?? null,
    solo: player.solo ?? null,
    flex: player.flex ?? null,
  };
}

export async function enrichMatchParticipants(params: {
  participants: MatchParticipantSeed[];
  platform: string | null;
  trackedSelf?: TrackedSelfProfile | null;
  cacheOnly?: boolean;
  /** cacheOnly: run stale-rank refreshes after the response (e.g. next/server `after`). */
  scheduleStaleRefresh?: (task: () => Promise<void>) => void;
}) {
  const { participants, platform, trackedSelf, cacheOnly = false, scheduleStaleRefresh } = params;
  const staleRefreshes: Array<() => Promise<void>> = [];
  const firstViewDeadline = Date.now() + FIRST_VIEW_RANK_BUDGET_MS;
  const now = new Date();
  const puuids = Array.from(
    new Set(participants.map((participant) => normalizePuuid(participant.puuid)).filter(Boolean))
  );

  const [existingProfiles, trackedPlayers] = await Promise.all([
    ParticipantProfile.find({ puuid: { $in: puuids } }).lean(),
    // Tracked players already have ranks kept fresh by the refresh runners:
    // use them for free instead of an empty cache or a Riot call.
    Player.find(
      { puuid: { $in: puuids } },
      { puuid: 1, gameName: 1, tagLine: 1, platform: 1, profileIconId: 1, summonerLevel: 1, solo: 1, flex: 1 }
    ).lean(),
  ]);
  const profileMap = new Map(existingProfiles.map((profile) => [profile.puuid, profile]));
  const trackedMap = new Map(
    trackedPlayers
      .filter((player) => player.puuid)
      .map((player) => [String(player.puuid), player])
  );

  const results = await runWithConcurrency(participants, 2, async (participant) => {
    const puuid = normalizePuuid(participant.puuid);
    const existing = puuid ? profileMap.get(puuid) ?? null : null;
    const fallbackRiotId = splitRiotId(participant.riotId);

    if (!puuid) {
      return profileToOutput(participant, null, "none", true);
    }

    const tracked =
      trackedSelf && puuid === normalizePuuid(trackedSelf.puuid)
        ? trackedSelf
        : trackedMap.get(puuid)
          ? toTrackedProfile(trackedMap.get(puuid)!)
          : null;
    if (tracked) {
      const trackedSelf = tracked;
      const selfProfile: ParticipantProfileDoc = {
        puuid,
        gameName: trackedSelf.gameName,
        tagLine: trackedSelf.tagLine,
        platform: trackedSelf.platform,
        profileIconId: trackedSelf.profileIconId ?? undefined,
        summonerLevel: trackedSelf.summonerLevel ?? undefined,
        solo: trackedSelf.solo ?? { fetchedAt: now },
        flex: trackedSelf.flex ?? { fetchedAt: now },
        lastSeenAt: now,
        lastRankFetchAt: safeDate(
          trackedSelf.solo?.fetchedAt ?? trackedSelf.flex?.fetchedAt ?? now
        ) ?? now,
      };

      if (!cacheOnly) {
        await upsertParticipantProfile(puuid, selfProfile);
      }
      return profileToOutput(participant, selfProfile, "self", false);
    }

    if (cacheOnly) {
      if (
        platform &&
        scheduleStaleRefresh &&
        (!existing || cacheIsStale(existing, now)) &&
        !inFlightRankRefresh.has(puuid)
      ) {
        inFlightRankRefresh.add(puuid);
        const pending = refreshParticipantRank(
          puuid,
          platform,
          existing,
          fallbackRiotId.gameName,
          fallbackRiotId.tagLine
        ).finally(() => inFlightRankRefresh.delete(puuid));
        pending.catch(() => undefined);
        // Let the response wait briefly only for players we have never seen;
        // stale-but-cached ranks show now and refresh after the response.
        if (!existing) {
          const fresh = await settleWithin(pending, firstViewDeadline - Date.now());
          if (fresh) return profileToOutput(participant, fresh, "live", false);
        }
        staleRefreshes.push(() => pending.then(() => undefined, () => undefined));
      }
      return existing
        ? profileToOutput(participant, existing, "cache", cacheIsStale(existing, now))
        : profileToOutput(participant, null, "none", true);
    }

    if (!platform) {
      if (existing) {
        await upsertParticipantProfile(puuid, { lastSeenAt: now });
        return profileToOutput(participant, { ...existing, lastSeenAt: now }, "cache", true);
      }
      return profileToOutput(participant, null, "none", true);
    }

    const needsLiveRefresh =
      !existing ||
      existing.platform !== platform ||
      cacheIsStale(existing, now) ||
      !existing.gameName ||
      !existing.tagLine;

    if (needsLiveRefresh) {
      try {
        const liveProfile = await fetchLiveParticipantProfile(
          puuid,
          platform,
          fallbackRiotId.gameName,
          fallbackRiotId.tagLine
        );
        return profileToOutput(participant, liveProfile, "live", false);
      } catch {
        if (existing) {
          const fallbackProfile = { ...existing, lastSeenAt: now };
          await upsertParticipantProfile(puuid, { lastSeenAt: now });
          return profileToOutput(participant, fallbackProfile, "cache", true);
        }
      }
    }

    if (existing) {
      const cachedProfile = { ...existing, lastSeenAt: now };
      await upsertParticipantProfile(puuid, { lastSeenAt: now });
      return profileToOutput(participant, cachedProfile, "cache", cacheIsStale(existing, now));
    }

    const seededProfile: ParticipantProfileDoc = {
      puuid,
      gameName: fallbackRiotId.gameName ?? undefined,
      tagLine: fallbackRiotId.tagLine ?? undefined,
      platform,
      lastSeenAt: now,
    };
    await upsertParticipantProfile(puuid, seededProfile);
    return profileToOutput(participant, seededProfile, "none", true);
  });

  if (staleRefreshes.length > 0 && scheduleStaleRefresh) {
    scheduleStaleRefresh(async () => {
      await runWithConcurrency(staleRefreshes, 2, (task) => task());
    });
  }
  return results;
}
