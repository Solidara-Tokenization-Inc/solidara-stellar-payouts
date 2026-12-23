//! Solidara Payouts: a compliance module that pays stablecoin distributions
//! (rent, coupons, dividends) to the holders of an RWA token, pro rata.
//!
//! How it fits the OpenZeppelin RWA stack: the issuer registers this module on
//! the token's compliance contract for the `Transferred`, `Created` and
//! `Destroyed` hooks. From then on the module sees every balance change, so a
//! deposit is shared by everyone holding at that moment, with no snapshot, no
//! Merkle tree and no loop over holders. Holders claim whenever they like (a
//! passkey smart account works, since `claim` only needs `holder.require_auth`),
//! or the issuer pushes payments to a list of holders.
//!
//! Compliance is re-checked when money moves, not just when the token moves: a
//! frozen or no-longer-verified wallet cannot collect, and what it earned stays
//! in the pool for it. A lost wallet recovered through `recover_balance` takes
//! its unpaid payouts with it to the new wallet.

use soroban_sdk::{
    contract, contractclient, contractevent, contractimpl, panic_with_error, symbol_short,
    token::TokenClient, Address, Env, String, Symbol, Vec,
};
use stellar_access::access_control::{self as access_control, AccessControl};
use stellar_macros::{only_admin, only_role};
use stellar_tokens::rwa::compliance::{
    modules::{storage as module_storage, ComplianceModule},
    AccountSnapshot, ComplianceHook, TransferKind,
};

use crate::{
    storage::{self as st, BondTerms, Book, Holder, Round, SCALE},
    PayoutError,
};

const MANAGER_ROLE: Symbol = symbol_short!("manager");

/// The read calls this module makes on the RWA token, outside its hooks.
#[contractclient(name = "RwaTokenClient")]
pub trait RwaTokenView {
    fn balance(e: Env, id: Address) -> i128;
    fn total_supply(e: Env) -> i128;
    fn decimals(e: Env) -> u32;
    fn is_frozen(e: Env, user_address: Address) -> bool;
    fn identity_verifier(e: Env) -> Address;
    fn compliance(e: Env) -> Address;
}

#[contractclient(name = "IdentityVerifierClient")]
pub trait IdentityVerifierView {
    fn verify_identity(e: Env, account: Address);
}

#[contractclient(name = "ComplianceViewClient")]
pub trait ComplianceView {
    fn is_module_registered(e: Env, hook: ComplianceHook, module: Address) -> bool;
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutConfigured {
    #[topic]
    pub token: Address,
    pub asset: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutDeposited {
    #[topic]
    pub token: Address,
    #[topic]
    pub round: u32,
    pub from: Address,
    pub amount: i128,
    pub eligible_supply: i128,
    pub memo: String,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BondTermsSet {
    #[topic]
    pub token: Address,
    pub maturity: u64,
    pub principal_per_unit: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BondMatured {
    #[topic]
    pub token: Address,
    pub round: u32,
    pub principal: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutClaimed {
    #[topic]
    pub token: Address,
    #[topic]
    pub holder: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HolderExcluded {
    #[topic]
    pub token: Address,
    #[topic]
    pub account: Address,
    pub excluded: bool,
}

#[contract]
pub struct PayoutsContract;

#[contractimpl]
impl PayoutsContract {
    pub fn __constructor(e: &Env, admin: Address, manager: Address) {
        access_control::set_admin(e, &admin);
        access_control::grant_role_no_auth(e, &manager, &MANAGER_ROLE, &admin);
    }

    /// Sets the stablecoin that `token` pays out in. It can be changed only
    /// until the first deposit.
    #[only_role(operator, "manager")]
    pub fn configure(e: &Env, token: Address, asset: Address, operator: Address) {
        let book = match st::try_book(e, &token) {
            Some(b) if b.rounds > 0 => panic_with_error!(e, PayoutError::AssetLocked),
            Some(b) => Book { asset: asset.clone(), ..b },
            None => Book {
                asset: asset.clone(),
                acc_mag: 0,
                carry_mag: 0,
                excluded_supply: 0,
                pool: 0,
                total_deposited: 0,
                total_paid: 0,
                rounds: 0,
            },
        };
        st::set_book(e, &token, &book);
        PayoutConfigured { token, asset }.publish(e);
    }

    /// Excludes `account` from future payouts (or includes it again), e.g. the
    /// issuer's treasury holding unsold units. Whatever it earned before
    /// stays claimable.
    #[only_role(operator, "manager")]
    pub fn set_excluded(e: &Env, token: Address, account: Address, excluded: bool, operator: Address) {
        let mut book = st::book(e, &token);
        let mut h = st::holder(e, &token, &account);
        if h.excluded == excluded {
            return;
        }
        let bal = RwaTokenClient::new(e, &token).balance(&account);
        st::settle(e, &book, &mut h, bal, bal);
        h.excluded = excluded;
        // Excluded wallets carry no debt; one included again starts earning from now.
        h.debt_mag = if excluded { 0 } else { st::mul(e, bal, book.acc_mag) };
        book.excluded_supply = if excluded {
            st::add(e, book.excluded_supply, bal)
        } else {
            st::sub(e, book.excluded_supply, bal)
        };
        st::set_holder(e, &token, &account, &h);
        st::set_book(e, &token, &book);
        HolderExcluded { token, account, excluded }.publish(e);
    }

    /// Makes `token` a bond: coupons are ordinary deposits until `maturity`
    /// (unix seconds); on or after it, `mature` repays `principal_per_unit` of
    /// the payout asset for every eligible whole unit, and no payouts follow.
    /// Can be changed until the bond matures.
    #[only_role(operator, "manager")]
    pub fn set_terms(e: &Env, token: Address, maturity: u64, principal_per_unit: i128, operator: Address) {
        st::book(e, &token);
        if st::terms(e, &token).is_some_and(|t| t.matured_round != 0) {
            panic_with_error!(e, PayoutError::AlreadyMatured);
        }
        if principal_per_unit <= 0 || maturity == 0 {
            panic_with_error!(e, PayoutError::InvalidAmount);
        }
        st::set_terms(e, &token, &BondTerms { maturity, principal_per_unit, matured_round: 0, matured_at: 0 });
        BondTermsSet { token, maturity, principal_per_unit }.publish(e);
    }

    /// Repays the bond: `from` (a manager) pays `principal_per_unit` for every
    /// eligible whole unit, shared pro rata like any payout, and the book closes.
    /// Holders claim principal (and any coupons still owed) as usual.
    pub fn mature(e: &Env, token: Address, from: Address, memo: String) -> u32 {
        from.require_auth();
        access_control::ensure_role(e, &MANAGER_ROLE, &from);
        let mut terms = st::terms(e, &token).unwrap_or_else(|| panic_with_error!(e, PayoutError::NoTerms));
        if terms.matured_round != 0 {
            panic_with_error!(e, PayoutError::AlreadyMatured);
        }
        if e.ledger().timestamp() < terms.maturity {
            panic_with_error!(e, PayoutError::NotYetMature);
        }
        let book = st::book(e, &token);
        let t = RwaTokenClient::new(e, &token);
        let eligible = st::sub(e, t.total_supply(), book.excluded_supply);
        let unit = 10i128.pow(t.decimals());
        // Round up, so every holder gets at least its full principal.
        let owed = st::mul(e, eligible, terms.principal_per_unit);
        let principal = owed / unit + if owed % unit == 0 { 0 } else { 1 };
        let n = Self::pay_in(e, &token, &from, principal, memo);
        terms.matured_round = n;
        terms.matured_at = e.ledger().timestamp();
        st::set_terms(e, &token, &terms);
        BondMatured { token, round: n, principal }.publish(e);
        n
    }

    pub fn terms(e: &Env, token: Address) -> Option<BondTerms> {
        st::terms(e, &token)
    }

    /// Pays `amount` of the payout asset from `from` (a manager, i.e. the
    /// issuer) to everyone holding `token` right now, pro rata. A matured bond
    /// takes no more deposits.
    pub fn deposit(e: &Env, token: Address, from: Address, amount: i128, memo: String) -> u32 {
        from.require_auth();
        access_control::ensure_role(e, &MANAGER_ROLE, &from);
        if st::terms(e, &token).is_some_and(|t| t.matured_round != 0) {
            panic_with_error!(e, PayoutError::AlreadyMatured);
        }
        Self::pay_in(e, &token, &from, amount, memo)
    }

    /// The payout engine behind `deposit` and `mature` (the caller checks auth).
    fn pay_in(e: &Env, token: &Address, from: &Address, amount: i128, memo: String) -> u32 {
        let (token, from) = (token.clone(), from.clone());
        if amount <= 0 {
            panic_with_error!(e, PayoutError::InvalidAmount);
        }
        let mut book = st::book(e, &token);
        Self::require_hooked(e, &token);

        let t = RwaTokenClient::new(e, &token);
        let eligible = st::sub(e, t.total_supply(), book.excluded_supply);
        // At least one whole unit must share a deposit: a deposit over a dust
        // supply would inflate the accumulator until later balances overflow.
        if eligible < 10i128.pow(t.decimals()) {
            panic_with_error!(e, PayoutError::NothingEligible);
        }

        TokenClient::new(e, &book.asset).transfer(&from, &e.current_contract_address(), &amount);

        let mag = st::add(e, st::mul(e, amount, SCALE), book.carry_mag);
        book.acc_mag = st::add(e, book.acc_mag, mag / eligible);
        book.carry_mag = mag % eligible;
        // Refuse a deposit that would let a later balance change overflow: no
        // wallet can ever hold more than the total supply.
        st::mul(e, t.total_supply(), book.acc_mag);
        book.pool = st::add(e, book.pool, amount);
        book.total_deposited = st::add(e, book.total_deposited, amount);
        book.rounds += 1;
        let n = book.rounds;
        st::set_round(
            e,
            &token,
            n,
            &Round {
                amount,
                eligible_supply: eligible,
                from: from.clone(),
                memo: memo.clone(),
                timestamp: e.ledger().timestamp(),
            },
        );
        st::set_book(e, &token, &book);
        PayoutDeposited { token, round: n, from, amount, eligible_supply: eligible, memo }.publish(e);
        n
    }

    /// The holder collects what it has earned. Panics if the wallet is frozen
    /// or no longer passes identity verification; nothing is lost, it can
    /// claim once that is fixed.
    pub fn claim(e: &Env, token: Address, holder: Address) -> i128 {
        holder.require_auth();
        Self::require_hooked(e, &token);
        let t = RwaTokenClient::new(e, &token);
        if t.is_frozen(&holder) {
            panic_with_error!(e, PayoutError::HolderFrozen);
        }
        IdentityVerifierClient::new(e, &t.identity_verifier()).verify_identity(&holder);
        let paid = Self::pay(e, &token, &holder, true);
        if paid == 0 {
            panic_with_error!(e, PayoutError::NothingToClaim);
        }
        paid
    }

    /// The issuer pays a list of holders without waiting for them to claim.
    /// Holders that are frozen, unverified, owed nothing or unable to receive
    /// the payout asset (e.g. no trustline) are skipped. Returns the total paid.
    #[only_role(operator, "manager")]
    pub fn push(e: &Env, token: Address, holders: Vec<Address>, operator: Address) -> i128 {
        Self::require_hooked(e, &token);
        let t = RwaTokenClient::new(e, &token);
        let verifier = IdentityVerifierClient::new(e, &t.identity_verifier());
        let mut total = 0i128;
        for h in holders.iter() {
            if t.is_frozen(&h) || !matches!(verifier.try_verify_identity(&h), Ok(Ok(()))) {
                continue;
            }
            total = st::add(e, total, Self::pay(e, &token, &h, false));
        }
        total
    }

    // ---- views ----

    /// Payout asset units `account` can claim now.
    pub fn claimable(e: &Env, token: Address, account: Address) -> i128 {
        let Some(book) = st::try_book(e, &token) else { return 0 };
        let h = st::holder(e, &token, &account);
        let bal = RwaTokenClient::new(e, &token).balance(&account);
        st::claimable_mag(e, &book, &h, bal) / SCALE
    }

    /// Whether `claim` would pay `account` right now (not frozen, verified).
    pub fn can_claim(e: &Env, token: Address, account: Address) -> bool {
        let t = RwaTokenClient::new(e, &token);
        !t.is_frozen(&account)
            && matches!(
                IdentityVerifierClient::new(e, &t.identity_verifier()).try_verify_identity(&account),
                Ok(Ok(()))
            )
    }

    pub fn book(e: &Env, token: Address) -> Option<Book> {
        st::try_book(e, &token)
    }

    pub fn round(e: &Env, token: Address, n: u32) -> Option<Round> {
        st::round(e, &token, n)
    }

    pub fn holder(e: &Env, token: Address, account: Address) -> Holder {
        st::holder(e, &token, &account)
    }

    /// True when this module is on all three hooks of `token`'s compliance
    /// contract. Deposits, claims and pushes all require it.
    pub fn is_hooked(e: &Env, token: Address) -> bool {
        let Some(compliance) = Self::bound_compliance(e, &token) else { return false };
        let c = ComplianceViewClient::new(e, &compliance);
        let me = e.current_contract_address();
        c.is_module_registered(&ComplianceHook::Transferred, &me)
            && c.is_module_registered(&ComplianceHook::Created, &me)
            && c.is_module_registered(&ComplianceHook::Destroyed, &me)
    }
}

impl PayoutsContract {
    fn bound_compliance(e: &Env, token: &Address) -> Option<Address> {
        let key = module_storage::ComplianceModuleStorageKey::Compliance(token.clone());
        let bound: Option<Address> = e.storage().persistent().get(&key);
        // The token must still route through the compliance contract this
        // module is bound to, or balance changes would go unseen.
        bound.filter(|c| RwaTokenClient::new(e, token).compliance() == *c)
    }

    fn require_hooked(e: &Env, token: &Address) {
        if !Self::is_hooked(e, token.clone()) {
            panic_with_error!(e, PayoutError::NotHooked);
        }
    }

    /// Pays `account` what it is owed. `strict` (claim) panics if the payout
    /// asset transfer fails; otherwise (push) the holder is skipped and its
    /// share stays owed.
    fn pay(e: &Env, token: &Address, account: &Address, strict: bool) -> i128 {
        let Some(mut book) = st::try_book(e, token) else { return 0 };
        let mut h = st::holder(e, token, account);
        let bal = RwaTokenClient::new(e, token).balance(account);
        st::settle(e, &book, &mut h, bal, bal);
        let amount = h.owed_mag / SCALE;
        if amount == 0 {
            st::set_holder(e, token, account, &h);
            return 0;
        }
        // Never pay out more than this token's own pool, even if its books
        // were somehow wrong: other tokens' funds sit in the same contract.
        if amount > book.pool {
            if strict {
                panic_with_error!(e, PayoutError::PoolShortfall);
            }
            return 0;
        }
        let asset = TokenClient::new(e, &book.asset);
        let me = e.current_contract_address();
        if strict {
            asset.transfer(&me, account, &amount);
        } else if asset.try_transfer(&me, account, &amount).is_err() {
            return 0;
        }
        h.owed_mag = st::sub(e, h.owed_mag, st::mul(e, amount, SCALE));
        book.pool = st::sub(e, book.pool, amount);
        book.total_paid = st::add(e, book.total_paid, amount);
        st::set_holder(e, token, account, &h);
        st::set_book(e, token, &book);
        PayoutClaimed { token: token.clone(), holder: account.clone(), amount }.publish(e);
        amount
    }

    /// One wallet's balance is about to change from `before` to `after`.
    fn touch(e: &Env, token: &Address, book: &Book, account: &Address, before: i128, after: i128) -> Holder {
        let mut h = st::holder(e, token, account);
        st::settle(e, book, &mut h, before, after);
        h
    }
}

#[contractimpl(contracttrait)]
impl AccessControl for PayoutsContract {}

#[contractimpl(contracttrait)]
impl ComplianceModule for PayoutsContract {
    fn on_transfer(
        e: &Env,
        from: AccountSnapshot,
        to: AccountSnapshot,
        amount: i128,
        kind: TransferKind,
        token: Address,
    ) {
        module_storage::get_compliance_address(e, &token).require_auth();
        let Some(mut book) = st::try_book(e, &token) else { return };

        if from.address == to.address {
            // A self-transfer leaves the balance where it was.
            let h = Self::touch(e, &token, &book, &from.address, from.balance, from.balance);
            st::set_holder(e, &token, &from.address, &h);
            return;
        }

        let mut hf = Self::touch(e, &token, &book, &from.address, from.balance, st::sub(e, from.balance, amount));
        let mut ht = Self::touch(e, &token, &book, &to.address, to.balance, st::add(e, to.balance, amount));

        if kind == TransferKind::Recovery {
            // Same investor, new wallet: unpaid payouts move with the tokens.
            ht.owed_mag = st::add(e, ht.owed_mag, hf.owed_mag);
            hf.owed_mag = 0;
        }
        if hf.excluded {
            book.excluded_supply = st::sub(e, book.excluded_supply, amount);
        }
        if ht.excluded {
            book.excluded_supply = st::add(e, book.excluded_supply, amount);
        }
        st::set_holder(e, &token, &from.address, &hf);
        st::set_holder(e, &token, &to.address, &ht);
        st::set_book(e, &token, &book);
    }

    fn on_created(e: &Env, to: AccountSnapshot, amount: i128, token: Address) {
        module_storage::get_compliance_address(e, &token).require_auth();
        let Some(mut book) = st::try_book(e, &token) else { return };
        let h = Self::touch(e, &token, &book, &to.address, to.balance, st::add(e, to.balance, amount));
        if h.excluded {
            book.excluded_supply = st::add(e, book.excluded_supply, amount);
            st::set_book(e, &token, &book);
        }
        st::set_holder(e, &token, &to.address, &h);
    }

    fn on_destroyed(e: &Env, from: AccountSnapshot, amount: i128, token: Address) {
        module_storage::get_compliance_address(e, &token).require_auth();
        let Some(mut book) = st::try_book(e, &token) else { return };
        let h = Self::touch(e, &token, &book, &from.address, from.balance, st::sub(e, from.balance, amount));
        if h.excluded {
            book.excluded_supply = st::sub(e, book.excluded_supply, amount);
            st::set_book(e, &token, &book);
        }
        st::set_holder(e, &token, &from.address, &h);
    }

    fn name(e: &Env) -> String {
        String::from_str(e, "SolidaraPayoutsModule")
    }

    #[only_admin]
    fn set_compliance_address(e: &Env, token: Address, compliance: Address, _operator: Address) {
        module_storage::set_compliance_address(e, &token, &compliance);
    }
}
