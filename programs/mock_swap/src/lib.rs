//! Minimal program for testing Agent Firewall CPI: accepts arbitrary instruction data after the vault transfer.

use anchor_lang::prelude::*;

declare_id!("JAjcUuypQsFa8i3hRA2kaK1k1VqPK2SZB1VTaq6amh8h");

#[program]
pub mod mock_swap {
    use super::*;

    /// Logs memo length; use as `allowed_target` when exercising `execute_hook`.
    pub fn swap_log(_ctx: Context<SwapLog>, memo: Vec<u8>) -> Result<()> {
        msg!("mock_swap: swap_log len={}", memo.len());
        Ok(())
    }
}

#[derive(Accounts)]
pub struct SwapLog {}
