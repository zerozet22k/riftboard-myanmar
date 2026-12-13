// One-time cleanup: shrink stored LoL matches the same way new ones are saved
// (src/lib/matchSlim.mjs). Dry run by default; pass --apply to write.
//   node scripts/slim-match-raw.mjs [--apply]
import dns from "node:dns";
import fs from "node:fs";
import { MongoClient } from "mongodb";
import { KEPT_CHALLENGE_KEYS, DROPPED_PARTICIPANT_KEYS } from "../src/lib/matchSlim.mjs";

const apply = process.argv.includes("--apply");
const envFile = fs.existsSync(".env.local") ? ".env.local" : ".env";
const env = Object.fromEntries(
  fs.readFileSync(envFile, "utf8").split(/\r?\n/)
    .map((line) => line.match(/^\s*([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].trim().replace(/^"|"$/g, "")])
);
const dnsServers = (process.env.MONGODB_DNS_SERVERS || env.MONGODB_DNS_SERVERS || "1.1.1.1,8.8.8.8")
  .split(",").map((server) => server.trim()).filter(Boolean);
if (dnsServers.length) dns.setServers(dnsServers);

const client = new MongoClient(env.MONGODB_URI);
await client.connect();
const db = client.db(env.MONGODB_DB || undefined);
const matches = db.collection("matches");
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

let participant = "$$p";
for (const key of DROPPED_PARTICIPANT_KEYS) participant = { $unsetField: { field: key, input: participant } };
const keptChallenges = Object.fromEntries(
  KEPT_CHALLENGE_KEYS.map((key) => [key, { $getField: { field: key, input: "$$p.challenges" } }])
);
const slimParticipant = {
  $cond: [
    { $eq: [{ $type: "$$p.challenges" }, "object"] },
    { $mergeObjects: [participant, { challenges: keptChallenges }] },
    participant,
  ],
};
const filter = {
  $or: [
    ...DROPPED_PARTICIPANT_KEYS.map((key) => ({ [`raw.info.participants.${key}`]: { $exists: true } })),
    { "raw.info.participants.challenges.abilityUses": { $exists: true } },
  ],
};

const before = (await db.stats()).dataSize;
const pending = await matches.countDocuments(filter);
console.log(`${pending} matches to slim; database data size ${mb(before)}.`);
if (!apply) {
  console.log("Dry run. Re-run with --apply to write.");
} else {
  const result = await matches.updateMany(filter, [
    {
      $set: {
        "raw.info.participants": {
          $map: { input: "$raw.info.participants", as: "p", in: slimParticipant },
        },
      },
    },
  ]);
  const after = (await db.stats()).dataSize;
  console.log(`Slimmed ${result.modifiedCount} matches; data size ${mb(before)} -> ${mb(after)}.`);
}
await client.close();
