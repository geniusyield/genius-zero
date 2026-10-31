import {
  LucidEvolution,
  UTxO,
  Data,
  Constr,
  CML,
  getAddressDetails,
  credentialToRewardAddress,
  credentialToAddress,
} from "@lucid-evolution/lucid";
import { NetworkType, FetchProgress } from "../types";
import { DEX_CONSTANTS } from "../config/dex";
import { getOrFetchDatum, getOrFetchTx } from "./cache";

// Pinned PlutusV1 Staking Validator Script from Genius Yield Core
export const STAKING_VALIDATOR = {
  type: "PlutusV1" as const,
  script:
    "5901bf5901bc0100003232323232323232323232322223232323232323253330123015300f0021533301200314985854ccc04800c4c8c94ccc0514ccc050cc034c058008c0580044cc034c058c04c004c058c04c0085280a4c2c60286ea8c054c044c050dd500418099baa30163300e30163300e3374a9001198071ba8375a602800297ae03300e300d4a297ae03300e30163300e3374a900225eb80cc038c03528a5eb812f5c02c60240026ea8c048c03cc03cc044dd5004198011198010010009bac3011300e300d301037540084600446600400400244a666aae7c0045280a99980799baf301100100314a226004601c0026ea4dd7180718069baa004300d300c3754002446464646464646464a666022a66602266e200080045288a99980899b8700200113232533301330160041337106eb4c054008dd6980a8008a503013004301200414a0294454ccc044cdd78030028999808980598099808004180598099808003a5114a0601a00460180046ea8008dd50011807001180680118059baa002300a37540044601460086ea80048cdd2999803000a4004900025eb815d02ab9d23002300230023002300230020015744ae6955cf2ba1370e90011ba5480001",
};

export interface StakingVault {
  utxoRef: {
    txHash: string;
    outputIndex: number;
  };
  ownerPkh: string;
  ownerStakePkh?: string;
  ownerAddress?: string;
  project: string; // "GENS" | "GENSX" | "EMP" | "NMKR" | "NTX" | "tGENS" | "NFT" | other
  stakedTokenUnit: string;
  stakedAmount: bigint;
  depositLovelace: bigint;
  lockedUntilMs?: number;
  isUnlocked: boolean;
  isUserOwned: boolean;
  rawDatumHex?: string;
  attachedNfts?: string[];
  isNftOnly?: boolean;
}

let staticStakingDatumsCache: Record<string, string> | null = null;
let staticStakingDatumsPromise: Promise<Record<string, string>> | null = null;

export async function loadStaticStakingDatums(): Promise<Record<string, string>> {
  if (staticStakingDatumsCache) return staticStakingDatumsCache;
  if (staticStakingDatumsPromise) return staticStakingDatumsPromise;
  staticStakingDatumsPromise = (async () => {
    try {
      const res = await fetch("/data/staking-datums.json");
      if (!res.ok) return {};
      const data = await res.json();
      if (data && typeof data === "object") {
        staticStakingDatumsCache = data as Record<string, string>;
        return staticStakingDatumsCache;
      }
    } catch (err) {
      console.warn("Could not load /data/staking-datums.json:", err);
    }
    return {};
  })();
  return staticStakingDatumsPromise;
}

interface ParsedStakingDatumInfo {
  ownerPkh: string;
  ownerStakePkh?: string;
  ownerAddress?: string;
  lockedUntilMs?: number;
}

const parsedDatumMemo = new Map<string, ParsedStakingDatumInfo>();

const rawAddressUtxosCache = new Map<string, { timestamp: number; utxos: any[] }>();
const RAW_UTXOS_CACHE_TTL_MS = 20_000;

export function invalidateStakingUtxosCache(): void {
  rawAddressUtxosCache.clear();
}

function decodeAssetNameLabel(unit: string): string {
  if (!unit || unit === "lovelace" || unit.length <= 56) return unit;
  let hex = unit.slice(56);
  // Strip CIP-68 (0014df10 / 000de140 / 000643b0) prefix if present
  if (/^00[0-9a-fA-F]{6}/.test(hex) && hex.length > 8) {
    hex = hex.slice(8);
  }
  try {
    let out = "";
    for (let i = 0; i < hex.length; i += 2) {
      const code = parseInt(hex.slice(i, i + 2), 16);
      if (code >= 32 && code <= 126) {
        out += String.fromCharCode(code);
      }
    }
    return out.trim() || `${unit.slice(0, 8)}...`;
  } catch {
    return `${unit.slice(0, 8)}...`;
  }
}

function resolveVaultAssets(
  nonAda: { unit: string; quantity: bigint }[],
  depositLovelace: bigint,
  constants: typeof DEX_CONSTANTS["mainnet"],
  network: NetworkType
): {
  project: string;
  stakedTokenUnit: string;
  stakedAmount: bigint;
  attachedNfts?: string[];
  isNftOnly?: boolean;
} {
  if (nonAda.length === 0) {
    return {
      project: network === "mainnet" ? "ADA" : "tADA",
      stakedTokenUnit: "lovelace",
      stakedAmount: depositLovelace,
    };
  }

  const classifyFungibleProject = (unit: string): string | null => {
    if (unit.includes("47454e5358") || unit.startsWith(constants.gensxVaultNftPolicy)) {
      return "GENSX";
    }
    if (unit.includes("47454e53") || unit.startsWith(constants.gensVaultNftPolicy)) {
      return network === "mainnet" ? "GENS" : "tGENS";
    }
    if (unit.startsWith("6c8642400e8437f737eb86df0fc8a8437c760f48592b1ba8f5767e81")) {
      return "EMP";
    }
    if (unit.startsWith("5dac8536653edc12f6f5e1045d8164b9f59998d3bdc300fc92843489")) {
      return "NMKR";
    }
    if (unit.startsWith("edfd7a1d77bcb8b884c474bdc92a16002d1fb720e454fa6e99344479")) {
      return "NTX";
    }
    return null;
  };

  // 1. Prefer known fungible staking project token (GENS, GENSX, EMP, NMKR, NTX),
  // otherwise pick the asset with the largest quantity so APY booster NFTs (quantity = 1)
  // never mask the staked principal.
  let primaryIdx = nonAda.findIndex((a) => classifyFungibleProject(a.unit) !== null);
  if (primaryIdx === -1) {
    primaryIdx = 0;
    for (let i = 1; i < nonAda.length; i++) {
      if (nonAda[i].quantity > nonAda[primaryIdx].quantity) {
        primaryIdx = i;
      }
    }
  }

  const primary = nonAda[primaryIdx];
  const knownProject = classifyFungibleProject(primary.unit);

  if (!knownProject && primary.quantity <= 10n) {
    const nftNames = nonAda.map((a) => decodeAssetNameLabel(a.unit));
    const totalNfts = nonAda.reduce((acc, a) => acc + a.quantity, 0n);
    return {
      project: "NFT",
      stakedTokenUnit: primary.unit,
      stakedAmount: totalNfts,
      attachedNfts: nftNames,
      isNftOnly: true,
    };
  }

  const otherAssets = nonAda.filter((_, idx) => idx !== primaryIdx);
  const attachedNfts =
    otherAssets.length > 0
      ? otherAssets.map((a) => decodeAssetNameLabel(a.unit))
      : undefined;

  return {
    project: knownProject || decodeAssetNameLabel(primary.unit) || "Custom",
    stakedTokenUnit: primary.unit,
    stakedAmount: primary.quantity,
    attachedNfts,
  };
}

/**
 * Extracts the stake credential hash (stakePkh) from the staking datum fields if present.
 */
export function extractStakePkhFromDatum(datum: any): string | undefined {
  try {
    if (!datum || typeof datum !== "object" || !Array.isArray(datum.fields)) {
      return undefined;
    }
    const addrField = datum.fields[1];
    if (addrField && typeof addrField === "object" && Array.isArray(addrField.fields)) {
      const maybeStake = addrField.fields[1];
      if (maybeStake && maybeStake.index === 0 && Array.isArray(maybeStake.fields)) {
        const stakingHash = maybeStake.fields[0];
        if (stakingHash && stakingHash.index === 0 && Array.isArray(stakingHash.fields)) {
          const cred = stakingHash.fields[0];
          if (cred && cred.index === 0 && Array.isArray(cred.fields)) {
            const h = cred.fields[0];
            if (typeof h === "string") return h.toLowerCase();
          } else if (typeof cred === "string") {
            return cred.toLowerCase();
          }
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extracts the full Bech32 owner address from the staking datum fields if present.
 */
export function extractOwnerAddressFromDatum(
  datum: any,
  network: NetworkType
): string | undefined {
  try {
    if (!datum || typeof datum !== "object" || !Array.isArray(datum.fields)) {
      return undefined;
    }
    const ownerPkh = String(datum.fields[0]).toLowerCase();
    if (!ownerPkh) return undefined;

    const net = network === "mainnet" ? "Mainnet" : "Preprod";
    const stakePkh = extractStakePkhFromDatum(datum);

    return credentialToAddress(
      net,
      { type: "Key", hash: ownerPkh },
      stakePkh ? { type: "Key", hash: stakePkh } : undefined
    );
  } catch {
    return undefined;
  }
}

function decodeStakingDatumHex(datumHex: string, network: NetworkType): ParsedStakingDatumInfo | null {
  const memoKey = `${network}:${datumHex}`;
  const cached = parsedDatumMemo.get(memoKey);
  if (cached) return cached;
  try {
    const datum = Data.from(datumHex) as any;
    if (datum && typeof datum === "object" && "fields" in datum && Array.isArray(datum.fields)) {
      const ownerPkh = String(datum.fields[0] || "").toLowerCase();
      const ownerStakePkh = extractStakePkhFromDatum(datum);
      const ownerAddress = extractOwnerAddressFromDatum(datum, network);
      let lockedUntilMs: number | undefined;
      const lockField = datum.fields[2];
      if (lockField && typeof lockField === "object" && "index" in lockField && lockField.index === 0) {
        const timeVal = lockField.fields?.[0];
        if (timeVal !== undefined) {
          lockedUntilMs = Number(timeVal);
        }
      }
      const parsed: ParsedStakingDatumInfo = {
        ownerPkh,
        ownerStakePkh,
        ownerAddress,
        lockedUntilMs,
      };
      parsedDatumMemo.set(memoKey, parsed);
      return parsed;
    }
  } catch {}
  return null;
}

/**
 * Concurrency runner for processing multiple items without exceeding rate limits.
 */
export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  onProgress?: (current: number, total: number) => void,
  shouldAbort?: () => boolean
): Promise<R[]> {
  const results: R[] = [];
  let currentIndex = 0;
  let completedCount = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (currentIndex < items.length) {
      if (shouldAbort && shouldAbort()) break;
      const idx = currentIndex++;
      try {
        const res = await fn(items[idx], idx);
        results[idx] = res;
      } catch (err) {
        // Handled in caller's fn
      }
      completedCount++;
      onProgress?.(completedCount, items.length);
    }
  });

  await Promise.all(workers);
  return results.filter((r) => r !== undefined);
}

/**
 * Constructs a Plutus-compliant StakeDatum for Genius Yield staking script.
 */
export function makeStakeDatum(
  ownerPkh: string,
  lockUntilMs?: number | null,
  stakePkh?: string | null
): Constr<any> {
  const ownerKey = ownerPkh;
  const stakeCredField = stakePkh
    ? new Constr(0, [new Constr(0, [new Constr(0, [stakePkh])])])
    : new Constr(1, []); // Enterprise address (no staking credential)
  const ownerAddr = new Constr(0, [
    new Constr(0, [ownerPkh]),
    stakeCredField,
  ]);
  const lockedUntil = lockUntilMs
    ? new Constr(0, [BigInt(lockUntilMs)])
    : new Constr(1, []); // Constr 1 = Nothing

  return new Constr(0, [ownerKey, ownerAddr, lockedUntil]);
}

/**
 * Parses a single staking UTxO into a StakingVault model.
 */
async function parseStakingUtxo(
  lucid: LucidEvolution,
  utxo: UTxO,
  constants: typeof DEX_CONSTANTS["mainnet"],
  network: NetworkType,
  isUserOwned: boolean,
  staticDatums?: Record<string, string>
): Promise<StakingVault | null> {
  try {
    const nonAdaAssets = Object.entries(utxo.assets)
      .filter(([unit]) => unit !== "lovelace")
      .map(([unit, quantity]) => ({ unit, quantity }));
    const {
      project,
      stakedTokenUnit,
      stakedAmount,
      attachedNfts,
      isNftOnly,
    } = resolveVaultAssets(nonAdaAssets, utxo.assets.lovelace || 0n, constants, network);

    let ownerPkh = "";
    let ownerStakePkh: string | undefined;
    let ownerAddress: string | undefined;
    let lockedUntilMs: number | undefined;
    let rawDatumHex: string | undefined;

    try {
      let datumHex =
        utxo.datum ||
        (utxo.datumHash && staticDatums ? staticDatums[utxo.datumHash] : undefined);
      if (!datumHex && utxo.datumHash) {
        datumHex = await getOrFetchDatum(utxo.datumHash, async () => {
          return await lucid.config().provider.getDatum(utxo.datumHash!);
        });
      }

      if (datumHex) {
        rawDatumHex = datumHex;
        const parsed = decodeStakingDatumHex(datumHex, network);
        if (parsed) {
          ownerPkh = parsed.ownerPkh;
          ownerStakePkh = parsed.ownerStakePkh;
          ownerAddress = parsed.ownerAddress;
          lockedUntilMs = parsed.lockedUntilMs;
        }
      }
    } catch {
      // Datum resolution fallback
    }

    const isUnlocked = !lockedUntilMs || Date.now() >= lockedUntilMs;

    return {
      utxoRef: {
        txHash: utxo.txHash,
        outputIndex: utxo.outputIndex,
      },
      ownerPkh,
      ownerStakePkh,
      ownerAddress,
      project,
      stakedTokenUnit,
      stakedAmount,
      depositLovelace: utxo.assets.lovelace,
      lockedUntilMs,
      isUnlocked,
      isUserOwned,
      rawDatumHex,
      attachedNfts,
      isNftOnly,
    };
  } catch {
    return null;
  }
}

async function fetchBlockfrostPageWithRetry(
  url: string,
  blockfrostApiKey: string,
  maxRetries: number = 3
): Promise<any[]> {
  let lastError: any = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { project_id: blockfrostApiKey },
      });
      if (res.status === 404) {
        return [];
      }
      if (res.status === 429 || res.status >= 500) {
        await new Promise((r) => setTimeout(r, 450 * attempt));
        continue;
      }
      if (!res.ok) {
        return [];
      }
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 450 * attempt));
      }
    }
  }
  if (lastError) {
    console.warn("Blockfrost page fetch failed after retries:", url, lastError);
  }
  return [];
}

/**
 * Fast parallel batch fetch of all UTxOs at an address from Blockfrost.
 * 3,600 UTxOs take only ~1.5s total across 37 requests.
 */
export async function fetchAllAddressUtxos(
  blockfrostUrl: string,
  blockfrostApiKey: string,
  address: string,
  onProgress?: (progress: FetchProgress) => void,
  abortSignal?: { aborted: boolean },
  forceRefresh?: boolean
): Promise<any[]> {
  const cacheKey = `${blockfrostUrl}:${address}`;
  const cached = rawAddressUtxosCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.timestamp < RAW_UTXOS_CACHE_TTL_MS && cached.utxos.length > 0) {
    onProgress?.({
      current: cached.utxos.length,
      total: cached.utxos.length,
      stage: `Discovered ${cached.utxos.length.toLocaleString()} on-chain vaults...`,
      itemType: "Vaults",
    });
    return cached.utxos;
  }

  const allUtxos: any[] = [];
  const countPerPage = 100;
  let page = 1;
  const batchSize = 4; // 4 parallel requests = 400 UTxOs per batch

  while (true) {
    if (abortSignal?.aborted) break;

    const pageNumbers: number[] = [];
    for (let i = 0; i < batchSize; i++) {
      pageNumbers.push(page + i);
    }

    try {
      const pagePromises = pageNumbers.map((p) =>
        fetchBlockfrostPageWithRetry(
          `${blockfrostUrl}/addresses/${address}/utxos?count=${countPerPage}&page=${p}`,
          blockfrostApiKey
        )
      );

      const batchResults = await Promise.all(pagePromises);

      let foundEnd = false;
      for (const results of batchResults) {
        if (!Array.isArray(results) || results.length === 0) {
          foundEnd = true;
          break;
        }
        allUtxos.push(...results);
        if (results.length < countPerPage) {
          foundEnd = true;
          break;
        }
      }

      onProgress?.({
        current: allUtxos.length,
        total: Math.max(allUtxos.length, 3600),
        stage: `Discovered ${allUtxos.length.toLocaleString()} on-chain vaults...`,
        itemType: "Vaults",
      });

      if (foundEnd || abortSignal?.aborted) {
        break;
      }

      page += batchSize;
    } catch (err) {
      console.warn("Error fetching batch pages for address:", address, err);
      break;
    }
  }

  if (!abortSignal?.aborted && allUtxos.length > 0) {
    rawAddressUtxosCache.set(cacheKey, {
      timestamp: Date.now(),
      utxos: allUtxos,
    });
  }

  return allUtxos;
}

/**
 * Parses raw Blockfrost UTxO JSON into a StakingVault model in memory in ~1 microsecond.
 * Resolves known datums from staticStakingDatums with 0 network calls.
 */
export function parseRawBlockfrostUtxo(
  raw: any,
  constants: typeof DEX_CONSTANTS["mainnet"],
  network: NetworkType,
  isUserOwned: boolean,
  staticDatums?: Record<string, string>
): StakingVault {
  const amountList: { unit: string; quantity: string }[] = raw.amount || [];
  const adaItem = amountList.find((a) => a.unit === "lovelace");
  const depositLovelace = adaItem ? BigInt(adaItem.quantity || "0") : 0n;
  const nonAda = amountList
    .filter((a) => a.unit !== "lovelace")
    .map((a) => ({ unit: a.unit, quantity: BigInt(a.quantity || "0") }));

  const {
    project,
    stakedTokenUnit,
    stakedAmount,
    attachedNfts,
    isNftOnly,
  } = resolveVaultAssets(nonAda, depositLovelace, constants, network);

  let ownerPkh = "";
  let ownerStakePkh: string | undefined;
  let ownerAddress: string | undefined;
  let lockedUntilMs: number | undefined;
  const rawDatumHex: string | undefined =
    raw.inline_datum ||
    (raw.data_hash && staticDatums ? staticDatums[raw.data_hash] : undefined) ||
    undefined;

  if (rawDatumHex) {
    const parsed = decodeStakingDatumHex(rawDatumHex, network);
    if (parsed) {
      ownerPkh = parsed.ownerPkh;
      ownerStakePkh = parsed.ownerStakePkh;
      ownerAddress = parsed.ownerAddress;
      lockedUntilMs = parsed.lockedUntilMs;
    }
  }

  const isUnlocked = !lockedUntilMs || Date.now() >= lockedUntilMs;

  return {
    utxoRef: {
      txHash: raw.tx_hash,
      outputIndex: raw.output_index,
    },
    ownerPkh,
    ownerStakePkh,
    ownerAddress,
    project,
    stakedTokenUnit,
    stakedAmount,
    depositLovelace,
    lockedUntilMs,
    isUnlocked,
    isUserOwned,
    rawDatumHex,
    attachedNfts,
    isNftOnly,
  };
}

/**
 * Queries all on-chain staking vaults and identifies those belonging to the user.
 * 
 * - Discovers ALL on-chain vaults (3,600+) in ~1.5s via parallel batching.
 * - Extracts project and amounts immediately with 0 extra datum requests.
 * - Accurately matches user's vaults via wallet address history and PKHs.
 * - Automatically resolves and caches datums for the user's vaults for 1-click unstaking.
 */
export async function fetchUserStakingVaults(
  lucid: LucidEvolution,
  network: NetworkType,
  walletTokenUnits: string[],
  userPkhs: string[] = [],
  userAddresses: string[] = [],
  blockfrostApiKey?: string,
  onProgress?: (progress: FetchProgress) => void,
  options?: {
    forceFullScan?: boolean;
    forceRefresh?: boolean;
    abortSignal?: { aborted: boolean };
    rewardAddress?: string | null;
    spentRefs?: Set<string>;
  }
): Promise<StakingVault[]> {
  const constants = DEX_CONSTANTS[network];
  const stakingAddr = constants.stakingAddr;
  const vaults: StakingVault[] = [];
  const processedOutRefs = new Set<string>();
  const normalizedUserPkhs = new Set(userPkhs.map((p) => p.toLowerCase()));
  const userStakePkhs = new Set<string>();

  if (options?.rewardAddress) {
    try {
      const rDetails = getAddressDetails(options.rewardAddress);
      if (rDetails.stakeCredential?.hash) {
        userStakePkhs.add(rDetails.stakeCredential.hash.toLowerCase());
      }
    } catch {}
  }

  for (const uAddr of userAddresses) {
    if (!uAddr) continue;
    try {
      const details = getAddressDetails(uAddr);
      if (details.paymentCredential?.type === "Key" && details.paymentCredential.hash) {
        normalizedUserPkhs.add(details.paymentCredential.hash.toLowerCase());
      }
      if (details.stakeCredential?.hash) {
        userStakePkhs.add(details.stakeCredential.hash.toLowerCase());
      }
    } catch {}
  }

  const staticDatums = await loadStaticStakingDatums();

  // 1. DISCOVER ALL ON-CHAIN VAULTS AT STAKING SCRIPT FIRST
  let rawUtxos: any[] = [];
  const userCandidateRefs = new Set<string>();
  const rawUtxoByRef = new Map<string, any>();
  const rawUtxosByTxHash = new Map<string, any[]>();
  const scriptTxHashes = new Set<string>();

  if (blockfrostApiKey) {
    rawUtxos = await fetchAllAddressUtxos(
      constants.blockfrostUrl,
      blockfrostApiKey,
      stakingAddr,
      onProgress,
      options?.abortSignal,
      options?.forceRefresh
    );

    for (const raw of rawUtxos) {
      const refKey = `${raw.tx_hash}#${raw.output_index}`;
      if (options?.spentRefs?.has(refKey)) continue;
      scriptTxHashes.add(raw.tx_hash);
      rawUtxoByRef.set(refKey, raw);
      const list = rawUtxosByTxHash.get(raw.tx_hash) || [];
      list.push(raw);
      rawUtxosByTxHash.set(raw.tx_hash, list);
    }

    // Count how many on-chain UTxOs do NOT have their datum pre-resolved in staticDatums or inline_datum
    const unresolvedRawCount = rawUtxos.filter(
      (r) =>
        !options?.spentRefs?.has(`${r.tx_hash}#${r.output_index}`) &&
        !r.inline_datum &&
        r.data_hash &&
        !staticDatums[r.data_hash]
    ).length;

    // 2. ONLY SCAN ACCOUNT ADDRESSES / WALLET TX HISTORY IF THERE ARE > 50 UNRESOLVED VAULT DATUMS
    // On Mainnet, all 3,547 staking datums are pre-resolved in /data/staking-datums.json (unresolvedRawCount === 0),
    // so every vault's ownerPkh and ownerStakePkh are already known in memory with 0 extra Blockfrost requests!
    const hasConnectedWallet = normalizedUserPkhs.size > 0 || userStakePkhs.size > 0 || userAddresses.length > 0;
    if (hasConnectedWallet && unresolvedRawCount > 50) {
      let stakeAddress = options?.rewardAddress;
      if (!stakeAddress && userAddresses.length > 0) {
        for (const uAddr of userAddresses) {
          try {
            const details = getAddressDetails(uAddr);
            if (details.stakeCredential) {
              const net = network === "mainnet" ? "Mainnet" : "Preprod";
              stakeAddress = credentialToRewardAddress(net, details.stakeCredential);
              break;
            }
          } catch {}
        }
      }

      const accountKeyAddrs = new Set<string>();
      if (stakeAddress) {
        try {
          let accPage = 1;
          while (accPage <= 5) {
            const accAddrs: { address: string }[] = await fetchBlockfrostPageWithRetry(
              `${constants.blockfrostUrl}/accounts/${stakeAddress}/addresses?count=100&page=${accPage}`,
              blockfrostApiKey
            );
            if (!Array.isArray(accAddrs) || accAddrs.length === 0) break;

            for (const item of accAddrs) {
              if (!item.address) continue;
              try {
                const details = getAddressDetails(item.address);
                if (details.paymentCredential?.type === "Key" && details.paymentCredential.hash) {
                  normalizedUserPkhs.add(details.paymentCredential.hash.toLowerCase());
                  accountKeyAddrs.add(item.address);
                }
              } catch {}
            }

            if (accAddrs.length < 100) break;
            accPage++;
          }
        } catch (err) {
          console.warn("Could not query account addresses from Blockfrost:", err);
        }
      }

      const addressesToScan: string[] = [];
      const seenAddrs = new Set<string>();

      for (let i = 0; i < userAddresses.length; i++) {
        const addr = userAddresses[i];
        if (!addr || seenAddrs.has(addr)) continue;
        try {
          const details = getAddressDetails(addr);
          if (details.paymentCredential?.type !== "Key") continue;
          if (details.paymentCredential.hash) {
            normalizedUserPkhs.add(details.paymentCredential.hash.toLowerCase());
          }
          if (accountKeyAddrs.size > 0 && !accountKeyAddrs.has(addr)) {
            continue;
          }
          seenAddrs.add(addr);
          addressesToScan.push(addr);
        } catch {}
      }

      for (const addr of accountKeyAddrs) {
        if (!seenAddrs.has(addr)) {
          seenAddrs.add(addr);
          addressesToScan.push(addr);
        }
      }

      if (addressesToScan.length === 0 && userAddresses.length > 0 && userAddresses[0]) {
        addressesToScan.push(userAddresses[0]);
      }

      const fetchAddrTxPage = async (addr: string, pageNum: number): Promise<{ tx_hash: string }[]> => {
        const url = `${constants.blockfrostUrl}/addresses/${addr}/transactions?count=100&page=${pageNum}&order=desc`;
        return await fetchBlockfrostPageWithRetry(url, blockfrostApiKey);
      };

      if (addressesToScan.length > 0) {
        onProgress?.({
          current: 0,
          total: addressesToScan.length,
          stage: `Scanning wallet history across ${addressesToScan.length} addresses...`,
          itemType: "Addresses",
        });

        const recordTxMatches = (txList: { tx_hash: string }[]) => {
          for (const tx of txList) {
            if (scriptTxHashes.has(tx.tx_hash)) {
              const matchingUtxos = rawUtxosByTxHash.get(tx.tx_hash) || [];
              for (const m of matchingUtxos) {
                userCandidateRefs.add(`${m.tx_hash}#${m.output_index}`);
              }
            }
          }
        };

        const addressesWithMorePages: string[] = [];
        const addrBatchSize = 4;

        for (let i = 0; i < addressesToScan.length; i += addrBatchSize) {
          if (options?.abortSignal?.aborted) break;
          const batchAddrs = addressesToScan.slice(i, i + addrBatchSize);
          const page1Results = await Promise.all(
            batchAddrs.map((addr) => fetchAddrTxPage(addr, 1))
          );

          for (let j = 0; j < batchAddrs.length; j++) {
            const txList = page1Results[j];
            recordTxMatches(txList);
            if (txList.length === 100) {
              addressesWithMorePages.push(batchAddrs[j]);
            }
          }

          onProgress?.({
            current: Math.min(i + addrBatchSize, addressesToScan.length),
            total: addressesToScan.length,
            stage:
              userCandidateRefs.size > 0
                ? `Found ${userCandidateRefs.size} of your staking vaults...`
                : `Scanning wallet history (${Math.min(i + addrBatchSize, addressesToScan.length)}/${addressesToScan.length} addresses)...`,
            itemType: "Addresses",
          });
        }

        for (const addr of addressesWithMorePages) {
          if (options?.abortSignal?.aborted) break;
          const maxPages = 15;
          const pageBatchSize = 3;
          let page = 2;

          while (page <= maxPages) {
            if (options?.abortSignal?.aborted) break;
            const pageNumbers: number[] = [];
            for (let i = 0; i < pageBatchSize && page + i <= maxPages; i++) {
              pageNumbers.push(page + i);
            }

            const batchResults = await Promise.all(
              pageNumbers.map((p) => fetchAddrTxPage(addr, p))
            );
            let reachedEnd = false;

            for (const txList of batchResults) {
              if (txList.length === 0) {
                reachedEnd = true;
                break;
              }
              recordTxMatches(txList);
              if (txList.length < 100) {
                reachedEnd = true;
                break;
              }
            }

            if (reachedEnd) break;
            page += pageBatchSize;
          }
        }
      }
    }

    // 3. PARSE ALL VAULTS (with instant in-memory datum resolution from staticDatums)
    for (const raw of rawUtxos) {
      const refKey = `${raw.tx_hash}#${raw.output_index}`;
      if (processedOutRefs.has(refKey)) continue;
      if (options?.spentRefs?.has(refKey)) continue;
      processedOutRefs.add(refKey);

      const isCandidate = userCandidateRefs.has(refKey);
      const vault = parseRawBlockfrostUtxo(raw, constants, network, isCandidate, staticDatums);

      if (
        (vault.ownerPkh && normalizedUserPkhs.has(vault.ownerPkh)) ||
        (vault.ownerStakePkh && userStakePkhs.has(vault.ownerStakePkh))
      ) {
        vault.isUserOwned = true;
      }

      vaults.push(vault);
    }

    // 4. RESOLVE ANY REMAINING UNRESOLVED DATUMS (e.g. newly created vaults or Preprod)
    const vaultsToResolve = vaults.filter((v) => {
      if (v.rawDatumHex) return false;
      const raw = rawUtxoByRef.get(`${v.utxoRef.txHash}#${v.utxoRef.outputIndex}`);
      if (!raw?.data_hash) return false;
      return v.isUserOwned || unresolvedRawCount <= 50;
    });

    if (vaultsToResolve.length > 0) {
      onProgress?.({
        current: 0,
        total: vaultsToResolve.length,
        stage: `Resolving contract datums (${vaultsToResolve.length})...`,
        itemType: "Vaults",
      });

      await runWithConcurrency(
        vaultsToResolve,
        4,
        async (uv) => {
          if (options?.abortSignal?.aborted) return;
          const matchRaw = rawUtxoByRef.get(`${uv.utxoRef.txHash}#${uv.utxoRef.outputIndex}`);
          if (!matchRaw?.data_hash) return;

          try {
            const datumHex = await getOrFetchDatum(matchRaw.data_hash, async () => {
              if (blockfrostApiKey) {
                try {
                  const datumUrl = `${constants.blockfrostUrl}/scripts/datum/${matchRaw.data_hash}/cbor`;
                  let resp = await fetch(datumUrl, { headers: { project_id: blockfrostApiKey } });
                  if (resp.status === 429) {
                    await new Promise((r) => setTimeout(r, 500));
                    resp = await fetch(datumUrl, { headers: { project_id: blockfrostApiKey } });
                  }
                  if (resp.ok) {
                    const data = await resp.json();
                    if (data?.cbor) return data.cbor;
                  }
                } catch {}
              }
              return await lucid.config().provider.getDatum(matchRaw.data_hash);
            });

            if (datumHex) {
              if (staticStakingDatumsCache) {
                staticStakingDatumsCache[matchRaw.data_hash] = datumHex;
              }
              uv.rawDatumHex = datumHex;
              const parsed = decodeStakingDatumHex(datumHex, network);
              if (parsed) {
                uv.ownerPkh = parsed.ownerPkh;
                uv.ownerStakePkh = parsed.ownerStakePkh;
                uv.ownerAddress = parsed.ownerAddress;
                if (parsed.lockedUntilMs !== undefined) {
                  uv.lockedUntilMs = parsed.lockedUntilMs;
                  uv.isUnlocked = Date.now() >= uv.lockedUntilMs;
                }
                if (
                  (uv.ownerPkh && normalizedUserPkhs.has(uv.ownerPkh)) ||
                  (uv.ownerStakePkh && userStakePkhs.has(uv.ownerStakePkh))
                ) {
                  uv.isUserOwned = true;
                }
              }
            }
          } catch (err) {
            console.warn("Failed to resolve vault datum:", uv.utxoRef, err);
          }
        },
        undefined,
        () => Boolean(options?.abortSignal?.aborted)
      );
    }
  } else {
    // Fallback: Direct Lucid provider scan if direct Blockfrost URL/key not passed
    try {
      const scriptUtxos = await lucid.utxosAt(stakingAddr);
      for (const u of scriptUtxos) {
        const refKey = `${u.txHash}#${u.outputIndex}`;
        if (processedOutRefs.has(refKey)) continue;
        processedOutRefs.add(refKey);

        const vault = await parseStakingUtxo(lucid, u, constants, network, false, staticDatums);
        if (vault) {
          if (
            (vault.ownerPkh && normalizedUserPkhs.has(vault.ownerPkh)) ||
            (vault.ownerStakePkh && userStakePkhs.has(vault.ownerStakePkh))
          ) {
            vault.isUserOwned = true;
          }
          vaults.push(vault);
        }
      }
    } catch (err) {
      console.warn("Direct script scan error:", err);
    }
  }

  const activeVaults =
    options?.spentRefs && options.spentRefs.size > 0
      ? vaults.filter(
          (v) =>
            !options.spentRefs!.has(
              `${v.utxoRef.txHash}#${v.utxoRef.outputIndex}`
            )
        )
      : vaults;

  // Sort user's owned vaults first, then by staked amount descending
  activeVaults.sort((a, b) => {
    if (a.isUserOwned && !b.isUserOwned) return -1;
    if (!a.isUserOwned && b.isUserOwned) return 1;
    return Number(b.stakedAmount - a.stakedAmount);
  });

  return activeVaults;
}

/**
 * Builds and submits the on-chain unstake transaction.
 * Correctly adds `sdOwnerKey` witness requirement so multi-address wallets
 * (like Eternl and Lace) can sign on behalf of the original staking derivation index.
 */
export async function unstakeVault(
  lucid: LucidEvolution,
  vault: StakingVault
): Promise<string> {
  // Query exact UTxO from chain
  const [utxo] = await lucid.utxosByOutRef([
    {
      txHash: vault.utxoRef.txHash,
      outputIndex: vault.utxoRef.outputIndex,
    },
  ]);

  if (!utxo) {
    throw new Error(`Vault UTxO ${vault.utxoRef.txHash}#${vault.utxoRef.outputIndex} not found on chain.`);
  }

  // Resolve datum
  let datumHex = vault.rawDatumHex;
  if (!datumHex && utxo.datumHash) {
    const staticDatums = await loadStaticStakingDatums();
    if (staticDatums[utxo.datumHash]) {
      datumHex = staticDatums[utxo.datumHash];
    }
  }
  if (!datumHex) {
    const rawDatum = await lucid.datumOf(utxo);
    datumHex = Data.to(rawDatum);
  }

  const utxoWithDatum: UTxO = {
    ...utxo,
    datum: datumHex,
  };

  let ownerPkh = vault.ownerPkh;
  if (!ownerPkh && datumHex) {
    try {
      const parsed = Data.from(datumHex) as any;
      ownerPkh = String(parsed?.fields?.[0] || "").toLowerCase();
    } catch {}
  }

  const net: NetworkType =
    (lucid.config().network as string).toLowerCase().includes("preprod")
      ? "preprod"
      : "mainnet";
  const ownerAddress =
    vault.ownerAddress ||
    (datumHex ? extractOwnerAddressFromDatum(Data.from(datumHex), net) : undefined);

  let onChainOwnerUtxos: UTxO[] = [];
  let walletSeesOwnerUtxos = false;
  let selectedOwnerUtxo: UTxO | undefined;

  if (ownerAddress) {
    try {
      const [ownerUtxos, walletUtxos] = await Promise.all([
        lucid.utxosAt(ownerAddress),
        lucid.wallet().getUtxos().catch(() => [] as UTxO[]),
      ]);
      onChainOwnerUtxos = ownerUtxos;
      if (ownerUtxos.length > 0) {
        const walletOutRefs = new Set(
          walletUtxos.map((u) => `${u.txHash}#${u.outputIndex}`)
        );
        const recognizedOwnerUtxos = ownerUtxos.filter((u) =>
          walletOutRefs.has(`${u.txHash}#${u.outputIndex}`)
        );
        walletSeesOwnerUtxos = recognizedOwnerUtxos.length > 0;

        // IMPORTANT (Issue #6 fix): Never collect ALL ownerUtxos! In single-address wallets or
        // active addresses holding many UTxOs/NFTs, collecting all ownerUtxos sweeps the entire
        // wallet into one transaction and exceeds Cardano's 16,384-byte max transaction size.
        // Instead, pick at most ONE UTxO with the fewest native assets (preferring pure ADA >= 3 ADA).
        if (recognizedOwnerUtxos.length > 0) {
          recognizedOwnerUtxos.sort((a, b) => {
            const aAssets = Object.keys(a.assets || {}).length;
            const bAssets = Object.keys(b.assets || {}).length;
            if (aAssets !== bAssets) return aAssets - bAssets;
            const aAda = a.assets?.lovelace || 0n;
            const bAda = b.assets?.lovelace || 0n;
            const aEnough = aAda >= 3_000_000n ? 0 : 1;
            const bEnough = bAda >= 3_000_000n ? 0 : 1;
            if (aEnough !== bEnough) return aEnough - bEnough;
            return aAda > bAda ? -1 : 1;
          });
          const candidate = recognizedOwnerUtxos[0];
          if (Object.keys(candidate.assets || {}).length <= 15) {
            selectedOwnerUtxo = candidate;
          }
        }
      }
    } catch (e) {
      console.warn("Could not query or collect owner address UTxOs:", e);
    }
  }

  let validFromMs = Date.now() - 60_000;
  if (vault.lockedUntilMs) {
    // In Cardano, validity interval lower bound translates to slot begin time.
    // The Plutus validator checks: contains (from lockedUntilMs) txInfoValidRange.
    // Therefore, the slot's begin time MUST be >= lockedUntilMs.
    const minValidFromMs = Math.ceil(vault.lockedUntilMs / 1000) * 1000;
    // Require 5s margin for blockchain node slot clock to catch up with client time
    if (Date.now() < minValidFromMs + 5_000) {
      const waitSec = Math.max(1, Math.ceil((minValidFromMs + 5_000 - Date.now()) / 1000));
      throw new Error(`Vault is unlocking. Please wait ${waitSec}s for on-chain block time to reach unlock slot.`);
    }
    validFromMs = Math.max(Date.now() - 60_000, minValidFromMs);
  }
  const validToMs = Date.now() + 900_000; // 15 minute validity window

  const buildUnstakeTx = (extraOwnerUtxo?: UTxO) => {
    let builder = lucid
      .newTx()
      .collectFrom(
        extraOwnerUtxo ? [utxoWithDatum, extraOwnerUtxo] : [utxoWithDatum],
        Data.void()
      )
      .attach.SpendingValidator(STAKING_VALIDATOR);
    if (ownerPkh) {
      builder = builder.addSignerKey(ownerPkh);
    }
    return builder.validFrom(validFromMs).validTo(validToMs);
  };

  let completedTx;
  if (selectedOwnerUtxo) {
    try {
      completedTx = await buildUnstakeTx(selectedOwnerUtxo).complete();
    } catch (firstErr: any) {
      console.warn("Completing unstake tx with selectedOwnerUtxo failed, retrying without extra input:", firstErr);
      completedTx = await buildUnstakeTx(undefined).complete();
    }
  } else {
    completedTx = await buildUnstakeTx(undefined).complete();
  }
  const signedTx = await completedTx.sign.withWallet().complete();
  const cbor = signedTx.toCBOR();

  // Verify before submission that the connected wallet actually produced a VKey witness
  // for `ownerPkh`. Because Lucid calls `api.signTx(cbor, true)` (partialSign = true),
  // a wallet that does not hold `ownerPkh` in its active account keys will silently omit
  // the signature for `ownerPkh` and only sign for the fee/collateral input.
  if (ownerPkh) {
    let missingOwnerSigError: Error | null = null;
    try {
      const cmlTx = CML.Transaction.from_cbor_hex(cbor);
      const vkeys = cmlTx.witness_set().vkeywitnesses();
      const signedPkhs = new Set<string>();
      if (vkeys) {
        for (let i = 0; i < vkeys.len(); i++) {
          const w = vkeys.get(i);
          signedPkhs.add(w.vkey().hash().to_hex().toLowerCase());
        }
      }
      if (!signedPkhs.has(ownerPkh.toLowerCase())) {
        const signedList = Array.from(signedPkhs).join(", ") || "none";
        const utxoDiag =
          onChainOwnerUtxos.length > 0 && !walletSeesOwnerUtxos
            ? "WALLET_EXCLUDES_OWNER_UTXOS"
            : onChainOwnerUtxos.length > 0
            ? "WALLET_SEES_OWNER_UTXOS"
            : "NO_OWNER_UTXOS";
        missingOwnerSigError = new Error(
          `MissingRequiredSigner: Wallet signed with [${signedList}], but did not sign for vault owner key ${ownerPkh} (${ownerAddress || "unknown address"}) [${utxoDiag}].`
        );
      }
    } catch (verifyErr: any) {
      console.warn("Could not inspect signedTx witnesses pre-submit:", verifyErr);
    }
    if (missingOwnerSigError) {
      throw missingOwnerSigError;
    }
  }

  let txHash = "";
  try {
    // 1. Submit directly through Blockfrost provider (relayed straight to Cardano cardano-node)
    txHash = await lucid.config().provider.submitTx(cbor);
    console.log("Unstake tx successfully submitted via Blockfrost:", txHash);
  } catch (providerErr: any) {
    console.warn("Direct Blockfrost submission error, trying walletApi.submitTx:", providerErr);
    // 2. Fallback to wallet's internal submit
    txHash = await signedTx.submit();
    console.log("Unstake tx submitted via walletApi:", txHash);
  }

  // Also submit to wallet so wallet internal activity ledger records it
  try {
    await signedTx.submit();
  } catch {}

  invalidateStakingUtxosCache();
  return txHash;
}

/**
 * Allows creating a test staking vault on Preprod (or Mainnet) directly from the UI.
 * Ideal for replicating and testing the multi-address unstaking flow on testnet.
 */
export async function createStake(
  lucid: LucidEvolution,
  network: NetworkType,
  ownerAddress: string,
  stakedAmountLovelace: bigint,
  stakedTokenUnit?: string,
  stakedTokenAmount?: bigint,
  lockDurationDays: number = 0
): Promise<string> {
  const constants = DEX_CONSTANTS[network];
  const addrDetails = getAddressDetails(ownerAddress);
  const ownerPkh = addrDetails.paymentCredential?.hash;

  if (!ownerPkh) {
    throw new Error("Unable to derive payment credential from wallet address.");
  }

  const lockUntilMs = lockDurationDays > 0 ? Math.floor(Date.now() / 1000) * 1000 + lockDurationDays * 86_400_000 : null;
  const datum = makeStakeDatum(ownerPkh, lockUntilMs);
  const datumHex = Data.to(datum);

  const assets: Record<string, bigint> = {
    lovelace: stakedAmountLovelace,
  };

  if (stakedTokenUnit && stakedTokenAmount && stakedTokenAmount > 0n) {
    assets[stakedTokenUnit] = stakedTokenAmount;
  }

  const tx = await lucid
    .newTx()
    .pay.ToContract(constants.stakingAddr, { kind: "asHash", value: datumHex }, assets)
    .complete();

  const signedTx = await tx.sign.withWallet().complete();
  const txHash = await signedTx.submit();

  return txHash;
}
