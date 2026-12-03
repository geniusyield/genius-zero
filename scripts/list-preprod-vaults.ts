import { fetchAllLiquidityVaults } from "../src/services/liquidity";
import { createScriptLucid } from "./provider";

async function main() {
  const { lucid } = await createScriptLucid("preprod");
  const allVaults = await fetchAllLiquidityVaults(lucid, "preprod");

  console.log(`Found ${allVaults.length} vaults on Preprod.`);
  for (const v of allVaults) {
    const amtA = Number(v.amountA) / 1e6;
    const amtB = Number(v.amountB) / 1e6;
    console.log(`\nVault: ${v.utxoRef.txHash}#${v.utxoRef.outputIndex}`);
    console.log(`  TokenA: ${v.tokenA.symbol} (${v.amountA} = ${amtA})`);
    console.log(`  TokenB: ${v.tokenB.symbol} (${v.amountB} = ${amtB})`);
    console.log(`  Pricing: ${v.pricingType}`);
    if (v.fixedPrice) console.log(`  Fixed:`, v.fixedPrice);
    if (v.oracleDelta) console.log(`  Oracle:`, v.oracleDelta);
  }
}

main().catch(console.error);
