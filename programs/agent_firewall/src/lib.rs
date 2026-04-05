//! # Agent Firewall
//!
//! A decentralized **active guard** for AI agents. The Firewall wraps a standard Solana vault in a
//! programmable security layer using **Magicblock Ephemeral Rollups (ER)**. After you **delegate**
//! the vault to the ER, every spend path goes through this program: **real-time checks** for
//! **spend limits** and **destination allowlisting** (which program may be called) before funds move.
//!
//! **Why ER:** You get low-latency execution (rollup-speed, on the order of milliseconds) while the
//! rules stay **on-chain code**—not a trusted server. Deep per-transaction policy on base-layer
//! mainnet is often costly in compute and latency; on the ER you can enforce the same logic where
//! hot paths are practical.
//!
//! **Hot-wallet relief:** The agent only holds keys that can invoke `execute_hook` under policy.
//! Even if those keys are compromised, the vault cannot pay out **more than `spend_limit`** per call
//! or send value to programs other than **`allowed_target`**—the chain enforces it.
//!
//! **Programmable trust:** Think of it as giving an AI a **company card with a hard cap and approved
//! merchants**, not the master account.
//!
//! ## `FirewallPolicy` (vault PDA)
//!
//! One PDA stores policy **and** lamports; that account is what you delegate to the ER.
//!
//! - **`owner`:** Admin—initialize, deposit, update policy, delegate.
//! - **`agent`:** Must sign `execute_hook` (session / automation key).
//! - **`allowed_target`:** Sole program ID allowed for the post-transfer CPI in `execute_hook`.
//! - **`spend_limit`:** Maximum lamports transferred out of the vault in a single `execute_hook`.

use anchor_lang::prelude::*;
use anchor_lang::AccountDeserialize;
use anchor_lang::solana_program::instruction::AccountMeta;
use anchor_lang::solana_program::program::invoke;
use ephemeral_rollups_sdk::anchor::{delegate, ephemeral};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::{commit_accounts, commit_and_undelegate_accounts};

declare_id!("7mVZWaqDakBts8r8rMe3Ea5cGo2kP8DUVJ64ka9gU9Uw");

/// PDA seeds: `[VAULT_SEED, owner_pubkey]`
pub const VAULT_SEED: &[u8] = b"vault";

#[ephemeral]
#[program]
pub mod agent_firewall {
    use super::*;
    use anchor_lang::solana_program::program_error::ProgramError;
    use anchor_lang::system_program::{transfer, Transfer};

    /// Create vault + policy for `owner` (agent, spend cap, allowed target program).
    pub fn initialize(
        ctx: Context<Initialize>,
        agent: Pubkey,
        spend_limit: u64,
        allowed_target: Pubkey,
    ) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.owner = ctx.accounts.owner.key();
        vault.agent = agent;
        vault.spend_limit = spend_limit;
        vault.allowed_target = allowed_target;
        vault.bump = ctx.bumps.vault;
        Ok(())
    }

    /// Owner updates agent, spend cap, or allowed target program.
    pub fn update_policy(
        ctx: Context<UpdatePolicy>,
        agent: Pubkey,
        spend_limit: u64,
        allowed_target: Pubkey,
    ) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.agent = agent;
        vault.spend_limit = spend_limit;
        vault.allowed_target = allowed_target;
        Ok(())
    }

    /// Fund the vault with SOL (owner only).
    pub fn deposit(ctx: Context<Deposit>, lamports: u64) -> Result<()> {
        transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            lamports,
        )?;
        Ok(())
    }

    /// Base layer: delegate the vault PDA to an Ephemeral Rollup validator.
    ///
    /// `payer` must be the vault `owner` (read from account data). Matches Magicblock `anchor-counter`
    /// `delegate`: pass **only** base seeds to `delegate_pda` — the SDK calls
    /// `find_program_address(pda_seeds, program_id)` and appends the bump itself. Do **not** include
    /// the bump as a third seed slice (that double-counts the bump and breaks CPI signer seeds).
    ///
    /// Optional `remaining_accounts[0]`: ER validator pubkey. Use `[]` on hosted devnet ER; for
    /// local `ephemeral-validator` pass the local identity from Magicblock docs.
    pub fn delegate(ctx: Context<DelegateInput>) -> Result<()> {
        let (owner_key, stored_bump) = {
            let data = ctx.accounts.pda.try_borrow_data()?;
            let mut d: &[u8] = &data;
            let vault = FirewallPolicy::try_deserialize(&mut d)?;
            require_keys_eq!(
                ctx.accounts.payer.key(),
                vault.owner,
                ErrorCode::DelegateNotOwner
            );
            (vault.owner, vault.bump)
        };
        let base_seeds: &[&[u8]] = &[VAULT_SEED, owner_key.as_ref()];
        let (expected_pda, derived_bump) = Pubkey::find_program_address(base_seeds, &crate::ID);
        require_keys_eq!(
            ctx.accounts.pda.key(),
            expected_pda,
            ErrorCode::InvalidVaultPda
        );
        require_eq!(stored_bump, derived_bump, ErrorCode::InvalidVaultPda);
        let validator = ctx.remaining_accounts.first().map(|a| a.key());
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            base_seeds,
            DelegateConfig {
                validator,
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// Commit vault account data from the ER to the base ledger.
    pub fn commit(ctx: Context<VaultCommit>) -> Result<()> {
        commit_accounts(
            &ctx.accounts.payer,
            vec![&ctx.accounts.vault.to_account_info()],
            &ctx.accounts.magic_context.to_account_info(),
            &ctx.accounts.magic_program.to_account_info(),
        )?;
        Ok(())
    }

    /// ER: commit latest vault state and undelegate.
    pub fn undelegate(ctx: Context<VaultCommit>) -> Result<()> {
        ctx.accounts.vault.exit(&crate::ID)?;
        commit_and_undelegate_accounts(
            &ctx.accounts.payer,
            vec![&ctx.accounts.vault.to_account_info()],
            &ctx.accounts.magic_context.to_account_info(),
            &ctx.accounts.magic_program.to_account_info(),
        )?;
        Ok(())
    }

    /// Serialize vault account data (`exit`) then commit to the base ledger.
    pub fn touch_and_commit(ctx: Context<VaultCommit>) -> Result<()> {
        ctx.accounts.vault.exit(&crate::ID)?;
        commit_accounts(
            &ctx.accounts.payer,
            vec![&ctx.accounts.vault.to_account_info()],
            &ctx.accounts.magic_context.to_account_info(),
            &ctx.accounts.magic_program.to_account_info(),
        )?;
        Ok(())
    }

    /// Agent-signed execution hook: `lamports_out` must be ≤ `vault.spend_limit` (lamports leaving vault this tx).
    /// Then optional CPI to `target_program` (must equal `allowed_target`) with `inner_data` + `remaining_accounts`.
    pub fn execute_hook(ctx: Context<ExecuteHook>, lamports_out: u64, inner_data: Vec<u8>) -> Result<()> {
        require_keys_eq!(ctx.accounts.agent.key(), ctx.accounts.vault.agent, ErrorCode::UnauthorizedAgent);
        require_keys_eq!(
            ctx.accounts.target_program.key(),
            ctx.accounts.vault.allowed_target,
            ErrorCode::UnauthorizedTarget
        );
        require!(lamports_out <= ctx.accounts.vault.spend_limit, ErrorCode::Blocked);
        require_keys_neq!(ctx.accounts.recipient.key(), ctx.accounts.vault.key(), ErrorCode::InvalidRecipient);

        // Move lamports without SystemProgram::transfer: the vault PDA holds policy data, and the
        // system program rejects `Transfer` when `from` carries data ("from must not carry data").
        let vault_ai = ctx.accounts.vault.to_account_info();
        let recipient_ai = ctx.accounts.recipient.to_account_info();
        **vault_ai.try_borrow_mut_lamports()? = vault_ai
            .lamports()
            .checked_sub(lamports_out)
            .ok_or(ProgramError::InsufficientFunds)?;
        **recipient_ai.try_borrow_mut_lamports()? = recipient_ai
            .lamports()
            .checked_add(lamports_out)
            .ok_or(ProgramError::ArithmeticOverflow)?;

        if !inner_data.is_empty() || !ctx.remaining_accounts.is_empty() {
            let metas: Vec<AccountMeta> = ctx
                .remaining_accounts
                .iter()
                .map(|a| {
                    if a.is_writable {
                        AccountMeta::new(*a.key, a.is_signer)
                    } else {
                        AccountMeta::new_readonly(*a.key, a.is_signer)
                    }
                })
                .collect();
            let ix = anchor_lang::solana_program::instruction::Instruction {
                program_id: ctx.accounts.target_program.key(),
                accounts: metas,
                data: inner_data,
            };
            invoke(&ix, ctx.remaining_accounts)?;
        }

        Ok(())
    }
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + FirewallPolicy::INIT_SPACE,
        seeds = [VAULT_SEED, owner.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, FirewallPolicy>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePolicy<'info> {
    #[account(mut, has_one = owner)]
    pub vault: Account<'info, FirewallPolicy>,
    pub owner: Signer<'info>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut, seeds = [VAULT_SEED, vault.owner.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, FirewallPolicy>,
    #[account(mut, address = vault.owner)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

/// Delegation CPI context: payer and vault PDA with the ER delegation (`del`) attribute.
#[delegate]
#[derive(Accounts)]
pub struct DelegateInput<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: Vault PDA (`[VAULT_SEED, owner]`); seeds for `delegate_pda` are derived from account data.
    #[account(mut, del)]
    pub pda: AccountInfo<'info>,
}

/// Accounts for ER commit and commit-and-undelegate: payer, vault, MagicBlock program, and magic context.
#[derive(Accounts)]
pub struct VaultCommit<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.owner.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, FirewallPolicy>,
    /// CHECK: MagicBlock magic program.
    #[account(executable, address = ephemeral_rollups_sdk::consts::MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
    /// CHECK: MagicBlock magic context PDA.
    #[account(mut, address = ephemeral_rollups_sdk::consts::MAGIC_CONTEXT_ID)]
    pub magic_context: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ExecuteHook<'info> {
    pub agent: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.owner.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, FirewallPolicy>,
    pub system_program: Program<'info, System>,
    /// CHECK: Must equal `vault.allowed_target` (checked in instruction).
    pub target_program: UncheckedAccount<'info>,
    /// CHECK: Receives SOL from vault.
    #[account(mut)]
    pub recipient: UncheckedAccount<'info>,
}

/// Vault account: policy fields and lamport balance share one PDA.
#[account]
#[derive(InitSpace)]
pub struct FirewallPolicy {
    pub owner: Pubkey,
    pub agent: Pubkey,
    /// Max lamports transferred from the vault in a single `execute_hook`.
    pub spend_limit: u64,
    pub allowed_target: Pubkey,
    pub bump: u8,
}

#[error_code]
pub enum ErrorCode {
    #[msg("Spend exceeds policy limit for this transaction")]
    Blocked,
    #[msg("Target program does not match allowed_target")]
    UnauthorizedTarget,
    #[msg("Signer is not the configured agent")]
    UnauthorizedAgent,
    #[msg("Recipient cannot be the vault")]
    InvalidRecipient,
    #[msg("Only the vault owner may delegate")]
    DelegateNotOwner,
    #[msg("PDA does not match seeds [vault, owner] or bump mismatch")]
    InvalidVaultPda,
}
