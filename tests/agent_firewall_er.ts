/**
 * Ephemeral Rollup integration test — aligned with Magicblock examples:
 * - `magicblock-engine-examples/anchor-counter/tests/anchor-counter.ts`: env wallet, ER provider,
 *   delegate `remaining_accounts` on localhost, sleep after delegate.
 * - `magicblock-engine-examples/session-keys/tests/anchor-counter-session.ts`: multi-signer via
 *   `sendAndConfirmTransaction(connection, tx, signers, { skipPreflight })`.
 *
 * Runs when `EPHEMERAL_PROVIDER_ENDPOINT` is set. Uses `AnchorProvider.env()` / `Wallet.local()` for
 * base and ER (same payer on both). Agent is a deterministic dev keypair; if the vault already
 * exists from an older run (different agent or `mock_swap` id), owner calls `update_policy` to align.
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { DELEGATION_PROGRAM_ID } from "@magicblock-labs/ephemeral-rollups-sdk";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { AgentFirewall } from "../target/types/agent_firewall";
import { MockSwap } from "../target/types/mock_swap";

const ER_URL = process.env.EPHEMERAL_PROVIDER_ENDPOINT;
const LOCAL_ER_VALIDATOR = "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev";
const VAULT_SEED = Buffer.from("vault");
/** Enough for execute_hook transfer + rent headroom. */
const MIN_VAULT_LAMPORTS = 250_000_000;

/** Stable agent pubkey for repeat runs with the same owner (Wallet.local()). */
function erTestAgent(): Keypair {
  const seed = Buffer.alloc(32);
  Buffer.from("agent_firewall_er_test_v01").copy(seed);
  return Keypair.fromSeed(Uint8Array.from(seed));
}

const run = ER_URL ? describe : describe.skip;

run("agent_firewall on Ephemeral Rollup", function () {
  this.timeout(180_000);

  let provider: anchor.AnchorProvider;
  let providerEr: anchor.AnchorProvider;
  let program: Program<AgentFirewall>;
  let programEr: Program<AgentFirewall>;
  let mockSwapEr: Program<MockSwap>;
  let mockSwapId: PublicKey;
  const agent = erTestAgent();

  before(async () => {
    provider = anchor.AnchorProvider.env();
    anchor.setProvider(provider);

    providerEr = new anchor.AnchorProvider(
      new anchor.web3.Connection(ER_URL!, {
        commitment: "confirmed",
        wsEndpoint: process.env.EPHEMERAL_WS_ENDPOINT,
      }),
      anchor.Wallet.local(),
    );

    program = anchor.workspace.agentFirewall as Program<AgentFirewall>;
    programEr = new Program(program.idl, providerEr);
    const mock = anchor.workspace.mockSwap as Program<MockSwap>;
    mockSwapEr = new Program(mock.idl, providerEr);
    mockSwapId = mock.programId;

    const rpc = provider.connection.rpcEndpoint;
    if (rpc.includes("localhost") || rpc.includes("127.0.0.1")) {
      const bal = await provider.connection.getBalance(
        provider.wallet.publicKey,
      );
      if (bal < 2 * LAMPORTS_PER_SOL) {
        const sig = await provider.connection.requestAirdrop(
          provider.wallet.publicKey,
          5 * LAMPORTS_PER_SOL,
        );
        await provider.connection.confirmTransaction(sig, "confirmed");
      }
    }
  });

  it("initializes if needed, deposits, delegates, execute_hook on ER", async () => {
    const spendLimit = new anchor.BN(100_000_000);
    const [vaultPda] = PublicKey.findProgramAddressSync(
      [VAULT_SEED, provider.wallet.publicKey.toBuffer()],
      program.programId,
    );

    let vaultInfo = await provider.connection.getAccountInfo(vaultPda);

    if (!vaultInfo) {
      const initTx = await program.methods
        .initialize(agent.publicKey, spendLimit, mockSwapId)
        .accounts({ owner: provider.wallet.publicKey })
        .transaction();
      await provider.sendAndConfirm(initTx, [provider.wallet.payer], {
        skipPreflight: true,
        commitment: "confirmed",
      });
      vaultInfo = await provider.connection.getAccountInfo(vaultPda);
    } else {
      const policy = await program.account.firewallPolicy.fetch(vaultPda);
      const policyOk =
        policy.agent.equals(agent.publicKey) &&
        policy.allowedTarget.equals(mockSwapId);
      if (!policyOk) {
        const updTx = await program.methods
          .updatePolicy(agent.publicKey, spendLimit, mockSwapId)
          .accounts({
            vault: vaultPda,
            owner: provider.wallet.publicKey,
          } as never)
          .transaction();
        await provider.sendAndConfirm(updTx, [provider.wallet.payer], {
          skipPreflight: true,
          commitment: "confirmed",
        });
      }
    }

    if (!vaultInfo) {
      throw new Error("Vault PDA missing after initialize");
    }

    if (vaultInfo.lamports < MIN_VAULT_LAMPORTS) {
      const depTx = await program.methods
        .deposit(new anchor.BN(200_000_000))
        .accounts({
          vault: vaultPda,
          owner: provider.wallet.publicKey,
          systemProgram: SystemProgram.programId,
        } as never)
        .transaction();
      await provider.sendAndConfirm(depTx, [provider.wallet.payer], {
        skipPreflight: true,
        commitment: "confirmed",
      });
    }

    const erRpc = (ER_URL || "").toLowerCase();
    const delegateRemaining = process.env.ER_VALIDATOR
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

    vaultInfo = await provider.connection.getAccountInfo(vaultPda);
    if (!vaultInfo) {
      throw new Error("Vault PDA missing before delegate");
    }

    const delegated = vaultInfo.owner.equals(DELEGATION_PROGRAM_ID);
    if (!delegated) {
      const delTx = await program.methods
        .delegate()
        .accounts({
          payer: provider.wallet.publicKey,
          pda: vaultPda,
        })
        .remainingAccounts(delegateRemaining)
        .transaction();
      await provider.sendAndConfirm(delTx, [provider.wallet.payer], {
        skipPreflight: true,
        commitment: "confirmed",
      });
      await new Promise((r) => setTimeout(r, 3000));
    } else {
      await new Promise((r) => setTimeout(r, 1000));
    }

    const innerIx = await mockSwapEr.methods
      .swapLog(Buffer.from("memo"))
      .accounts({})
      .instruction();

    const hookTx = await programEr.methods
      .executeHook(new anchor.BN(50_000_000), Buffer.from(innerIx.data))
      .accounts({
        agent: agent.publicKey,
        vault: vaultPda,
        systemProgram: SystemProgram.programId,
        targetProgram: mockSwapId,
        recipient: provider.wallet.publicKey,
      } as never)
      .remainingAccounts(innerIx.keys)
      .transaction();

    await sendAndConfirmTransaction(
      providerEr.connection,
      hookTx,
      [agent, provider.wallet.payer],
      { skipPreflight: true, commitment: "confirmed" },
    );
  });
});
