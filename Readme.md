# Agent Firewall (Magicblock)

Decentralized on-chain guardrails for automated signers: an Anchor program on Solana that uses Magicblock Ephemeral Rollups so a vault PDA can be delegated off the base layer while policy (spend limits, allowlisted CPI target) stays enforced in program code.

## The problem

- **Hot wallet risk**: A key that can spend without constraints can drain funds if compromised or misused.
- **Cost and latency on base layer**: Tighter checks on a busy base cluster mean more compute and slower confirmation.
- **Off-chain policy**: Routing enforcement through hosted services couples availability and trust to that stack.

## The solution

- Delegate the vault account into Magicblock’s ephemeral rollup execution environment so guarded operations can run with lower latency than typical base-layer pacing for that path.
- **Anchor + `ephemeral-rollups-sdk`**: Delegation and rollup-aware program layout follow Magicblock’s integration model.
- **On-chain rules**: Per-call spend cap and destination (allowed program id for CPI) are enforced inside the program, not by an external API.
- **`execute_hook`**: After delegation, the designated agent signer invokes the hook; the program may move lamports within policy and optionally CPI to the allowlisted program.

## Technical architecture

- **Delegation**: Vault PDA is delegated from the base layer to the rollup per Magicblock’s flow.
- **`#[ephemeral]` program**: Rollup-side instructions (including `execute_hook`) live in the ephemeral program.
- **Policy**: Instruction data and accounts are checked against policy (e.g. transfer amount within `spend_limit`, target program matches `allowed_target`).
- **CPI**: If checks pass, the program may invoke the allowlisted program with the supplied inner instruction.

## Implementation

- **Framework**: Anchor (Rust).
- **Rollups**: Magicblock Ephemeral Rollups.
- **Core**: `programs/agent_firewall/src/lib.rs`.
- **Supporting program**: `programs/mock_swap` (CPI target for tests/demos).

Build and run tests (local cluster):

```bash
anchor build
anchor test --provider.cluster localnet
```

With a local ephemeral validator (see Magicblock local setup; default ports `8899` base / `7799` ER):

```bash
yarn test:local-er
```

Demo scripts: `yarn demo`, `yarn demo:local`.
