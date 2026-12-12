/**
 * Riot's LoL match payload is ~77 KB, and about half of it is the per-player
 * `challenges` block, which the app does not read. Only these challenge stats
 * are kept, because they are useful for role-aware (e.g. support) scoring.
 */
export const KEPT_CHALLENGE_KEYS = [
  "kda",
  "killParticipation",
  "damagePerMinute",
  "goldPerMinute",
  "teamDamagePercentage",
  "damageTakenOnTeamPercentage",
  "visionScorePerMinute",
  "controlWardsPlaced",
  "wardTakedowns",
  "soloKills",
  "effectiveHealAndShielding",
  "saveAllyFromDeath",
];

/** Participant fields dropped from stored matches (never read by the app). */
export const DROPPED_PARTICIPANT_KEYS = ["missions"];

export function slimLolMatchRaw(raw) {
  const participants = raw?.info?.participants;
  if (!Array.isArray(participants)) return raw;
  return {
    ...raw,
    info: {
      ...raw.info,
      participants: participants.map((participant) => {
        if (!participant || typeof participant !== "object") return participant;
        const next = { ...participant };
        for (const key of DROPPED_PARTICIPANT_KEYS) delete next[key];
        if (next.challenges && typeof next.challenges === "object") {
          const kept = {};
          for (const key of KEPT_CHALLENGE_KEYS) {
            if (key in next.challenges) kept[key] = next.challenges[key];
          }
          next.challenges = kept;
        }
        return next;
      }),
    },
  };
}
