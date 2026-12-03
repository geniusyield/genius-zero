import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { DEX_CONSTANTS, DEFAULT_MAINNET_TOKENS } from "../src/config/dex";
import { providerFetch } from "../src/services/provider";
import { createScriptLucid } from "./provider";

interface RewardSnapshotFile {
  datumHash: string;
  poolType: string;
  epochDate: string;
  gistUrl: string;
  rewards: Record<string, Record<string, number>>;
}

type ChainStep =
  | { kind: "withdraw"; pkh: string; info: string }
  | { kind: "topup"; gistUrl: string; info: string };

const GENS_UNIT = DEFAULT_MAINNET_TOKENS[1].unit; // no-dot hex

function hexToUtf8(hex: string): string {
  return Buffer.from(hex, "hex").toString("utf8");
}

function sortRewardsMap(
  raw: Record<string, Record<string, number>>
): Record<string, Record<string, number>> {
  const sorted: Record<string, Record<string, number>> = {};
  for (const pkh of Object.keys(raw).sort()) {
    const assets = raw[pkh];
    const sortedAssets: Record<string, number> = {};
    for (const unit of Object.keys(assets).sort()) {
      const val = assets[unit];
      if (typeof val === "number" && val > 0) {
        sortedAssets[unit] = val;
      }
    }
    if (Object.keys(sortedAssets).length > 0) {
      sorted[pkh] = sortedAssets;
    }
  }
  return sorted;
}

async function fetchJsonDatum(
  endpoint: Awaited<ReturnType<typeof createScriptLucid>>["endpoint"],
  datumHash: string
): Promise<any> {
  const res = await providerFetch(
    endpoint,
    `/scripts/datum/${datumHash}`,
    { method: "GET" },
    { timeoutMs: 20_000 }
  );
  if (!res.ok) {
    throw new Error(
      `Failed to fetch datum ${datumHash}: ${res.status} ${res.statusText}`
    );
  }
  return await res.json();
}

async function main() {
  console.log("========================================================================");
  console.log("  GENIUS ZERO: Update Mainnet Rewards Snapshots");
  console.log("========================================================================\n");

  const { lucid, endpoint } = await createScriptLucid("mainnet");
  console.log(`Connected via ${endpoint.label}`);

  const rewardsAddr = DEX_CONSTANTS.mainnet.rewardsAddr;
  const utxos = await lucid.utxosAt(rewardsAddr);
  const datumUtxos = utxos.filter((u) => Boolean(u.datumHash));

  console.log(`Found ${datumUtxos.length} active reward UTxO(s) with datum hashes.\n`);

  const targetFiles = [
    {
      prefix: "VAULT_STAKING",
      poolType: "Vault Staking",
      filePath: path.resolve(process.cwd(), "public/data/rewards-vault-staking.json"),
    },
    {
      prefix: "ACCELERATED_YIELD",
      poolType: "Accelerated Yield",
      filePath: path.resolve(process.cwd(), "public/data/rewards-accelerated-yield.json"),
    },
  ];

  const matchedPools = new Set<string>();

  for (const utxo of datumUtxos) {
    const topHash = utxo.datumHash!;
    const topJson = await fetchJsonDatum(endpoint, topHash);
    const topFields = topJson?.json_value?.fields;
    if (!Array.isArray(topFields) || !topFields[0]?.bytes) {
      console.warn(`Skipping UTxO ${utxo.txHash}#${utxo.outputIndex}: unrecognized datum structure.`);
      continue;
    }

    const topInfo = hexToUtf8(topFields[0].bytes);
    const target = targetFiles.find((t) => topInfo.startsWith(t.prefix));
    if (!target) {
      console.warn(`Skipping UTxO ${utxo.txHash}#${utxo.outputIndex}: unknown info prefix "${topInfo}"`);
      continue;
    }

    matchedPools.add(target.poolType);
    const isoMatch = topInfo.match(/^[^:]+:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)/);
    const existing: RewardSnapshotFile = JSON.parse(fs.readFileSync(target.filePath, "utf8"));
    const epochDate = isoMatch?.[1] || existing.epochDate;

    console.log(`Syncing ${target.poolType}:`);
    console.log(`  On-chain UTxO : ${utxo.txHash}#${utxo.outputIndex}`);
    console.log(`  Previous tip  : ${existing.datumHash}`);
    console.log(`  Live tip      : ${topHash}`);
    console.log(`  Live epochDate: ${epochDate}`);

    const stepsNewestFirst: ChainStep[] = [];
    let latestTopupGistUrl: string | undefined;
    let curHash: string | null = topHash;
    let depth = 0;

    while (curHash && curHash !== existing.datumHash && depth < 5000) {
      depth++;
      const dJson = curHash === topHash ? topJson : await fetchJsonDatum(endpoint, curHash);
      const dFields = dJson?.json_value?.fields;
      if (!Array.isArray(dFields) || dFields.length < 4) {
        throw new Error(`Malformed datum ${curHash} while walking ${target.poolType}`);
      }

      const info = dFields[0]?.bytes ? hexToUtf8(dFields[0].bytes) : "";
      const lastAction = dFields[3];

      if (lastAction?.constructor === 1 && lastAction?.fields?.[0]?.bytes) {
        stepsNewestFirst.push({
          kind: "withdraw",
          pkh: lastAction.fields[0].bytes.toLowerCase(),
          info,
        });
      } else if (lastAction?.constructor === 0 && lastAction?.fields?.[1]?.bytes) {
        const gistUrl = hexToUtf8(lastAction.fields[1].bytes);
        if (!gistUrl.startsWith("http")) {
          throw new Error(`Invalid topup gistUrl "${gistUrl}" in datum ${curHash}`);
        }
        if (!latestTopupGistUrl) {
          latestTopupGistUrl = gistUrl;
        }
        stepsNewestFirst.push({
          kind: "topup",
          gistUrl,
          info,
        });
      } else {
        throw new Error(`Unexpected lastAction constructor at datum ${curHash}`);
      }

      curHash = dFields[1]?.fields?.[0]?.bytes || null;
    }

    assert.strictEqual(
      curHash,
      existing.datumHash,
      `${target.poolType}: failed to reach snapshot checkpoint ${existing.datumHash} (stopped at ${curHash} after ${depth} hops)`
    );

    const stepsChronological = stepsNewestFirst.reverse();
    console.log(`  Replaying ${stepsChronological.length} step(s) since previous snapshot...`);

    const rewardMap: Record<string, Record<string, number>> = {};
    for (const [k, alloc] of Object.entries(existing.rewards || {})) {
      rewardMap[k.toLowerCase()] = { ...alloc };
    }

    for (const step of stepsChronological) {
      if (step.kind === "withdraw") {
        delete rewardMap[step.pkh];
      } else {
        const gRes = await fetch(step.gistUrl);
        if (!gRes.ok) {
          throw new Error(`Failed to fetch Gist ${step.gistUrl}: ${gRes.status}`);
        }
        const gJson = await gRes.json();
        if (!Array.isArray(gJson)) {
          throw new Error(`Gist ${step.gistUrl} did not return a JSON array`);
        }
        for (const entry of gJson) {
          if (!Array.isArray(entry) || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") {
            continue;
          }
          const pkh = entry[0].toLowerCase();
          if (!rewardMap[pkh]) {
            rewardMap[pkh] = {};
          }
          for (const [unit, rawAmt] of Object.entries(entry[1] as Record<string, number>)) {
            const amt = Number(rawAmt);
            if (amt > 0) {
              rewardMap[pkh][unit] = (rewardMap[pkh][unit] || 0) + amt;
            }
          }
        }
      }
    }

    const sortedRewards = sortRewardsMap(rewardMap);

    // Exact base-unit conservation verification against live on-chain UTxO
    let sumGens = 0n;
    let sumLovelace = 0n;
    for (const alloc of Object.values(sortedRewards)) {
      for (const [unit, amt] of Object.entries(alloc)) {
        const normalized = unit.replace(".", "");
        const bi = BigInt(Math.floor(amt));
        if (normalized === GENS_UNIT) {
          sumGens += bi;
        } else if (normalized === "lovelace") {
          sumLovelace += bi;
        }
      }
    }

    const onChainGens = utxo.assets[GENS_UNIT] || 0n;
    const onChainLovelace = utxo.assets.lovelace || 0n;

    console.log(`  Users count   : ${Object.keys(sortedRewards).length}`);
    console.log(`  Replayed GENS : ${sumGens} (on-chain: ${onChainGens}, diff: ${onChainGens - sumGens})`);
    console.log(`  Replayed ADA  : ${sumLovelace} lovelace (on-chain: ${onChainLovelace}, diff: ${onChainLovelace - sumLovelace})`);

    assert.strictEqual(
      onChainGens - sumGens,
      0n,
      `${target.poolType}: GENS conservation check failed (diff=${onChainGens - sumGens})`
    );
    assert.strictEqual(
      onChainLovelace - sumLovelace,
      0n,
      `${target.poolType}: lovelace conservation check failed (diff=${onChainLovelace - sumLovelace})`
    );

    const updatedSnapshot: RewardSnapshotFile = {
      datumHash: topHash,
      poolType: target.poolType,
      epochDate,
      gistUrl: latestTopupGistUrl || existing.gistUrl,
      rewards: sortedRewards,
    };

    fs.writeFileSync(target.filePath, JSON.stringify(updatedSnapshot), "utf8");
    console.log(`  ✔ Wrote ${path.relative(process.cwd(), target.filePath)}\n`);
  }

  for (const target of targetFiles) {
    assert.ok(
      matchedPools.has(target.poolType),
      `Did not find active on-chain UTxO for ${target.poolType}`
    );
  }

  console.log("✔ All rewards snapshots updated and verified against on-chain balances.");
}

main().catch((err) => {
  console.error("❌ Snapshot update failed:", err);
  process.exit(1);
});
