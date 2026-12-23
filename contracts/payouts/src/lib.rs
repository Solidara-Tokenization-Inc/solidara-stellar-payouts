#![no_std]
//! Solidara Payouts: pro-rata stablecoin payouts for RWA tokens on Soroban,
//! built as an OpenZeppelin RWA compliance module. See `contract.rs`.

use soroban_sdk::contracterror;

pub mod contract;
pub mod storage;

#[cfg(test)]
mod test;
#[cfg(test)]
mod test_rules;
#[cfg(test)]
mod test_bond;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PayoutError {
    /// No payout asset has been configured for this token.
    NotConfigured = 4100,
    /// The payout asset cannot change after the first deposit.
    AssetLocked = 4101,
    /// The module is not on all three compliance hooks, or the token now
    /// routes through a different compliance contract.
    NotHooked = 4102,
    /// Less than one whole unit of eligible supply to share a deposit across.
    NothingEligible = 4103,
    /// Amounts must be positive.
    InvalidAmount = 4104,
    /// The holder has nothing to claim.
    NothingToClaim = 4105,
    /// The holder's wallet is frozen by the issuer.
    HolderFrozen = 4106,
    /// Arithmetic overflow.
    MathOverflow = 4107,
    /// A payout would exceed this token's pool.
    PoolShortfall = 4108,
    /// This token has no bond terms.
    NoTerms = 4109,
    /// The bond's maturity date hasn't come yet.
    NotYetMature = 4110,
    /// The bond has matured: its principal was repaid and no more payouts go out.
    AlreadyMatured = 4111,
}
