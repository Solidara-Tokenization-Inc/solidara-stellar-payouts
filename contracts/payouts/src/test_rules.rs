//! The payouts module alongside OpenZeppelin's T-REX compliance modules (v0.8.0, vendor/): an allowed-countries list
//! read from the real identity registry, a cap on what one investor may hold, and an initial lock-up on newly issued
//! tokens. Each rule is checked on its own, and the payouts ledger is checked to stay right around them: a transfer a
//! rule refuses changes nothing, and rent keeps reaching holders whose tokens are still locked.

extern crate std;

use compliance_country_allow::contract::{CountryAllowContract, CountryAllowContractClient};
use compliance_initial_lockup_period::contract::{InitialLockupPeriodContract, InitialLockupPeriodContractClient};
use compliance_max_balance::contract::{MaxBalanceContract, MaxBalanceContractClient};
use rwa_identity_registry_example::contract::{IdentityRegistryContract, IdentityRegistryContractClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    vec, Address, IntoVal,
};
use stellar_tokens::rwa::{
    compliance::ComplianceHook,
    identity_verification::identity_registry_storage::{CountryData, CountryRelation, IndividualCountryRelation},
};

use crate::test::{setup, T, U};

/// ISO 3166-1 numeric codes.
const ALLOWED: u32 = 840;
const NOT_ALLOWED: u32 = 276;
const MAX_HOLDING: i128 = 100 * U;
/// The lock-up module counts ledgers, not seconds: about 30 days at Stellar's ~5-second ledgers.
const LOCKUP_LEDGERS: u32 = 30 * 24 * 60 * 60 / 5;

struct Rules<'a> {
    t: T<'a>,
    irs: IdentityRegistryContractClient<'a>,
    country: CountryAllowContractClient<'a>,
}

fn setup_rules<'a>() -> Rules<'a> {
    let t = setup();
    let e = &t.e;
    let admin = Address::generate(e);
    let token = t.token.address.clone();
    let compliance = t.compliance.address.clone();

    let irs_id = e.register(IdentityRegistryContract, (admin.clone(), vec![e, t.mgr.clone()]));
    let irs = IdentityRegistryContractClient::new(e, &irs_id);

    let country_id = e.register(CountryAllowContract, (admin.clone(), t.mgr.clone()));
    let country = CountryAllowContractClient::new(e, &country_id);
    country.set_compliance_address(&token, &compliance, &admin);
    country.set_identity_registry_storage(&token, &irs_id, &t.mgr);
    country.add_allowed_country(&token, &ALLOWED, &t.mgr);
    for h in [ComplianceHook::Transferred, ComplianceHook::Created] {
        t.compliance.add_module_to(&h, &country_id, &t.mgr);
    }

    let max_id = e.register(MaxBalanceContract, (admin.clone(), t.mgr.clone()));
    let max = MaxBalanceContractClient::new(e, &max_id);
    max.set_compliance_address(&token, &compliance, &admin);
    max.set_identity_registry_storage(&token, &irs_id, &t.mgr);
    max.set_max_balance(&token, &MAX_HOLDING, &t.mgr);
    max.mark_preset_completed(&token, &t.mgr); // a new token: no existing holders to seed
    for h in [ComplianceHook::Transferred, ComplianceHook::Created, ComplianceHook::Destroyed] {
        t.compliance.add_module_to(&h, &max_id, &t.mgr);
    }

    let lock_id = e.register(InitialLockupPeriodContract, (admin.clone(), t.mgr.clone()));
    let lock = InitialLockupPeriodContractClient::new(e, &lock_id);
    lock.set_compliance_address(&token, &compliance, &admin);
    lock.set_lockup_period(&token, &LOCKUP_LEDGERS, &t.mgr);
    lock.mark_preset_completed(&token, &t.mgr);
    for h in [ComplianceHook::Transferred, ComplianceHook::Created, ComplianceHook::Destroyed] {
        t.compliance.add_module_to(&h, &lock_id, &t.mgr);
    }

    Rules { t, irs, country }
}

impl<'a> Rules<'a> {
    /// A verified investor whose identity says they live in `country`.
    fn investor_in(&self, country: u32) -> Address {
        let a = self.t.investor();
        let profile = CountryData {
            country: CountryRelation::Individual(IndividualCountryRelation::Residence(country)),
            metadata: None,
        };
        self.irs.add_identity(&a, &Address::generate(&self.t.e), &vec![&self.t.e, profile.into_val(&self.t.e)], &self.t.mgr);
        a
    }
    fn pass_lockup(&self) {
        let (seq, now) = (self.t.e.ledger().sequence(), self.t.e.ledger().timestamp());
        self.t.e.ledger().set_sequence_number(seq + LOCKUP_LEDGERS);
        self.t.e.ledger().set_timestamp(now + LOCKUP_LEDGERS as u64 * 5);
    }
}

#[test]
fn only_allowed_countries_can_receive() {
    let r = setup_rules();
    let (us, de) = (r.investor_in(ALLOWED), r.investor_in(NOT_ALLOWED));
    r.t.mint(&us, 50);
    assert!(r.t.token.try_mint(&de, &(10 * U), &r.t.mgr).is_err(), "issuance to a country not on the list");
    r.pass_lockup();
    assert!(r.t.token.try_transfer(&us, &de, &(10 * U)).is_err(), "transfer to a country not on the list");
    assert_eq!(r.t.token.balance(&us), 50 * U);
    assert_eq!(r.t.token.balance(&de), 0);

    // Allowing the country later lets the same investor in.
    r.country.add_allowed_country(&r.t.token.address, &NOT_ALLOWED, &r.t.mgr);
    r.t.token.transfer(&us, &de, &(10 * U));
    assert_eq!(r.t.token.balance(&de), 10 * U);
}

#[test]
fn no_investor_can_hold_more_than_the_cap() {
    let r = setup_rules();
    let (a, b) = (r.investor_in(ALLOWED), r.investor_in(ALLOWED));
    r.t.mint(&a, 100);
    assert!(r.t.token.try_mint(&a, &U, &r.t.mgr).is_err(), "issuance past the cap");
    r.t.mint(&b, 60);
    r.pass_lockup();
    assert!(r.t.token.try_transfer(&b, &a, &U).is_err(), "transfer past the cap");
    r.t.token.transfer(&a, &b, &(40 * U)); // b reaches the cap exactly
    assert_eq!(r.t.token.balance(&b), MAX_HOLDING);
}

#[test]
fn newly_issued_tokens_are_locked_for_the_period() {
    let r = setup_rules();
    let (a, b) = (r.investor_in(ALLOWED), r.investor_in(ALLOWED));
    r.t.mint(&a, 50);
    assert!(r.t.token.try_transfer(&a, &b, &(10 * U)).is_err(), "transfer during the lock-up");
    r.pass_lockup();
    r.t.token.transfer(&a, &b, &(10 * U));
    assert_eq!(r.t.token.balance(&b), 10 * U);
}

#[test]
fn rent_reaches_holders_while_their_tokens_are_locked() {
    let r = setup_rules();
    let (a, b) = (r.investor_in(ALLOWED), r.investor_in(ALLOWED));
    r.t.mint(&a, 75);
    r.t.mint(&b, 25);
    r.t.deposit(1_000_0000000);
    assert_eq!(r.t.claim(&a), 750_0000000);
    assert_eq!(r.t.claim(&b), 250_0000000);
    assert_eq!(r.t.usdc.balance(&a), 750_0000000);
}

#[test]
fn a_refused_transfer_changes_no_payout() {
    let r = setup_rules();
    let (a, b, de) = (r.investor_in(ALLOWED), r.investor_in(ALLOWED), r.investor_in(NOT_ALLOWED));
    r.t.mint(&a, 60);
    r.t.mint(&b, 40);
    r.t.deposit(1_000);
    r.pass_lockup();
    assert!(r.t.token.try_transfer(&a, &de, &(10 * U)).is_err());
    assert!(r.t.token.try_transfer(&b, &a, &(50 * U)).is_err()); // more than b holds; and past a's cap
    r.t.deposit(1_000);
    assert_eq!(r.t.claimable(&a), 600 + 600);
    assert_eq!(r.t.claimable(&b), 400 + 400);
    assert_eq!(r.t.claimable(&de), 0);
    assert_eq!(r.t.pool(), 2_000);
}
