/**
 * Reference client: base RPC (initialize, deposit, delegate) and ER RPC (`execute_hook` allowed and denied cases).
 *
 * Requires `anchor build` and deployed program IDs matching `target/idl/*.json`.
 *
 * Env: ANCHOR_WALLET, BASE_RPC, ER_RPC, ER_VALIDATOR (optional).
 * Delegate `remaining_accounts`: same as Magicblock `anchor-counter` tests — empty on hosted ER;
 * for local ER RPC (`localhost` / `127.0.0.1`) pass the local validator identity; or set ER_VALIDATOR.
 */
import * as anchor from "@coral-xyz/anchor";
import * as fs from "fs";
import * as path from "path";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";

const VAULT_SEED = Buffer.from("vault");
/** Local `ephemeral-validator` — same pubkey as Magicblock `anchor-counter` tests */
const LOCALNET_ER_VALIDATOR = "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev";

/** Mirror `anchor-counter` `tests/anchor-counter.ts` delegate remaining accounts. */
function delegateRemainingAccounts(erRpc: string): {
  pubkey: PublicKey;
  isSigner: boolean;
  isWritable: boolean;
}[] {
  if (process.env.ER_VALIDATOR) {
    return [
      {
        pubkey: new PublicKey(process.env.ER_VALIDATOR),
        isSigner: false,
        isWritable: false,
      },
    ];
  }
  const u = erRpc.toLowerCase();
  if (u.includes("localhost") || u.includes("127.0.0.1")) {
    return [
      {
        pubkey: new PublicKey(LOCALNET_ER_VALIDATOR),
        isSigner: false,
        isWritable: false,
      },
    ];
  }
  return [];
}

function loadWallet(): Keypair {
  const p =
    process.env.ANCHOR_WALLET ||
    path.join(process.env.HOME || "", ".config/solana/id.json");
  const secret = JSON.parse(fs.readFileSync(p, "utf8"));
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

async function main() {
  const baseRpc = process.env.BASE_RPC || "https://api.devnet.solana.com";
  const erRpc = process.env.ER_RPC || "https://devnet.magicblock.app";
  const owner = loadWallet();
  const agent = Keypair.generate();

  const base = new Connection(baseRpc, "confirmed");
  const er = new Connection(erRpc, "confirmed");

  const root = path.join(__dirname, "..");
  const afIdlPath = path.join(root, "target/idl/agent_firewall.json");
  const msIdlPath = path.join(root, "target/idl/mock_swap.json");
  if (!fs.existsSync(afIdlPath)) {
    throw new Error(`Missing ${afIdlPath} — run anchor build first`);
  }
  if (!fs.existsSync(msIdlPath)) {
    throw new Error(`Missing ${msIdlPath} — run anchor build first`);
  }

  const afIdl = JSON.parse(fs.readFileSync(afIdlPath, "utf8"));
  const msIdl = JSON.parse(fs.readFileSync(msIdlPath, "utf8"));

  const wallet = new anchor.Wallet(owner);
  const baseProvider = new anchor.AnchorProvider(base, wallet, {
    commitment: "confirmed",
  });
  const erProvider = new anchor.AnchorProvider(er, wallet, {
    commitment: "confirmed",
  });

  const programBase = new anchor.Program(afIdl, baseProvider);
  const programEr = new anchor.Program(afIdl, erProvider);
  const mockSwap = new anchor.Program(msIdl, erProvider);
  const mockSwapId = new PublicKey(msIdl.address);

  const spendLimit = new anchor.BN(100_000_000); // 0.1 SOL cap per execute_hook
  const [vaultPda] = PublicKey.findProgramAddressSync(
    [VAULT_SEED, owner.publicKey.toBuffer()],
    programBase.programId,
  );

  console.log("Owner:", owner.publicKey.toBase58());
  console.log("Agent:", agent.publicKey.toBase58());
  console.log("Vault PDA:", vaultPda.toBase58());
  console.log("allowed_target program:", mockSwapId.toBase58());

  // --- Base: initialize + deposit ---
  const sigInit = await programBase.methods
    .initialize(agent.publicKey, spendLimit, mockSwapId)
    .accounts({
      owner: owner.publicKey,
      vault: vaultPda,
      systemProgram: SystemProgram.programId,
    })
    .signers([owner])
    .rpc();
  console.log("initialize:", sigInit);

  const sigDep = await programBase.methods
    .deposit(new anchor.BN(200_000_000))
    .accounts({
      vault: vaultPda,
      owner: owner.publicKey,
      systemProgram: SystemProgram.programId,
    })
    .signers([owner])
    .rpc();
  console.log("deposit:", sigDep);

  const delTx = await programBase.methods
    .delegate()
    .accounts({
      payer: owner.publicKey,
      pda: vaultPda,
    })
    .remainingAccounts(delegateRemainingAccounts(erRpc))
    .transaction();
  const sigDel = await baseProvider.sendAndConfirm(delTx, [owner], {
    skipPreflight: true,
    commitment: "confirmed",
  });
  console.log("delegate (base):", sigDel);

  const innerIx = await mockSwap.methods
    .swapLog(Buffer.from("memo"))
    .accounts({})
    .instruction();

  // --- ER: green (under cap + CPI to mock) ---
  const greenLamports = new anchor.BN(50_000_000);
  const sigGreen = await programEr.methods
    .executeHook(greenLamports, Buffer.from(innerIx.data))
    .accounts({
      agent: agent.publicKey,
      vault: vaultPda,
      systemProgram: SystemProgram.programId,
      targetProgram: mockSwapId,
      recipient: owner.publicKey,
    })
    .remainingAccounts(innerIx.keys)
    .signers([agent])
    .rpc();
  console.log("execute_hook success (ER):", sigGreen);

  // --- ER: reject over spend_limit ---
  try {
    await programEr.methods
      .executeHook(spendLimit.addn(1), Buffer.alloc(0))
      .accounts({
        agent: agent.publicKey,
        vault: vaultPda,
        systemProgram: SystemProgram.programId,
        targetProgram: mockSwapId,
        recipient: owner.publicKey,
      })
      .signers([agent])
      .rpc();
    console.error("over-limit case unexpectedly succeeded");
    process.exit(1);
  } catch (e) {
    console.log("execute_hook rejected (over limit):", (e as Error).message);
  }

  // --- ER: reject wrong target program ---
  try {
    await programEr.methods
      .executeHook(new anchor.BN(1), Buffer.alloc(0))
      .accounts({
        agent: agent.publicKey,
        vault: vaultPda,
        systemProgram: SystemProgram.programId,
        targetProgram: SystemProgram.programId,
        recipient: owner.publicKey,
      })
      .signers([agent])
      .rpc();
    console.error("wrong-target case unexpectedly succeeded");
    process.exit(1);
  } catch (e) {
    console.log("execute_hook rejected (wrong target):", (e as Error).message);
  }

  console.log("Done.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
