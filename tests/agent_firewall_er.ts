/**
 * Runs only when EPHEMERAL_PROVIDER_ENDPOINT is set (local ER on :7799 per Magicblock docs).
 * Prereqs: mb-test-validator on :8899, programs deployed, ephemeral-validator on :7799.
 *
 * Uses a fresh owner keypair each run so `initialize` does not hit "account already in use"
 * on a long-lived local ledger.
 *
 * Mirrors Magicblock `anchor-counter/tests/anchor-counter.ts`: `skipPreflight` on base txs;
 * ER `execute_hook` uses ER `recentBlockhash` + fee payer and `sendAndConfirm` with `skipPreflight`;
 * `remaining_accounts` for delegate only on local ER (or `ER_VALIDATOR`).
 */
import * as anchor from "@coral-xyz/anchor";
import * as fs from "fs";
import * as path from "path";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";

const ER_URL = process.env.EPHEMERAL_PROVIDER_ENDPOINT;
const LOCAL_ER_VALIDATOR = "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev";
const VAULT_SEED = Buffer.from("vault");

/** Ephemeral RPC may mirror base-funded keys; ER airdrop is often disabled. */
async function waitErLamports(
  conn: Connection,
  pubkey: PublicKey,
  label: string,
) {
  for (let i = 0; i < 120; i++) {
    if ((await conn.getBalance(pubkey)) > 0) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `${label} Owner still has 0 lamports on ER. Point ephemeral-validator ACCOUNTS_REMOTE at this base RPC, or fund the same keypair on ER.`,
  );
}

const run = ER_URL ? describe : describe.skip;

run("agent_firewall on Ephemeral Rollup", function () {
  this.timeout(180_000);

  const baseUrl =
    process.env.ANCHOR_PROVIDER_URL || "http://127.0.0.1:8899";

  const root = path.join(__dirname, "..");
  const afPath = path.join(root, "target/idl/agent_firewall.json");
  const msPath = path.join(root, "target/idl/mock_swap.json");

  let baseConn: Connection;
  let erConn: Connection;
  let owner: Keypair;
  let wallet: anchor.Wallet;
  let baseProvider: anchor.AnchorProvider;
  let erProvider: anchor.AnchorProvider;
  let programBase: anchor.Program;
  let programEr: anchor.Program;
  let mockSwap: anchor.Program;
  let mockSwapId: PublicKey;
  let agent: Keypair;

  before(async () => {
    const afIdl = JSON.parse(fs.readFileSync(afPath, "utf8"));
    const msIdl = JSON.parse(fs.readFileSync(msPath, "utf8"));

    baseConn = new Connection(baseUrl, "confirmed");
    erConn = new Connection(ER_URL!, "confirmed");

    owner = Keypair.generate();
    agent = Keypair.generate();
    wallet = new anchor.Wallet(owner);

    const fundSig = await baseConn.requestAirdrop(
      owner.publicKey,
      5 * LAMPORTS_PER_SOL,
    );
    await baseConn.confirmTransaction(fundSig, "confirmed");
    await waitErLamports(erConn, owner.publicKey, "After base airdrop.");

    baseProvider = new anchor.AnchorProvider(baseConn, wallet, {
      commitment: "confirmed",
    });
    erProvider = new anchor.AnchorProvider(erConn, wallet, {
      commitment: "confirmed",
    });

    programBase = new anchor.Program(afIdl, baseProvider);
    programEr = new anchor.Program(afIdl, erProvider);
    mockSwap = new anchor.Program(msIdl, erProvider);
    mockSwapId = new PublicKey(msIdl.address);
  });

  it("initializes, deposits, delegates, and execute_hook on ER", async () => {
    const spendLimit = new anchor.BN(100_000_000);
    const [vaultPda] = PublicKey.findProgramAddressSync(
      [VAULT_SEED, wallet.publicKey.toBuffer()],
      programBase.programId,
    );

    const initTx = await programBase.methods
      .initialize(agent.publicKey, spendLimit, mockSwapId)
      .accounts({ owner: wallet.publicKey })
      .signers([owner])
      .transaction();
    await baseProvider.sendAndConfirm(initTx, [owner], {
      skipPreflight: true,
      commitment: "confirmed",
    });

    const depTx = await programBase.methods
      .deposit(new anchor.BN(200_000_000))
      .accounts({
        vault: vaultPda,
        owner: wallet.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([owner])
      .transaction();
    await baseProvider.sendAndConfirm(depTx, [owner], {
      skipPreflight: true,
      commitment: "confirmed",
    });

    const erRpc = (ER_URL || "").toLowerCase();
    const delegateRemaining =
      process.env.ER_VALIDATOR
        ? [
            {
              pubkey: new PublicKey(process.env.ER_VALIDATOR),
              isSigner: false,
              isWritable: false,
            },
          ]
        : erRpc.includes("localhost") || erRpc.includes("127.0.0.1")
          ? [
              {
                pubkey: new PublicKey(LOCAL_ER_VALIDATOR),
                isSigner: false,
                isWritable: false,
              },
            ]
          : [];

    const delTx = await programBase.methods
      .delegate()
      .accounts({
        payer: wallet.publicKey,
        pda: vaultPda,
      })
      .remainingAccounts(delegateRemaining)
      .transaction();
    await baseProvider.sendAndConfirm(delTx, [owner], {
      skipPreflight: true,
      commitment: "confirmed",
    });
    await new Promise((r) => setTimeout(r, 3000));
    await waitErLamports(erConn, owner.publicKey, "After delegate.");

    const innerIx = await mockSwap.methods
      .swapLog(Buffer.from("memo"))
      .accounts({})
      .instruction();

    // Mirror anchor-counter ER txs: blockhash + fee payer from ER; skip preflight.
    let hookTx = await programEr.methods
      .executeHook(new anchor.BN(50_000_000), Buffer.from(innerIx.data))
      .accounts({
        agent: agent.publicKey,
        vault: vaultPda,
        systemProgram: SystemProgram.programId,
        targetProgram: mockSwapId,
        recipient: wallet.publicKey,
      })
      .remainingAccounts(innerIx.keys)
      .transaction();
    hookTx.feePayer = wallet.publicKey;
    hookTx.recentBlockhash = (await erConn.getLatestBlockhash()).blockhash;
    await erProvider.sendAndConfirm(hookTx, [owner, agent], {
      skipPreflight: true,
      commitment: "confirmed",
    });
  });
});
