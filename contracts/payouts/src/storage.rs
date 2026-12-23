//! Payout bookkeeping.
//!
//! The module never stores a balance mirror. It keeps the classic
//! "accumulated payout per token" ledger: every deposit raises `acc` (payout
//! units per RWA token unit, scaled by [`SCALE`]), and each holder carries a
//! `debt` equal to `balance * acc` as of the last time their balance changed.
//! What a holder has earned since then is `balance * acc - debt`. The token's
//! compliance hooks hand the module each wallet's balance *before* every mint,
//! transfer and burn, which is exactly the moment the earned amount has to be
//! settled. All amounts below that end in `_mag` are scaled by [`SCALE`] and
//! only divided down when tokens actually move, so no dust is lost between
//! deposits.

use soroban_sdk::{contracttype, panic_with_error, Address, Env, String};

use crate::PayoutError;

/// Fixed-point scale for the per-token accumulator.
pub const SCALE: i128 = 1_000_000_000_000_000_000; // 1e18

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND: u32 = 120 * DAY_IN_LEDGERS;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Book {
    /// The stablecoin paid out for this RWA token (a Stellar Asset Contract).
    pub asset: Address,
    /// Accumulated payout per RWA token unit, scaled by `SCALE`.
    pub acc_mag: i128,
    /// Scaled remainder that did not divide evenly at the last deposit.
    pub carry_mag: i128,
    /// RWA balance held by excluded accounts (e.g. the issuer's treasury).
    pub excluded_supply: i128,
    /// Payout tokens held for this RWA token and not yet paid out.
    pub pool: i128,
    pub total_deposited: i128,
    pub total_paid: i128,
    pub rounds: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Round {
    pub amount: i128,
    /// RWA supply that shared this round (total supply minus excluded).
    pub eligible_supply: i128,
    pub from: Address,
    pub memo: String,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq, Default)]
pub struct Holder {
    pub debt_mag: i128,
    pub owed_mag: i128,
    pub excluded: bool,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Terms(Address),
    Book(Address),
    Holder(Address, Address),
    Round(Address, u32),
}

/// A bond's terms: coupons are ordinary deposits before `maturity`; on or after
/// it, `mature` repays `principal_per_unit` for every eligible whole unit and the
/// book closes.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BondTerms {
    /// Unix seconds.
    pub maturity: u64,
    /// Payout-asset units repaid per whole token unit (10^decimals of the token).
    pub principal_per_unit: i128,
    /// The payout round that repaid the principal; 0 until the bond matures.
    pub matured_round: u32,
    pub matured_at: u64,
}

pub fn terms(e: &Env, token: &Address) -> Option<BondTerms> {
    let key = Key::Terms(token.clone());
    let t: Option<BondTerms> = e.storage().persistent().get(&key);
    if t.is_some() {
        e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
    }
    t
}

pub fn set_terms(e: &Env, token: &Address, t: &BondTerms) {
    let key = Key::Terms(token.clone());
    e.storage().persistent().set(&key, t);
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
}

pub fn book(e: &Env, token: &Address) -> Book {
    try_book(e, token).unwrap_or_else(|| panic_with_error!(e, PayoutError::NotConfigured))
}

pub fn try_book(e: &Env, token: &Address) -> Option<Book> {
    let key = Key::Book(token.clone());
    let b: Option<Book> = e.storage().persistent().get(&key);
    if b.is_some() {
        e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
    }
    b
}

pub fn set_book(e: &Env, token: &Address, b: &Book) {
    let key = Key::Book(token.clone());
    e.storage().persistent().set(&key, b);
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
}

pub fn holder(e: &Env, token: &Address, account: &Address) -> Holder {
    let key = Key::Holder(token.clone(), account.clone());
    let h: Option<Holder> = e.storage().persistent().get(&key);
    match h {
        Some(h) => {
            e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
            h
        }
        None => Holder::default(),
    }
}

pub fn set_holder(e: &Env, token: &Address, account: &Address, h: &Holder) {
    let key = Key::Holder(token.clone(), account.clone());
    if *h == Holder::default() {
        // Nothing owed, no debt, not excluded: identical to never seen.
        e.storage().persistent().remove(&key);
        return;
    }
    e.storage().persistent().set(&key, h);
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
}

pub fn set_round(e: &Env, token: &Address, n: u32, r: &Round) {
    let key = Key::Round(token.clone(), n);
    e.storage().persistent().set(&key, r);
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
}

pub fn round(e: &Env, token: &Address, n: u32) -> Option<Round> {
    e.storage().persistent().get(&Key::Round(token.clone(), n))
}

pub fn mul(e: &Env, a: i128, b: i128) -> i128 {
    a.checked_mul(b).unwrap_or_else(|| panic_with_error!(e, PayoutError::MathOverflow))
}

pub fn add(e: &Env, a: i128, b: i128) -> i128 {
    a.checked_add(b).unwrap_or_else(|| panic_with_error!(e, PayoutError::MathOverflow))
}

pub fn sub(e: &Env, a: i128, b: i128) -> i128 {
    a.checked_sub(b).unwrap_or_else(|| panic_with_error!(e, PayoutError::MathOverflow))
}

/// Brings `h` up to date for a wallet whose balance was `balance` since its
/// last change, then sets its debt for `new_balance`. Excluded wallets earn
/// nothing but keep whatever they were owed before they were excluded.
pub fn settle(e: &Env, b: &Book, h: &mut Holder, balance: i128, new_balance: i128) {
    if h.excluded {
        // Excluded wallets earn nothing and carry no debt, so a large excluded
        // balance (a treasury) never enters the multiplication.
        h.debt_mag = 0;
        return;
    }
    let earned = sub(e, mul(e, balance, b.acc_mag), h.debt_mag);
    h.owed_mag = add(e, h.owed_mag, earned);
    h.debt_mag = mul(e, new_balance, b.acc_mag);
}

/// What a wallet could claim now, given its current balance.
pub fn claimable_mag(e: &Env, b: &Book, h: &Holder, balance: i128) -> i128 {
    if h.excluded {
        return h.owed_mag;
    }
    add(e, h.owed_mag, sub(e, mul(e, balance, b.acc_mag), h.debt_mag))
}
