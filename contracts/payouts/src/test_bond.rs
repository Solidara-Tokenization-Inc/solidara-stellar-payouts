//! Bond terms: coupons are ordinary payouts; at maturity the principal is repaid
//! pro rata through the same engine and the book closes.
use soroban_sdk::{testutils::Ledger, String};

use crate::test::{setup, U};
use crate::PayoutError;

const DAY: u64 = 86_400;

#[test]
fn coupons_then_principal_at_maturity() {
    let t = setup();
    let (alice, bob) = (t.investor(), t.investor());
    t.mint(&alice, 300);
    t.mint(&bob, 100);
    let start = t.e.ledger().timestamp();
    // 400 bonds of 100 USDC each (USDC has 7 decimals here): principal 100_0000000 per whole unit.
    t.payouts.set_terms(&t.token.address, &(start + 365 * DAY), &100_0000000, &t.mgr);
    let terms = t.payouts.terms(&t.token.address).unwrap();
    assert_eq!((terms.principal_per_unit, terms.matured_round), (100_0000000, 0));

    // A 5% coupon on 40,000 USDC = 2,000 USDC, paid as a normal round.
    t.deposit(2_000_0000000);
    assert_eq!(t.claimable(&alice), 1_500_0000000);

    // Too early to repay.
    assert_eq!(
        t.payouts.try_mature(&t.token.address, &t.issuer, &String::from_str(&t.e, "principal")),
        Err(Ok(PayoutError::NotYetMature.into()))
    );

    t.e.ledger().with_mut(|l| l.timestamp = start + 365 * DAY);
    let before = t.usdc.balance(&t.issuer);
    let n = t.payouts.mature(&t.token.address, &t.issuer, &String::from_str(&t.e, "principal"));
    assert_eq!(n, 2);
    // The issuer paid exactly 400 × 100 USDC.
    assert_eq!(before - t.usdc.balance(&t.issuer), 40_000_0000000);
    // Alice: her coupon plus 300 × 100 principal; Bob likewise.
    assert_eq!(t.claim(&alice), 1_500_0000000 + 30_000_0000000);
    assert_eq!(t.claim(&bob), 500_0000000 + 10_000_0000000);
    let terms = t.payouts.terms(&t.token.address).unwrap();
    assert_eq!((terms.matured_round, terms.matured_at), (2, start + 365 * DAY));
}

#[test]
fn a_matured_bond_takes_no_more_payouts_or_terms() {
    let t = setup();
    let alice = t.investor();
    t.mint(&alice, 10);
    t.e.ledger().with_mut(|l| l.timestamp = 1_000);
    let now = t.e.ledger().timestamp();
    t.payouts.set_terms(&t.token.address, &now, &50_0000000, &t.mgr);
    t.payouts.mature(&t.token.address, &t.issuer, &String::from_str(&t.e, "p"));
    let memo = String::from_str(&t.e, "x");
    assert_eq!(t.payouts.try_mature(&t.token.address, &t.issuer, &memo), Err(Ok(PayoutError::AlreadyMatured.into())));
    assert_eq!(t.payouts.try_deposit(&t.token.address, &t.issuer, &100, &memo), Err(Ok(PayoutError::AlreadyMatured.into())));
    assert_eq!(
        t.payouts.try_set_terms(&t.token.address, &(now + DAY), &1, &t.mgr),
        Err(Ok(PayoutError::AlreadyMatured.into()))
    );
    // Whoever buys the token afterwards gets nothing; Alice keeps what she's owed.
    let bob = t.investor();
    t.token.transfer(&alice, &bob, &(10 * U));
    assert_eq!(t.claimable(&bob), 0);
    assert_eq!(t.claim(&alice), 500_0000000);
}

#[test]
fn only_a_manager_repays_and_terms_need_sane_values() {
    let t = setup();
    let alice = t.investor();
    t.mint(&alice, 10);
    let memo = String::from_str(&t.e, "p");
    assert_eq!(t.payouts.try_mature(&t.token.address, &t.issuer, &memo), Err(Ok(PayoutError::NoTerms.into())));
    assert_eq!(t.payouts.try_set_terms(&t.token.address, &1, &0, &t.mgr), Err(Ok(PayoutError::InvalidAmount.into())));
    t.payouts.set_terms(&t.token.address, &1, &1_0000000, &t.mgr);
    // Someone without the manager role can't repay (or set terms).
    assert!(t.payouts.try_mature(&t.token.address, &alice, &memo).is_err());
    assert!(t.payouts.try_set_terms(&t.token.address, &1, &1, &alice).is_err());
}

#[test]
fn excluded_treasury_units_are_not_repaid() {
    let t = setup();
    let (alice, treasury) = (t.investor(), t.investor());
    t.mint(&alice, 100);
    t.mint(&treasury, 900);
    t.payouts.set_excluded(&t.token.address, &treasury, &true, &t.mgr);
    t.e.ledger().with_mut(|l| l.timestamp = 1_000);
    let now = t.e.ledger().timestamp();
    t.payouts.set_terms(&t.token.address, &now, &10_0000000, &t.mgr);
    let before = t.usdc.balance(&t.issuer);
    t.payouts.mature(&t.token.address, &t.issuer, &String::from_str(&t.e, "p"));
    // Only the 100 units investors hold are repaid; unsold units aren't.
    assert_eq!(before - t.usdc.balance(&t.issuer), 1_000_0000000);
    assert_eq!(t.claim(&alice), 1_000_0000000);
    assert_eq!(t.claimable(&treasury), 0);
}
