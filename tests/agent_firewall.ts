import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  SystemProgram,
} from "@solana/web3.js";
import { AgentFirewall } from "../target/types/agent_firewall";

describe("agent_firewall", () => {
  let program: Program<AgentFirewall>;
  let owner: Keypair;
  let agent: Keypair;

  before(async () => {
    const baseUrl = process.env.ANCHOR_PROVIDER_URL || "http://127.0.0.1:8899";
    const connection = new Connection(baseUrl, "confirmed");
    owner = Keypair.generate();
    agent = Keypair.generate();

    const sig = await connection.requestAirdrop(owner.publicKey, 5 * LAMPORTS_PER_SOL);
    await connection.confirmTransaction(sig, "confirmed");

    const wallet = new anchor.Wallet(owner);
    const provider = new anchor.AnchorProvider(connection, wallet, {
      commitment: "confirmed",
    });
    anchor.setProvider(provider);
    program = anchor.workspace.agentFirewall as Program<AgentFirewall>;
  });

  it("initializes vault PDA with policy", async () => {
    const spendLimit = new anchor.BN(1_000_000);
    const allowedTarget = SystemProgram.programId;

    const tx = await program.methods
      .initialize(agent.publicKey, spendLimit, allowedTarget)
      .accounts({
        owner: owner.publicKey,
      })
      .signers([owner])
      .rpc();
    console.log("initialize", tx);
  });
});
