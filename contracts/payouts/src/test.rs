//! Tests run the payouts module against the real OpenZeppelin RWA token and
//! compliance contracts (vendor/), with a stand-in identity verifier whose
//! allow-list the tests control.

extern crate std;

use rwa_compliance_example::contract::{ComplianceContract, ComplianceContractClient};
use rwa_token_example::contract::{RWATokenContract, RWATokenContractClient};
use soroban_sdk::{
    contract, contractimpl, contracttype, testutils::Address as _, token::StellarAssetClient,
    token::TokenClient, vec, Address, Env, String,
};
use stellar_tokens::rwa::compliance::ComplianceHook;

use crate::{
    contract::{PayoutsContract, PayoutsContractClient},
    PayoutError,
};

// ---------- stand-in identity verifier ----------

#[contracttype]
enum VKey {
    Ok(Address),
    Recovery(Address),
}

#[contract]
pub struct MockVerifier;

#[contractimpl]
impl MockVerifier {
    pub fn set_verified(e: Env, account: Address, ok: bool) {
        e.storage().persistent().set(&VKey::Ok(account), &ok);
    }
    pub fn set_recovery(e: Env, old: Address, new: Address) {
        e.storage().persistent().set(&VKey::Recovery(old), &new);
    }
    pub fn verify_identity(e: Env, account: Address) {
        let ok: bool = e.storage().persistent().get(&VKey::Ok(account)).unwrap_or(false);
        if !ok {
            panic!("identity not verified");
        }
    }
    pub fn recovery_target(e: Env, old_account: Address) -> Option<Address> {
        e.storage().persistent().get(&VKey::Recovery(old_account))
    }
}

// ---------- fixture ----------

pub(crate) struct T<'a> {
    pub(crate) e: Env,
    pub(crate) mgr: Address,
    pub(crate) token: RWATokenContractClient<'a>,
    pub(crate) compliance: ComplianceContractClient<'a>,
    pub(crate) verifier: MockVerifierClient<'a>,
    pub(crate) payouts: PayoutsContractClient<'a>,
    pub(crate) usdc: TokenClient<'a>,
    pub(crate) usdc_admin: StellarAssetClient<'a>,
    pub(crate) issuer: Address,
}

/// One whole RWA token (7 decimals). Tests hold whole tokens: deposits need
/// at least one whole unit of eligible supply.
pub(crate) const U: i128 = 10_000_000;

const HOOKS: [ComplianceHook; 3] =
    [ComplianceHook::Transferred, ComplianceHook::Created, ComplianceHook::Destroyed];

pub(crate) fn setup<'a>() -> T<'a> {
    let e = Env::default();
    e.mock_all_auths();
    let admin = Address::generate(&e);
    let mgr = Address::generate(&e);

    let verifier_id = e.register(MockVerifier, ());
    let verifier = MockVerifierClient::new(&e, &verifier_id);
    let compliance_id = e.register(ComplianceContract, (admin.clone(), vec![&e, mgr.clone()]));
    let compliance = ComplianceContractClient::new(&e, &compliance_id);
    let token_id = e.register(
        RWATokenContract,
        (
            String::from_str(&e, "Harbor Street Duplex"),
            String::from_str(&e, "HSD"),
            admin.clone(),
            vec![&e, mgr.clone()],
            compliance_id.clone(),
            verifier_id.clone(),
        ),
    );
    let token = RWATokenContractClient::new(&e, &token_id);
    compliance.bind_token(&token_id, &mgr);

    let payouts_id = e.register(PayoutsContract, (admin.clone(), mgr.clone()));
    let payouts = PayoutsContractClient::new(&e, &payouts_id);
    payouts.set_compliance_address(&token_id, &compliance_id, &admin);
    for h in HOOKS {
        compliance.add_module_to(&h, &payouts_id, &mgr);
    }

    let usdc_issuer = Address::generate(&e);
    let sac = e.register_stellar_asset_contract_v2(usdc_issuer);
    // Revocable, like USDC: lets a test deauthorize a holder.
    sac.issuer().set_flag(soroban_sdk::testutils::IssuerFlags::RevocableFlag);
    let usdc = TokenClient::new(&e, &sac.address());
    let usdc_admin = StellarAssetClient::new(&e, &sac.address());
    payouts.configure(&token_id, &sac.address(), &mgr);

    // Deposits must come from a manager: the issuer.
    let issuer = mgr.clone();
    usdc_admin.mint(&issuer, &1_000_000_000_000);

    T { e, mgr, token, compliance, verifier, payouts, usdc, usdc_admin, issuer }
}

impl<'a> T<'a> {
    pub(crate) fn investor(&self) -> Address {
        let a = Address::generate(&self.e);
        self.verifier.set_verified(&a, &true);
        a
    }
    pub(crate) fn mint(&self, to: &Address, amount: i128) {
        self.token.mint(to, &(amount * U), &self.mgr);
    }
    pub(crate) fn deposit(&self, amount: i128) -> u32 {
        self.payouts.deposit(
            &self.token.address,
            &self.issuer,
            &amount,
            &String::from_str(&self.e, "rent"),
        )
    }
    pub(crate) fn claimable(&self, a: &Address) -> i128 {
        self.payouts.claimable(&self.token.address, a)
    }
    pub(crate) fn claim(&self, a: &Address) -> i128 {
        self.payouts.claim(&self.token.address, a)
    }
    pub(crate) fn pool(&self) -> i128 {
        self.payouts.book(&self.token.address).unwrap().pool
    }
}

// ---------- tests ----------

#[test]
fn deposit_is_shared_pro_rata_and_claimed() {
    let t = setup();
    let (alice, bob) = (t.investor(), t.investor());
    t.mint(&alice, 300);
    t.mint(&bob, 100);

    assert_eq!(t.deposit(1_000_0000000), 1);
    assert_eq!(t.claimable(&alice), 750_0000000);
    assert_eq!(t.claimable(&bob), 250_0000000);

    assert_eq!(t.claim(&alice), 750_0000000);
    assert_eq!(t.usdc.balance(&alice), 750_0000000);
    assert_eq!(t.claimable(&alice), 0);
    assert_eq!(t.pool(), 250_0000000);
    assert_eq!(t.payouts.try_claim(&t.token.address, &alice), Err(Ok(PayoutError::NothingToClaim.into())));
}

#[test]
fn transfers_settle_what_was_earned_before_them() {
    let t = setup();
    let (alice, bob) = (t.investor(), t.investor());
    t.mint(&alice, 300);
    t.mint(&bob, 100);
    t.deposit(1_000);
    t.token.transfer(&alice, &bob, &(100 * U)); // now 200 / 200
    t.deposit(1_000);

    assert_eq!(t.claimable(&alice), 750 + 500);
    assert_eq!(t.claimable(&bob), 250 + 500);
}

#[test]
fn self_transfer_changes_nothing() {
    let t = setup();
    let alice = t.investor();
    let bob = t.investor();
    t.mint(&alice, 100);
    t.mint(&bob, 100);
    t.deposit(1_000);
    t.token.transfer(&alice, &alice, &(60 * U));
    t.deposit(1_000);
    assert_eq!(t.claimable(&alice), 1_000);
    assert_eq!(t.claimable(&bob), 1_000);
}

#[test]
fn late_buyers_get_only_later_rounds_and_burns_stop_accrual() {
    let t = setup();
    let (alice, carol) = (t.investor(), t.investor());
    t.mint(&alice, 100);
    t.deposit(1_000);
    t.mint(&carol, 100);
    t.deposit(1_000);
    assert_eq!(t.claimable(&alice), 1_500);
    assert_eq!(t.claimable(&carol), 500);

    t.token.burn(&alice, &(100 * U), &t.mgr);
    t.deposit(1_000);
    assert_eq!(t.claimable(&alice), 1_500);
    assert_eq!(t.claimable(&carol), 1_500);
}

#[test]
fn frozen_wallet_cannot_collect_until_unfrozen() {
    let t = setup();
    let alice = t.investor();
    t.mint(&alice, 100);
    t.deposit(500);
    t.token.set_address_frozen(&alice, &true, &t.mgr);

    assert!(!t.payouts.can_claim(&t.token.address, &alice));
    assert_eq!(t.payouts.try_claim(&t.token.address, &alice), Err(Ok(PayoutError::HolderFrozen.into())));
    assert_eq!(t.payouts.push(&t.token.address, &vec![&t.e, alice.clone()], &t.mgr), 0);
    // It keeps earning while frozen: the tokens are still its.
    t.deposit(500);
    assert_eq!(t.claimable(&alice), 1_000);

    t.token.set_address_frozen(&alice, &false, &t.mgr);
    assert_eq!(t.claim(&alice), 1_000);
}

#[test]
fn unverified_wallet_cannot_collect() {
    let t = setup();
    let alice = t.investor();
    t.mint(&alice, 100);
    t.deposit(500);
    t.verifier.set_verified(&alice, &false);

    assert!(!t.payouts.can_claim(&t.token.address, &alice));
    assert!(t.payouts.try_claim(&t.token.address, &alice).is_err());
    assert_eq!(t.payouts.push(&t.token.address, &vec![&t.e, alice.clone()], &t.mgr), 0);
    assert_eq!(t.usdc.balance(&alice), 0);

    t.verifier.set_verified(&alice, &true);
    assert_eq!(t.claim(&alice), 500);
}

#[test]
fn push_pays_eligible_holders_and_skips_the_rest() {
    let t = setup();
    let (a, b, c) = (t.investor(), t.investor(), t.investor());
    for x in [&a, &b, &c] {
        t.mint(x, 100);
    }
    t.deposit(3_000);
    t.token.set_address_frozen(&c, &true, &t.mgr);
    let stranger = Address::generate(&t.e); // owed nothing, not verified
    let paid = t.payouts.push(&t.token.address, &vec![&t.e, a.clone(), b.clone(), c.clone(), stranger], &t.mgr);
    assert_eq!(paid, 2_000);
    assert_eq!(t.usdc.balance(&a), 1_000);
    assert_eq!(t.usdc.balance(&b), 1_000);
    assert_eq!(t.usdc.balance(&c), 0);
    assert_eq!(t.claimable(&c), 1_000);
}

#[test]
fn excluded_treasury_does_not_dilute_investors() {
    let t = setup();
    let treasury = t.investor();
    let alice = t.investor();
    t.mint(&treasury, 600);
    t.mint(&alice, 400);
    t.payouts.set_excluded(&t.token.address, &treasury, &true, &t.mgr);
    assert_eq!(t.payouts.book(&t.token.address).unwrap().excluded_supply, 600 * U);

    t.deposit(1_000);
    assert_eq!(t.claimable(&alice), 1_000);
    assert_eq!(t.claimable(&treasury), 0);

    // The treasury sells 200 units to bob; those start earning.
    let bob = t.investor();
    t.token.transfer(&treasury, &bob, &(200 * U));
    assert_eq!(t.payouts.book(&t.token.address).unwrap().excluded_supply, 400 * U);
    t.deposit(600);
    assert_eq!(t.claimable(&alice), 1_000 + 400);
    assert_eq!(t.claimable(&bob), 200);

    // Included again: it earns from here on, not retroactively.
    t.payouts.set_excluded(&t.token.address, &treasury, &false, &t.mgr);
    t.deposit(1_000);
    assert_eq!(t.claimable(&treasury), 400);
}

#[test]
fn recovered_wallet_takes_unpaid_payouts_along() {
    let t = setup();
    let lost = t.investor();
    let other = t.investor();
    t.mint(&lost, 100);
    t.mint(&other, 100);
    t.deposit(1_000);

    let fresh = t.investor();
    t.verifier.set_recovery(&lost, &fresh);
    assert!(t.token.recover_balance(&lost, &fresh, &t.mgr));

    assert_eq!(t.claimable(&lost), 0);
    assert_eq!(t.claimable(&fresh), 500);
    t.deposit(1_000);
    assert_eq!(t.claimable(&fresh), 1_000);
}

#[test]
fn forced_transfer_leaves_earned_payouts_with_the_old_holder() {
    let t = setup();
    let (a, b) = (t.investor(), t.investor());
    t.mint(&a, 100);
    t.deposit(1_000);
    t.token.forced_transfer(&a, &b, &(100 * U), &t.mgr);
    t.deposit(1_000);
    assert_eq!(t.claimable(&a), 1_000);
    assert_eq!(t.claimable(&b), 1_000);
}

#[test]
fn deposits_refuse_when_the_module_is_not_on_every_hook() {
    let t = setup();
    let a = t.investor();
    t.mint(&a, 100);
    t.compliance.remove_module_from(&ComplianceHook::Destroyed, &t.payouts.address, &t.mgr);
    assert!(!t.payouts.is_hooked(&t.token.address));
    let r = t.payouts.try_deposit(&t.token.address, &t.issuer, &100, &String::from_str(&t.e, "x"));
    assert_eq!(r, Err(Ok(PayoutError::NotHooked.into())));
}

#[test]
fn deposits_refuse_when_the_token_switches_compliance() {
    let t = setup();
    let a = t.investor();
    t.mint(&a, 100);
    let other = t.e.register(ComplianceContract, (t.mgr.clone(), vec![&t.e, t.mgr.clone()]));
    t.token.set_compliance(&other, &t.mgr);
    assert!(!t.payouts.is_hooked(&t.token.address));
}

#[test]
fn asset_is_locked_after_the_first_deposit_and_bad_amounts_fail() {
    let t = setup();
    let a = t.investor();
    t.mint(&a, 100);
    let other = Address::generate(&t.e);
    t.payouts.configure(&t.token.address, &t.usdc.address, &t.mgr); // still fine
    assert_eq!(
        t.payouts.try_deposit(&t.token.address, &t.issuer, &0, &String::from_str(&t.e, "x")),
        Err(Ok(PayoutError::InvalidAmount.into()))
    );
    t.deposit(10);
    assert_eq!(
        t.payouts.try_configure(&t.token.address, &other, &t.mgr),
        Err(Ok(PayoutError::AssetLocked.into()))
    );
}

#[test]
fn deposit_with_no_eligible_supply_fails() {
    let t = setup();
    let treasury = t.investor();
    t.mint(&treasury, 100);
    t.payouts.set_excluded(&t.token.address, &treasury, &true, &t.mgr);
    assert_eq!(
        t.payouts.try_deposit(&t.token.address, &t.issuer, &10, &String::from_str(&t.e, "x")),
        Err(Ok(PayoutError::NothingEligible.into()))
    );
}

#[test]
fn rounding_never_pays_more_than_was_deposited() {
    let t = setup();
    let hs: std::vec::Vec<Address> = (0..3).map(|_| t.investor()).collect();
    for h in &hs {
        t.mint(h, 1);
    }
    t.deposit(100); // 33.33 each
    for h in &hs {
        assert_eq!(t.claimable(h), 33);
    }
    t.deposit(2); // carried remainders add up: 100 + 2 = 102 = 34 each
    for h in &hs {
        assert_eq!(t.claimable(h), 34);
        t.claim(h);
    }
    assert_eq!(t.pool(), 0);
}

/// Random mints, transfers, burns, freezes, exclusions, deposits and claims.
/// After every step: nobody can claim more than the pool holds, and the pool
/// matches what the contract actually holds in USDC.
#[test]
fn random_walk_keeps_the_books_whole() {
    let t = setup();
    let hs: std::vec::Vec<Address> = (0..6).map(|_| t.investor()).collect();
    let mut seed: u64 = 0x5eed_1a2b_3c4d_5e6f;
    let mut rnd = |n: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % n
    };
    for h in &hs {
        t.mint(h, 1 + rnd(5_000) as i128);
    }
    let mut deposited = 0i128;
    let mut paid = 0i128;
    for step in 0..400 {
        let a = &hs[rnd(6) as usize];
        let b = &hs[rnd(6) as usize];
        match rnd(8) {
            // The token itself refuses some of these (e.g. a frozen wallet);
            // a refused step changes nothing, which the checks below confirm.
            0 => {
                let _ = t.token.try_mint(a, &((1 + rnd(1_000) as i128) * U), &t.mgr);
            }
            1 => {
                let bal = t.token.balance(a);
                if bal > 0 {
                    let _ = t.token.try_transfer(a, &soroban_sdk::MuxedAddress::from(b.clone()), &(1 + rnd(bal as u64) as i128));
                }
            }
            2 => {
                let bal = t.token.balance(a);
                if bal > 0 {
                    let _ = t.token.try_burn(a, &(1 + rnd(bal as u64) as i128), &t.mgr);
                }
            }
            3 => t.token.set_address_frozen(a, &(rnd(3) == 0), &t.mgr),
            4 => t.payouts.set_excluded(&t.token.address, a, &(rnd(4) == 0), &t.mgr),
            5 | 6 => {
                let amt = 1 + rnd(10_000_000) as i128;
                if t.payouts.try_deposit(&t.token.address, &t.issuer, &amt, &String::from_str(&t.e, "r")).is_ok() {
                    deposited += amt;
                }
            }
            _ => {
                if let Ok(Ok(x)) = t.payouts.try_claim(&t.token.address, a) {
                    paid += x;
                }
            }
        }
        let owed: i128 = hs.iter().map(|h| t.claimable(h)).sum();
        let pool = t.pool();
        assert!(owed <= pool, "step {step}: owed {owed} > pool {pool}");
        assert_eq!(pool, deposited - paid, "step {step}");
        assert_eq!(t.usdc.balance(&t.payouts.address), pool, "step {step}");
        // Rounding dust is at most one unit per holder per round.
        let book = t.payouts.book(&t.token.address).unwrap();
        assert!(pool - owed <= (hs.len() as i128 + 1) * (book.rounds as i128 + 1), "step {step}: dust");
    }
    assert!(deposited > 0 && paid > 0);
    let _ = &t.usdc_admin;
}

#[test]
fn only_a_manager_can_deposit() {
    let t = setup();
    let a = t.investor();
    t.mint(&a, 100);
    let outsider = Address::generate(&t.e);
    t.usdc_admin.mint(&outsider, &1_000);
    let r = t.payouts.try_deposit(&t.token.address, &outsider, &100, &String::from_str(&t.e, "x"));
    assert!(r.is_err());
    assert_eq!(t.usdc.balance(&outsider), 1_000);
}

#[test]
fn deposits_need_one_whole_eligible_unit() {
    let t = setup();
    let a = t.investor();
    t.token.mint(&a, &(U - 1), &t.mgr); // just under one whole token
    assert_eq!(
        t.payouts.try_deposit(&t.token.address, &t.issuer, &100, &String::from_str(&t.e, "x")),
        Err(Ok(PayoutError::NothingEligible.into()))
    );
    t.token.mint(&a, &1, &t.mgr);
    t.deposit(100);
    assert_eq!(t.claimable(&a), 100);
}

#[test]
fn claims_and_pushes_stop_while_the_module_is_unhooked() {
    let t = setup();
    let a = t.investor();
    t.mint(&a, 100);
    t.deposit(500);
    t.compliance.remove_module_from(&ComplianceHook::Transferred, &t.payouts.address, &t.mgr);
    assert_eq!(t.payouts.try_claim(&t.token.address, &a), Err(Ok(PayoutError::NotHooked.into())));
    assert_eq!(
        t.payouts.try_push(&t.token.address, &vec![&t.e, a.clone()], &t.mgr),
        Err(Ok(PayoutError::NotHooked.into()))
    );
    t.compliance.add_module_to(&ComplianceHook::Transferred, &t.payouts.address, &t.mgr);
    assert_eq!(t.claim(&a), 500);
}

#[test]
fn push_skips_a_holder_that_cannot_receive_the_asset() {
    let t = setup();
    let (a, b) = (t.investor(), t.investor());
    t.mint(&a, 100);
    t.mint(&b, 100);
    t.deposit(1_000);
    t.usdc_admin.set_authorized(&b, &false); // b can no longer receive USDC
    let paid = t.payouts.push(&t.token.address, &vec![&t.e, a.clone(), b.clone()], &t.mgr);
    assert_eq!(paid, 500);
    assert_eq!(t.usdc.balance(&a), 500);
    assert_eq!(t.claimable(&b), 500);
    assert_eq!(t.pool(), 500);
}

#[test]
fn a_huge_excluded_treasury_never_overflows() {
    let t = setup();
    let (treasury, a) = (t.investor(), t.investor());
    t.mint(&a, 1);
    t.mint(&treasury, 1);
    t.payouts.set_excluded(&t.token.address, &treasury, &true, &t.mgr);
    // A big deposit over a tiny eligible supply makes the accumulator large...
    t.deposit(100_000_000_000);
    // ...but the excluded treasury's balance never enters the multiplication.
    t.token.mint(&treasury, &(1_000_000_000 * U), &t.mgr);
    t.token.transfer(&treasury, &treasury, &U);
    assert_eq!(t.claimable(&treasury), 0);
    assert_eq!(t.claimable(&a), 100_000_000_000);
}

#[test]
fn a_deposit_that_would_overflow_later_hooks_is_refused() {
    let t = setup();
    let (treasury, a) = (t.investor(), t.investor());
    t.mint(&a, 1);
    t.mint(&treasury, 1_000_000_000_000); // 1e12 whole tokens, excluded
    t.payouts.set_excluded(&t.token.address, &treasury, &true, &t.mgr);
    t.usdc_admin.mint(&t.issuer, &1_000_000_000_000_000);
    // 1e15 over one eligible token: acc ≈ 1e26, and 1e19 total units × 1e26 overflows.
    assert_eq!(
        t.payouts.try_deposit(&t.token.address, &t.issuer, &1_000_000_000_000_000, &String::from_str(&t.e, "x")),
        Err(Ok(PayoutError::MathOverflow.into()))
    );
    t.deposit(1_000); // a normal deposit still works
    assert_eq!(t.claimable(&a), 1_000);
}

#[test]
fn push_skips_and_claim_refuses_a_shortfall_instead_of_overpaying() {
    // Corrupt the books on purpose: unhook, move units unseen, re-hook.
    let t = setup();
    let (a, b) = (t.investor(), t.investor());
    t.mint(&a, 100);
    t.mint(&b, 100);
    t.deposit(1_000);
    assert_eq!(t.claim(&a), 500);
    t.compliance.remove_module_from(&ComplianceHook::Transferred, &t.payouts.address, &t.mgr);
    t.token.transfer(&a, &b, &(100 * U)); // the module does not see this
    t.compliance.add_module_to(&ComplianceHook::Transferred, &t.payouts.address, &t.mgr);
    // b now looks owed 1,000 but the pool only holds 500.
    assert_eq!(t.claimable(&b), 1_000);
    assert_eq!(t.payouts.push(&t.token.address, &vec![&t.e, b.clone()], &t.mgr), 0);
    assert_eq!(t.payouts.try_claim(&t.token.address, &b), Err(Ok(PayoutError::PoolShortfall.into())));
    assert_eq!(t.pool(), 500);
    assert_eq!(t.usdc.balance(&t.payouts.address), 500);
}
