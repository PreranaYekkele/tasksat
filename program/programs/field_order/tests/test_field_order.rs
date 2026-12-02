//! Tests for the field_order program.
//! LiteSVM runs a small Solana inside the test process, so no validator is needed.
//! Run from the `program` folder:  anchor test

use anchor_lang::prelude::{Clock, Pubkey};
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use field_order::{Order, OrderStatus, REVIEW_SECONDS};
use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const SOL: u64 = 1_000_000_000;
const PRICE: u64 = SOL / 20; // 0.05 SOL for one NDVI map
const DAY: i64 = 24 * 60 * 60;
const RESULT_URI: &str = "https://example.com/orders/1/ndvi.tif";

// ---------- helpers ----------

fn setup() -> LiteSVM {
    let mut svm = LiteSVM::new();
    let so = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/field_order.so");
    svm.add_program_from_file(field_order::ID, so)
        .expect("run `anchor build` first so the .so file exists");
    svm
}

fn wallet(svm: &mut LiteSVM) -> Keypair {
    let kp = Keypair::new();
    svm.airdrop(&kp.pubkey(), SOL).unwrap();
    kp
}

fn send(svm: &mut LiteSVM, ix: Instruction, signer: &Keypair) -> Result<(), String> {
    let tx = Transaction::new(&[signer], Message::new(&[ix], Some(&signer.pubkey())), svm.latest_blockhash());
    let result = svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?}", e.err));
    svm.expire_blockhash();
    result
}

fn now(svm: &LiteSVM) -> i64 {
    svm.get_sysvar::<Clock>().unix_timestamp
}

fn set_time(svm: &mut LiteSVM, t: i64) {
    let mut clock = svm.get_sysvar::<Clock>();
    clock.unix_timestamp = t;
    svm.set_sysvar::<Clock>(&clock);
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// Fingerprint of the real example field from the repo, the same file the Python pipeline reads.
fn field_hash() -> [u8; 32] {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../data/field.example.geojson");
    sha256(&std::fs::read(path).expect("data/field.example.geojson exists"))
}

/// Stand-in for the NDVI GeoTIFF the provider delivers.
fn ndvi_file() -> Vec<u8> {
    b"pretend this is output/ndvi.tif".to_vec()
}

fn order_address(customer: &Pubkey, order_id: u64) -> Pubkey {
    Pubkey::find_program_address(&[b"order", customer.as_ref(), &order_id.to_le_bytes()], &field_order::ID).0
}

fn read_order(svm: &LiteSVM, address: &Pubkey) -> Order {
    let account = svm.get_account(address).expect("order exists");
    Order::try_deserialize(&mut account.data.as_slice()).unwrap()
}

fn balance(svm: &LiteSVM, address: &Pubkey) -> u64 {
    svm.get_balance(address).unwrap_or(0)
}

// ---------- instructions ----------

fn place_ix(customer: &Pubkey, order: Pubkey, provider: Pubkey, deadline: i64) -> Instruction {
    Instruction {
        program_id: field_order::ID,
        accounts: field_order::accounts::PlaceOrder {
            customer: *customer,
            order,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: field_order::instruction::PlaceOrder {
            order_id: 1,
            provider,
            field_hash: field_hash(),
            price: PRICE,
            deadline,
        }
        .data(),
    }
}

fn deliver_ix(provider: &Pubkey, order: Pubkey) -> Instruction {
    Instruction {
        program_id: field_order::ID,
        accounts: field_order::accounts::Deliver { provider: *provider, order }.to_account_metas(None),
        data: field_order::instruction::Deliver { result_hash: sha256(&ndvi_file()), result_uri: RESULT_URI.into() }
            .data(),
    }
}

fn accept_ix(customer: &Pubkey, provider: Pubkey, order: Pubkey) -> Instruction {
    Instruction {
        program_id: field_order::ID,
        accounts: field_order::accounts::Accept { customer: *customer, provider, order }.to_account_metas(None),
        data: field_order::instruction::Accept {}.data(),
    }
}

fn claim_ix(provider: &Pubkey, order: Pubkey) -> Instruction {
    Instruction {
        program_id: field_order::ID,
        accounts: field_order::accounts::Claim { provider: *provider, order }.to_account_metas(None),
        data: field_order::instruction::Claim {}.data(),
    }
}

fn refund_ix(customer: &Pubkey, order: Pubkey) -> Instruction {
    Instruction {
        program_id: field_order::ID,
        accounts: field_order::accounts::Refund { customer: *customer, order }.to_account_metas(None),
        data: field_order::instruction::Refund {}.data(),
    }
}

/// A customer (farmer), a provider (runs the NDVI pipeline) and one open order due in 2 days.
struct World {
    svm: LiteSVM,
    customer: Keypair,
    provider: Keypair,
    order: Pubkey,
    deadline: i64,
}

fn world() -> World {
    let mut svm = setup();
    let customer = wallet(&mut svm);
    let provider = wallet(&mut svm);
    let order = order_address(&customer.pubkey(), 1);
    let deadline = now(&svm) + 2 * DAY;
    send(&mut svm, place_ix(&customer.pubkey(), order, provider.pubkey(), deadline), &customer).unwrap();
    World { svm, customer, provider, order, deadline }
}

// ---------- tests ----------

#[test]
fn placing_an_order_locks_payment_and_field_fingerprint() {
    let w = world();
    let o = read_order(&w.svm, &w.order);
    assert_eq!(o.status, OrderStatus::Open);
    assert_eq!(o.field_hash, field_hash(), "on-chain fingerprint = SHA-256 of the GeoJSON");
    assert_eq!(o.provider, w.provider.pubkey());
    assert!(balance(&w.svm, &w.order) >= PRICE, "payment is held by the order account");
}

#[test]
fn deadline_must_be_in_the_future() {
    let mut svm = setup();
    let customer = wallet(&mut svm);
    let provider = wallet(&mut svm);
    let order = order_address(&customer.pubkey(), 1);
    let past = now(&svm) - 1;
    assert!(send(&mut svm, place_ix(&customer.pubkey(), order, provider.pubkey(), past), &customer).is_err());
}

#[test]
fn full_flow_deliver_verify_accept() {
    let mut w = world();

    // Provider delivers the NDVI map.
    send(&mut w.svm, deliver_ix(&w.provider.pubkey(), w.order), &w.provider).unwrap();
    let o = read_order(&w.svm, &w.order);
    assert_eq!(o.status, OrderStatus::Delivered);
    assert_eq!(o.result_uri, RESULT_URI);

    // Customer downloads the file and checks its fingerprint against the chain.
    let downloaded = ndvi_file();
    assert_eq!(sha256(&downloaded), o.result_hash);

    // Customer accepts: the provider receives everything that was locked.
    let locked = balance(&w.svm, &w.order);
    let before = balance(&w.svm, &w.provider.pubkey());
    send(&mut w.svm, accept_ix(&w.customer.pubkey(), w.provider.pubkey(), w.order), &w.customer).unwrap();
    assert_eq!(balance(&w.svm, &w.provider.pubkey()), before + locked);
    assert_eq!(balance(&w.svm, &w.order), 0, "order account is closed");
}

#[test]
fn only_the_chosen_provider_can_deliver() {
    let mut w = world();
    let stranger = wallet(&mut w.svm);
    assert!(send(&mut w.svm, deliver_ix(&stranger.pubkey(), w.order), &stranger).is_err());
    assert_eq!(read_order(&w.svm, &w.order).status, OrderStatus::Open);
}

#[test]
fn accept_cannot_send_the_money_to_someone_else() {
    let mut w = world();
    send(&mut w.svm, deliver_ix(&w.provider.pubkey(), w.order), &w.provider).unwrap();
    let stranger = wallet(&mut w.svm);
    let result = send(&mut w.svm, accept_ix(&w.customer.pubkey(), stranger.pubkey(), w.order), &w.customer);
    assert!(result.is_err(), "has_one = provider blocks a different payout account");
}

#[test]
fn provider_can_claim_if_the_customer_goes_silent() {
    let mut w = world();
    send(&mut w.svm, deliver_ix(&w.provider.pubkey(), w.order), &w.provider).unwrap();
    let delivered_at = read_order(&w.svm, &w.order).delivered_at;

    set_time(&mut w.svm, delivered_at + REVIEW_SECONDS / 2);
    assert!(send(&mut w.svm, claim_ix(&w.provider.pubkey(), w.order), &w.provider).is_err(), "still in review");

    set_time(&mut w.svm, delivered_at + REVIEW_SECONDS + 1);
    send(&mut w.svm, claim_ix(&w.provider.pubkey(), w.order), &w.provider).unwrap();
    assert_eq!(balance(&w.svm, &w.order), 0);
}

#[test]
fn refund_after_deadline_if_nothing_was_delivered() {
    let mut w = world();
    assert!(send(&mut w.svm, refund_ix(&w.customer.pubkey(), w.order), &w.customer).is_err(), "too early");

    set_time(&mut w.svm, w.deadline + 1);
    // After the deadline the provider can no longer deliver...
    assert!(send(&mut w.svm, deliver_ix(&w.provider.pubkey(), w.order), &w.provider).is_err());

    // ...and the customer gets the money back.
    let locked = balance(&w.svm, &w.order);
    let before = balance(&w.svm, &w.customer.pubkey());
    send(&mut w.svm, refund_ix(&w.customer.pubkey(), w.order), &w.customer).unwrap();
    assert!(balance(&w.svm, &w.customer.pubkey()) > before + locked - 10_000);
    assert_eq!(balance(&w.svm, &w.order), 0);
}

#[test]
fn no_refund_once_the_map_was_delivered() {
    let mut w = world();
    send(&mut w.svm, deliver_ix(&w.provider.pubkey(), w.order), &w.provider).unwrap();
    set_time(&mut w.svm, w.deadline + 1);
    assert!(send(&mut w.svm, refund_ix(&w.customer.pubkey(), w.order), &w.customer).is_err());
}
