use noid_poseidon2b::native::domain::TAG_TXROOT;
use noid_poseidon2b::native::{compress, compress_with_tag};
use noid_poseidon2b::primitives::{Address, Digest};
use noid_tx::native_assets::nft_market::{ListingDefinition, ListingState, NftMarketOpening};
use noid_tx::native_assets::wire::NativeIntent;
use noid_tx::native_assets::{native_creation_id, CollectionId, NativeOpening, NftItem};
use noid_tx::paged_spend::{validate_paged_spend, PagedSpendIntent};
use parano1d_authorization::native::header::{self, BlockHeader};
use serde::{Deserialize, Serialize};
use std::io::{self, Read};

const TX_TREE_LEAVES: usize = 256;
const TX_TREE_DEPTH: usize = 8;

#[derive(Deserialize)]
struct Summary {
    logical_txid: [u8; 32],
    #[allow(dead_code)]
    inputs: Vec<(u32, Address)>,
    #[allow(dead_code)]
    outputs: Vec<(u32, u64, Address)>,
    fee_micronoid: u64,
    confirmed_height: u64,
    confirmed_unix: u64,
}

#[derive(Deserialize)]
struct Receipt {
    construction_marker: u8,
    paged_spend: Vec<u8>,
    tx_index: u16,
    tx_count: u16,
    merkle_path: [[u8; 32]; TX_TREE_DEPTH],
    claimed_root: [u8; 32],
    claimed_height: u64,
    summary: Summary,
}

fn count_digest(tx_count: usize) -> Digest {
    let mut digest = [0u8; 32];
    digest[..16].copy_from_slice(&(tx_count as u128).to_le_bytes());
    digest
}

fn bind_tx_count(merkle_root: Digest, tx_count: usize) -> Digest {
    compress_with_tag(TAG_TXROOT, &merkle_root, &count_digest(tx_count))
}

fn root_from_hashes(tx_hashes: &[Digest]) -> Digest {
    if tx_hashes.is_empty() {
        return [0u8; 32];
    }
    assert!(tx_hashes.len() <= TX_TREE_LEAVES);
    let mut layer = vec![[0u8; 32]; TX_TREE_LEAVES];
    layer[..tx_hashes.len()].copy_from_slice(tx_hashes);
    while layer.len() > 1 {
        layer = layer
            .chunks_exact(2)
            .map(|pair| compress(&pair[0], &pair[1]))
            .collect();
    }
    bind_tx_count(layer[0], tx_hashes.len())
}

fn verify_path(
    leaf: Digest,
    path: &[Digest; TX_TREE_DEPTH],
    tx_index: usize,
    tx_count: usize,
    claimed_root: Digest,
) -> bool {
    if !(1..=TX_TREE_LEAVES).contains(&tx_count) || tx_index >= tx_count {
        return false;
    }
    let mut current = leaf;
    for (level, sibling) in path.iter().enumerate() {
        current = if (tx_index >> level) & 1 == 1 {
            compress(sibling, &current)
        } else {
            compress(&current, sibling)
        };
    }
    bind_tx_count(current, tx_count) == claimed_root
}

fn header_to_bytes(hdr: &BlockHeader) -> [u8; 212] {
    let mut out = [0u8; 212];
    out[0..32].copy_from_slice(&hdr.prev_block_hash);
    out[32..64].copy_from_slice(&hdr.state_root);
    out[64..96].copy_from_slice(&hdr.tx_root);
    out[96..104].copy_from_slice(&hdr.timestamp.to_le_bytes());
    out[104..112].copy_from_slice(&hdr.height.to_le_bytes());
    out[112..144].copy_from_slice(hdr.miner_address.as_bytes());
    out[144..160].copy_from_slice(&hdr.nonce.to_le_bytes());
    out[160..192].copy_from_slice(&hdr.difficulty_target);
    out[192..196].copy_from_slice(&hdr.log_slots.to_le_bytes());
    out[196..204].copy_from_slice(&hdr.active_slot_count.to_le_bytes());
    out[204..212].copy_from_slice(&hdr.alloc_counter.to_le_bytes());
    out
}

fn decode_digest(s: &str) -> Result<Digest, String> {
    let bytes = hex::decode(s.trim()).map_err(|e| format!("invalid hex digest: {e}"))?;
    bytes
        .try_into()
        .map_err(|_| "expected 32-byte digest".to_owned())
}

#[derive(Deserialize)]
struct LogicalTxidReq {
    intent_hex: String,
}

#[derive(Serialize)]
struct LogicalTxidResp {
    logical_txid: String,
    fee_micronoid: String,
}

#[derive(Deserialize)]
struct HeaderInfoReq {
    header_hex: String,
}

#[derive(Serialize)]
struct HeaderInfoResp {
    hash: String,
    prev_hash: String,
    tx_root: String,
    height: u64,
    timestamp: u64,
}

#[derive(Deserialize)]
struct BuildBlockReq {
    parent_header_hex: String,
    tx_hashes: Vec<String>,
}

#[derive(Serialize)]
struct BuildBlockResp {
    parent_hash: String,
    block_hash: String,
    height: u64,
    parent_height: u64,
    header_hex: String,
    tx_root: String,
    timestamp: u64,
}

#[derive(Deserialize)]
struct VerifyReceiptReq {
    receipt_hex: String,
    expected_height: u64,
    expected_tx_root: String,
    expected_txid: String,
}

#[derive(Serialize)]
struct VerifyReceiptResp {
    valid: bool,
    error: Option<String>,
    txid: Option<String>,
    height: Option<u64>,
    tx_index: Option<u16>,
    tx_count: Option<u16>,
    fee_micronoid: Option<String>,
    confirmed_unix: Option<u64>,
}

fn read_stdin() -> Result<String, String> {
    let mut buf = String::new();
    io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| format!("stdin read failed: {e}"))?;
    Ok(buf)
}

fn cmd_logical_txid() -> Result<String, String> {
    let req: LogicalTxidReq = serde_json::from_str(&read_stdin()?).map_err(|e| e.to_string())?;
    let bytes = hex::decode(req.intent_hex.trim()).map_err(|e| format!("invalid intent hex: {e}"))?;
    let intent = NativeIntent::from_bytes(&bytes).map_err(|e| e.to_string())?;
    let facts = intent.validate_structure().map_err(|e| e.to_string())?;
    serde_json::to_string(&LogicalTxidResp {
        logical_txid: hex::encode(facts.logical_txid.0),
        fee_micronoid: facts.fee.to_string(),
    })
    .map_err(|e| e.to_string())
}

fn cmd_header_info() -> Result<String, String> {
    let req: HeaderInfoReq = serde_json::from_str(&read_stdin()?).map_err(|e| e.to_string())?;
    let bytes = hex::decode(req.header_hex.trim()).map_err(|e| format!("invalid header hex: {e}"))?;
    let hdr = BlockHeader::from_bytes(&bytes)?;
    serde_json::to_string(&HeaderInfoResp {
        hash: hex::encode(header::block_id(&hdr)),
        prev_hash: hex::encode(hdr.prev_block_hash),
        tx_root: hex::encode(hdr.tx_root),
        height: hdr.height,
        timestamp: hdr.timestamp,
    })
    .map_err(|e| e.to_string())
}

fn cmd_build_block() -> Result<String, String> {
    let req: BuildBlockReq = serde_json::from_str(&read_stdin()?).map_err(|e| e.to_string())?;
    let parent_bytes =
        hex::decode(req.parent_header_hex.trim()).map_err(|e| format!("invalid parent hex: {e}"))?;
    let parent = BlockHeader::from_bytes(&parent_bytes)?;
    let parent_id = header::block_id(&parent);

    let mut digests = Vec::with_capacity(req.tx_hashes.len());
    for h in &req.tx_hashes {
        digests.push(decode_digest(h)?);
    }
    let tx_root = root_from_hashes(&digests);
    let height = parent.height.checked_add(1).ok_or("height overflow")?;
    let timestamp = parent.timestamp + 10;

    let child = BlockHeader {
        prev_block_hash: parent_id,
        state_root: parent.state_root,
        tx_root,
        timestamp,
        height,
        miner_address: parent.miner_address,
        nonce: parent.nonce + 1,
        difficulty_target: parent.difficulty_target,
        log_slots: parent.log_slots,
        active_slot_count: parent.active_slot_count,
        alloc_counter: parent.alloc_counter,
    };
    let child_bytes = header_to_bytes(&child);
    let child_id = header::block_id(&child);

    serde_json::to_string(&BuildBlockResp {
        parent_hash: hex::encode(parent_id),
        block_hash: hex::encode(child_id),
        height,
        parent_height: parent.height,
        header_hex: hex::encode(child_bytes),
        tx_root: hex::encode(tx_root),
        timestamp,
    })
    .map_err(|e| e.to_string())
}

fn invalid_receipt(msg: String) -> Result<String, String> {
    serde_json::to_string(&VerifyReceiptResp {
        valid: false,
        error: Some(msg),
        txid: None,
        height: None,
        tx_index: None,
        tx_count: None,
        fee_micronoid: None,
        confirmed_unix: None,
    })
    .map_err(|e| e.to_string())
}

fn cmd_verify_receipt() -> Result<String, String> {
    let req: VerifyReceiptReq = serde_json::from_str(&read_stdin()?).map_err(|e| e.to_string())?;
    let expected_root = decode_digest(&req.expected_tx_root)?;
    let expected_txid = decode_digest(&req.expected_txid)?;

    let bytes = match hex::decode(req.receipt_hex.trim()) {
        Ok(b) => b,
        Err(e) => return invalid_receipt(format!("invalid receipt hex: {e}")),
    };
    let receipt: Receipt = match bincode::deserialize(&bytes) {
        Ok(r) => r,
        Err(e) => return invalid_receipt(format!("invalid receipt bincode: {e}")),
    };

    if receipt.construction_marker != 2 {
        return invalid_receipt("unexpected receipt construction_marker".into());
    }
    if !receipt.paged_spend.starts_with(b"NAR1") {
        return invalid_receipt("receipt paged_spend missing NAR1 prefix".into());
    }
    if receipt.claimed_height != req.expected_height {
        return invalid_receipt(format!(
            "claimed_height {} != expected {}",
            receipt.claimed_height, req.expected_height
        ));
    }
    if receipt.claimed_root != expected_root {
        return invalid_receipt("claimed_root mismatch".into());
    }
    if receipt.summary.logical_txid != expected_txid {
        return invalid_receipt("summary logical_txid mismatch".into());
    }
    if receipt.summary.confirmed_height != req.expected_height {
        return invalid_receipt("summary confirmed_height mismatch".into());
    }
    if !verify_path(
        receipt.summary.logical_txid,
        &receipt.merkle_path,
        receipt.tx_index as usize,
        receipt.tx_count as usize,
        receipt.claimed_root,
    ) {
        return invalid_receipt("merkle path verification failed".into());
    }

    serde_json::to_string(&VerifyReceiptResp {
        valid: true,
        error: None,
        txid: Some(hex::encode(receipt.summary.logical_txid)),
        height: Some(receipt.claimed_height),
        tx_index: Some(receipt.tx_index),
        tx_count: Some(receipt.tx_count),
        fee_micronoid: Some(receipt.summary.fee_micronoid.to_string()),
        confirmed_unix: Some(receipt.summary.confirmed_unix),
    })
    .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct BumpPlanReq {
    parent_header_hex: String,
    owner: String,
    chain_id: String,
    epoch_anchor: String,
    request_json: String,
    unsigned_intent_hex: String,
    nonce: u32,
}

#[derive(Serialize)]
struct BumpPlanResp {
    unsigned_intent_hex: String,
    intent_id: String,
    plan_id: String,
}

#[derive(Deserialize)]
struct PagedTxidReq {
    intent_hex: String,
}

#[derive(Serialize)]
struct PagedTxInputDto {
    slot_index: u32,
    amount: String,
    creation_id: String,
}

#[derive(Serialize)]
struct PagedTxOutputDto {
    slot_index: u32,
    amount: String,
    owner: String,
}

#[derive(Serialize)]
struct PagedTxidResp {
    logical_txid: String,
    fee_micronoid: String,
    input_owner: String,
    inputs: Vec<PagedTxInputDto>,
    outputs: Vec<PagedTxOutputDto>,
}

#[derive(Deserialize)]
struct NativeNftHoldingReq {
    collection_id: String,
    serial: u64,
    owner: String,
    metadata_hash: String,
    slot_index: u32,
    sequence: u64,
    #[serde(default)]
    unlock_height: u64,
}

#[derive(Deserialize)]
struct NativeListingHoldingReq {
    collection_id: String,
    serial: u64,
    seller: String,
    ask_micronoid: u64,
    expiry_height: u64,
    metadata_hash: String,
    slot_index: u32,
    sequence: u64,
    source_sequence: u64,
}

#[derive(Serialize)]
struct NativeHoldingDto {
    root: String,
    kind: u16,
    opening_hex: String,
    dependency_hex: Option<String>,
    slot_index: u32,
    creation_id: String,
    amount_micronoid: String,
    unlock_height: u64,
    reserved: bool,
}

fn cmd_paged_txid() -> Result<String, String> {
    let req: PagedTxidReq = serde_json::from_str(&read_stdin()?).map_err(|e| e.to_string())?;
    let bytes = hex::decode(req.intent_hex.trim()).map_err(|e| format!("invalid intent hex: {e}"))?;
    let intent = PagedSpendIntent::from_bytes(&bytes).map_err(|e| e.to_string())?;
    let facts = validate_paged_spend(&intent.pages).map_err(|e| e.to_string())?;
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    for page in &intent.pages {
        for (_, inp) in page.body.live_inputs() {
            inputs.push(PagedTxInputDto {
                slot_index: inp.slot_index,
                amount: inp.amount.to_string(),
                creation_id: inp.creation_id.to_string(),
            });
        }
        for (_, out) in page.body.live_outputs() {
            outputs.push(PagedTxOutputDto {
                slot_index: out.slot_index,
                amount: out.amount.to_string(),
                owner: out.owner.to_bech32(),
            });
        }
    }
    serde_json::to_string(&PagedTxidResp {
        logical_txid: hex::encode(facts.logical_txid.0),
        fee_micronoid: facts.fee.to_string(),
        input_owner: facts.input_owner.to_bech32(),
        inputs,
        outputs,
    })
    .map_err(|e| e.to_string())
}

fn cmd_native_nft_holding() -> Result<String, String> {
    let req: NativeNftHoldingReq =
        serde_json::from_str(&read_stdin()?).map_err(|e| e.to_string())?;
    let collection_id = decode_digest(&req.collection_id)?;
    let owner = Address::parse(req.owner.trim()).map_err(|e| e.to_string())?;
    let metadata = decode_digest(&req.metadata_hash)?;
    let creation_id = native_creation_id(req.sequence).map_err(|e| e.to_string())?;
    let opening = NativeOpening::NftItem(NftItem {
        collection: CollectionId(collection_id),
        owner,
        metadata,
        serial: req.serial,
        unlock_height: req.unlock_height,
    });
    let opening_bytes = opening.to_bytes().map_err(|e| e.to_string())?;
    serde_json::to_string(&NativeHoldingDto {
        root: hex::encode(opening.root().0),
        kind: opening.kind() as u16,
        opening_hex: hex::encode(opening_bytes),
        dependency_hex: None,
        slot_index: req.slot_index,
        creation_id: creation_id.to_string(),
        amount_micronoid: opening.amount_micronoid().to_string(),
        unlock_height: opening.unlock_height(),
        reserved: false,
    })
    .map_err(|e| e.to_string())
}

fn cmd_native_listing_holding() -> Result<String, String> {
    let req: NativeListingHoldingReq =
        serde_json::from_str(&read_stdin()?).map_err(|e| e.to_string())?;
    let collection_id = decode_digest(&req.collection_id)?;
    let seller = Address::parse(req.seller.trim()).map_err(|e| e.to_string())?;
    let metadata = decode_digest(&req.metadata_hash)?;
    let creation_id = native_creation_id(req.sequence).map_err(|e| e.to_string())?;
    let source_creation_id = native_creation_id(req.source_sequence).map_err(|e| e.to_string())?;
    let def = ListingDefinition {
        collection: CollectionId(collection_id),
        seller,
        metadata,
        serial: req.serial,
        source_creation_id,
        ask: req.ask_micronoid,
        expiry_height: req.expiry_height,
    };
    let state = ListingState::initial(def).map_err(|e| e.to_string())?;
    let def_opening = NativeOpening::NftMarket(NftMarketOpening::Definition(def));
    let listing_opening = NativeOpening::NftMarket(NftMarketOpening::Listing(state));
    let opening_bytes = listing_opening.to_bytes().map_err(|e| e.to_string())?;
    let dep_bytes = def_opening.to_bytes().map_err(|e| e.to_string())?;
    serde_json::to_string(&NativeHoldingDto {
        root: hex::encode(listing_opening.root().0),
        kind: listing_opening.kind() as u16,
        opening_hex: hex::encode(opening_bytes),
        dependency_hex: Some(hex::encode(dep_bytes)),
        slot_index: req.slot_index,
        creation_id: creation_id.to_string(),
        amount_micronoid: listing_opening.amount_micronoid().to_string(),
        unlock_height: listing_opening.unlock_height(),
        reserved: false,
    })
    .map_err(|e| e.to_string())
}

fn cmd_bump_plan() -> Result<String, String> {
    let req: BumpPlanReq = serde_json::from_str(&read_stdin()?).map_err(|e| e.to_string())?;
    let parent_bytes =
        hex::decode(req.parent_header_hex.trim()).map_err(|e| format!("invalid parent hex: {e}"))?;
    let parent = BlockHeader::from_bytes(&parent_bytes)?;
    let owner = Address::parse(req.owner.trim()).map_err(|e| e.to_string())?;
    let chain = decode_digest(&req.chain_id)?;
    let epoch = decode_digest(&req.epoch_anchor)?;
    let intent_bytes = hex::decode(req.unsigned_intent_hex.trim())
        .map_err(|e| format!("invalid unsigned_intent_hex: {e}"))?;

    let mut intent = NativeIntent::from_bytes(&intent_bytes).map_err(|e| e.to_string())?;
    if intent.pages.len() < 2 {
        return Err("expected at least 2 pages in native intent".into());
    }
    let body = &mut intent.pages[1].body;
    // Bump the last live output's slot_index so logical_txid changes while keeping
    // collection_id, amounts, owners, openings, and fee completely untouched.
    let live_out_count = body.live_output_count();
    if live_out_count == 0 {
        return Err("expected at least 1 live output in page 1".into());
    }
    let out_idx = live_out_count - 1;
    let base_slot = body.outputs[out_idx].slot_index;
    body.outputs[out_idx].slot_index = base_slot.wrapping_add(req.nonce.saturating_mul(100) + 17);

    let candidate_height = parent.height.checked_add(1).ok_or("height overflow")?;
    let facts = intent
        .checked(chain, candidate_height)
        .map_err(|e| e.to_string())?;
    let new_intent_bytes = intent.to_bytes().map_err(|e| e.to_string())?;

    let request_bytes = req.request_json.as_bytes();
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"NOIDNativeClientPlan1");
    hasher.update(&parent_bytes);
    hasher.update(&owner.0);
    hasher.update(&epoch);
    hasher.update(&(request_bytes.len() as u32).to_le_bytes());
    hasher.update(request_bytes);
    hasher.update(&new_intent_bytes);
    let plan_id = hex::encode(hasher.finalize().as_bytes());

    serde_json::to_string(&BumpPlanResp {
        unsigned_intent_hex: hex::encode(&new_intent_bytes),
        intent_id: hex::encode(facts.pages.logical_txid.0),
        plan_id,
    })
    .map_err(|e| e.to_string())
}

fn main() {
    let sub = std::env::args().nth(1).unwrap_or_default();
    let res = match sub.as_str() {
        "logical-txid" => cmd_logical_txid(),
        "header-info" => cmd_header_info(),
        "build-block" => cmd_build_block(),
        "verify-receipt" => cmd_verify_receipt(),
        "bump-plan" => cmd_bump_plan(),
        "paged-txid" => cmd_paged_txid(),
        "native-nft-holding" => cmd_native_nft_holding(),
        "native-listing-holding" => cmd_native_listing_holding(),
        _ => Err(format!(
            "usage: e2e-chain-helper <logical-txid|header-info|build-block|verify-receipt|bump-plan|paged-txid|native-nft-holding|native-listing-holding>"
        )),
    };
    match res {
        Ok(json) => println!("{json}"),
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    }
}
