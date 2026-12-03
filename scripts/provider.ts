import fs from "fs";
import path from "path";
import { Lucid, type LucidEvolution } from "@lucid-evolution/lucid";
import { DEX_CONSTANTS } from "../src/config/dex";
import { patchProviderEvaluation } from "../src/services/lucid";
import {
  type ResolvedProviderEndpoint,
  createResilientBlockfrost,
  deriveLegacyProviderConfig,
  parseUserInputToProviderConfig,
  resolveNetworkProviderConfig,
} from "../src/services/provider";
import { type NetworkType } from "../src/types";

export function loadScriptEnv(): void {
  const envFiles = [".env.test", ".env.local", ".env"];
  for (const file of envFiles) {
    const fullPath = path.resolve(process.cwd(), file);
    if (!fs.existsSync(fullPath)) continue;
    const content = fs.readFileSync(fullPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) {
        continue;
      }
      const eqIdx = trimmed.indexOf("=");
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed
        .slice(eqIdx + 1)
        .replace(/^["']|["']$/g, "")
        .trim();
      if (key && !process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

export function resolveScriptProvider(
  network: NetworkType
): ResolvedProviderEndpoint {
  loadScriptEnv();

  const useDemeter = /^(1|true|yes)$/i.test(process.env.USE_DEMETER || "");
  const netUpper = network === "mainnet" ? "MAINNET" : "PREPROD";

  const dmKey =
    (network === "mainnet"
      ? process.env.DEMETER_BLOCKFROST_API_KEY_MAINNET ||
        process.env.DEMETER_BLOCKFROST_TOKEN_MAINNET ||
        process.env.DEMETER_API_KEY_MAINNET ||
        process.env.VITE_DEMETER_BLOCKFROST_API_KEY_MAINNET ||
        process.env.VITE_DEMETER_API_KEY_MAINNET ||
        process.env.DEMETER_BLOCKFROST_KEY ||
        process.env.DEMETER_BLOCKFROST_TOKEN ||
        process.env.DEMETER_API_KEY
      : process.env.DEMETER_BLOCKFROST_API_KEY_PREPROD ||
        process.env.DEMETER_BLOCKFROST_TOKEN_PREPROD ||
        process.env.DEMETER_API_KEY_PREPROD ||
        process.env.VITE_DEMETER_BLOCKFROST_API_KEY_PREPROD ||
        process.env.VITE_DEMETER_API_KEY_PREPROD) || "";

  const dmUrl =
    (network === "mainnet"
      ? process.env.DEMETER_BLOCKFROST_URL_MAINNET ||
        process.env.VITE_DEMETER_BLOCKFROST_URL_MAINNET ||
        process.env.DEMETER_BLOCKFROST_URL
      : process.env.DEMETER_BLOCKFROST_URL_PREPROD ||
        process.env.VITE_DEMETER_BLOCKFROST_URL_PREPROD) || "";

  const customUrl =
    (network === "mainnet"
      ? process.env.BLOCKFROST_URL_MAINNET ||
        process.env.VITE_BLOCKFROST_URL_MAINNET ||
        process.env.BLOCKFROST_URL
      : process.env.BLOCKFROST_URL_PREPROD ||
        process.env.VITE_BLOCKFROST_URL_PREPROD) || "";

  const bfKey =
    (network === "mainnet"
      ? process.env.VITE_BLOCKFROST_API_KEY_MAINNET ||
        process.env.BLOCKFROST_API_KEY_MAINNET ||
        process.env.BLOCKFROST_API_KEY
      : process.env.VITE_BLOCKFROST_API_KEY_PREPROD ||
        process.env.BLOCKFROST_API_KEY_PREPROD ||
        process.env.BLOCKFROST_API_KEY) || "";

  let cfg = null;
  if (useDemeter && (dmKey || dmUrl)) {
    cfg = parseUserInputToProviderConfig(
      "demeter",
      dmUrl || DEX_CONSTANTS[network].demeterBlockfrostUrl,
      dmKey,
      network
    );
  } else if (customUrl) {
    cfg = parseUserInputToProviderConfig("custom", customUrl, bfKey, network);
  } else if ((dmKey || dmUrl) && !bfKey) {
    cfg = parseUserInputToProviderConfig(
      "demeter",
      dmUrl || DEX_CONSTANTS[network].demeterBlockfrostUrl,
      dmKey,
      network
    );
  } else if (bfKey) {
    cfg = deriveLegacyProviderConfig(bfKey, network);
  }

  const endpoint = cfg ? resolveNetworkProviderConfig(cfg, network) : null;
  if (!endpoint) {
    throw new Error(
      `Missing ${network} provider configuration. Set DEMETER_BLOCKFROST_API_KEY_${netUpper}, BLOCKFROST_URL_${netUpper}, or BLOCKFROST_API_KEY_${netUpper} in .env or environment.`
    );
  }
  return endpoint;
}

export async function createScriptLucid(
  network: NetworkType,
  opts?: { mockEvaluateTx?: () => Promise<any[]> }
): Promise<{ lucid: LucidEvolution; endpoint: ResolvedProviderEndpoint }> {
  const endpoint = resolveScriptProvider(network);
  const provider = createResilientBlockfrost(endpoint);
  if (opts?.mockEvaluateTx) {
    (provider as any).evaluateTx = opts.mockEvaluateTx;
  }
  const lucid = await Lucid(
    provider,
    network === "mainnet" ? "Mainnet" : "Preprod"
  );
  if (!opts?.mockEvaluateTx) {
    patchProviderEvaluation(lucid);
  }
  return { lucid, endpoint };
}
