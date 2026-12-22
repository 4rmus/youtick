// Version only the map values. The root, key prefix, canonical ticket IDs, JSON,
// signatures and shared payment-reference index retain their original encodings.
use super::{
    parse_ed25519_key, CardTicketData, StorageKey, Ticket, TicketDevice, TicketRail, TicketStatus,
};
use near_sdk::borsh::{
    io::{self, Read, Write},
    BorshDeserialize, BorshSerialize,
};
use near_sdk::collections::LookupMap;
use near_sdk::json_types::{U128, U64};
use near_sdk::{near, AccountId};

#[near(serializers = [borsh])]
pub(super) struct TicketStore(LookupMap<String, Record>);

impl TicketStore {
    pub(super) fn new() -> Self {
        Self(LookupMap::new(StorageKey::TICKETS))
    }

    pub(super) fn get(&self, id: &str) -> Option<Ticket> {
        let key = id.to_owned();
        self.0.get(&key).map(|value| match value {
            Record::Legacy(ticket) => ticket,
            Record::V1(packed) => packed.expand(key),
        })
    }

    pub(super) fn insert(&mut self, id: &str, ticket: &Ticket) {
        assert_eq!(id, ticket.ticket_id);
        self.0
            .insert(&id.to_owned(), &Record::V1(PackedTicket::from(ticket)));
    }

    pub(super) fn remove(&mut self, id: &str) {
        self.0.remove(&id.to_owned());
    }
}

enum Record {
    Legacy(Ticket),
    V1(PackedTicket),
}

impl BorshSerialize for Record {
    fn serialize<W: Write>(&self, writer: &mut W) -> io::Result<()> {
        match self {
            Self::Legacy(ticket) => ticket.serialize(writer),
            Self::V1(value) => {
                1u8.serialize(writer)?;
                value.serialize(writer)
            }
        }
    }
}

impl BorshDeserialize for Record {
    fn deserialize_reader<R: Read>(reader: &mut R) -> io::Result<Self> {
        match u8::deserialize_reader(reader)? {
            1 => PackedTicket::deserialize_reader(reader).map(Self::V1),
            // Every original Ticket started with the Borsh length of its 64-byte hex ID.
            64 => {
                Ticket::deserialize_reader(&mut [64u8].as_slice().chain(reader)).map(Self::Legacy)
            }
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Unknown ticket format",
            )),
        }
    }
}

#[near(serializers = [borsh])]
struct PackedTicket {
    key: [u8; 32],
    publication: String,
    creator: AccountId,
    status: TicketStatus,
    purchased_at: U64,
    epoch: u32,
    devices: Vec<PackedDevice>,
    payment: Payment,
}

#[near(serializers = [borsh])]
struct PackedDevice {
    key: [u8; 32],
    certificate: [u8; 32],
    authorized_at: U64,
    expires_at: U64,
}

#[near(serializers = [borsh])]
enum Payment {
    Card {
        reference: [u8; 32],
        gross_minor: U64,
        currency: [u8; 3],
    },
    Crypto {
        gross: U128,
        vat: U128,
        platform: U128,
        creator: U128,
        vat_key_version: u32,
    },
}

// Market validates both the lower-case hex and the ISO currency before insertion.
fn digest(value: &str) -> [u8; 32] {
    assert_eq!(value.len(), 64);
    std::array::from_fn(|i| {
        u8::from_str_radix(&value[2 * i..2 * i + 2], 16).expect("Invalid stored digest")
    })
}

fn hex(bytes: [u8; 32]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(64);
    for byte in bytes {
        text.push(DIGITS[(byte >> 4) as usize] as char);
        text.push(DIGITS[(byte & 15) as usize] as char);
    }
    text
}

fn public_key(bytes: [u8; 32]) -> String {
    format!("ed25519:{}", near_sdk::bs58::encode(bytes).into_string())
}

impl From<&Ticket> for PackedTicket {
    fn from(t: &Ticket) -> Self {
        let payment = match (t.rail, &t.card) {
            (TicketRail::Card, Some(card)) => {
                assert_eq!(
                    (
                        t.gross_usdc_micro.0,
                        t.vat_usdc_micro.0,
                        t.platform_usdc_micro.0,
                        t.creator_usdc_micro.0,
                        t.vat_key_version
                    ),
                    (0, 0, 0, 0, 0)
                );
                Payment::Card {
                    reference: digest(&card.payment_reference_hmac),
                    gross_minor: card.gross_minor,
                    currency: card
                        .currency
                        .as_bytes()
                        .try_into()
                        .expect("Invalid currency"),
                }
            }
            (TicketRail::Crypto, None) => Payment::Crypto {
                gross: t.gross_usdc_micro,
                vat: t.vat_usdc_micro,
                platform: t.platform_usdc_micro,
                creator: t.creator_usdc_micro,
                vat_key_version: t.vat_key_version,
            },
            _ => panic!("Invalid ticket payment"),
        };
        Self {
            key: parse_ed25519_key(&t.ticket_public_key),
            publication: t.publication_id.clone(),
            creator: t.creator_id.clone(),
            status: t.status,
            purchased_at: t.purchased_at_ms,
            epoch: t.device_epoch,
            devices: t
                .devices
                .iter()
                .map(|d| PackedDevice {
                    key: parse_ed25519_key(&d.session_public_key),
                    certificate: digest(&d.certificate_sha256),
                    authorized_at: d.authorized_at_ms,
                    expires_at: d.expires_at_ms,
                })
                .collect(),
            payment,
        }
    }
}

impl PackedTicket {
    fn expand(self, ticket_id: String) -> Ticket {
        let mut ticket = Ticket {
            ticket_id,
            ticket_public_key: public_key(self.key),
            publication_id: self.publication,
            creator_id: self.creator,
            status: self.status,
            purchased_at_ms: self.purchased_at,
            device_epoch: self.epoch,
            devices: self
                .devices
                .into_iter()
                .map(|d| TicketDevice {
                    session_public_key: public_key(d.key),
                    certificate_sha256: hex(d.certificate),
                    authorized_at_ms: d.authorized_at,
                    expires_at_ms: d.expires_at,
                })
                .collect(),
            rail: TicketRail::Card,
            card: None,
            gross_usdc_micro: U128(0),
            vat_usdc_micro: U128(0),
            platform_usdc_micro: U128(0),
            creator_usdc_micro: U128(0),
            vat_key_version: 0,
        };
        match self.payment {
            Payment::Card {
                reference,
                gross_minor,
                currency,
            } => {
                ticket.card = Some(CardTicketData {
                    payment_reference_hmac: hex(reference),
                    gross_minor,
                    currency: String::from_utf8(currency.to_vec())
                        .expect("Invalid stored currency"),
                });
            }
            Payment::Crypto {
                gross,
                vat,
                platform,
                creator,
                vat_key_version,
            } => {
                ticket.rail = TicketRail::Crypto;
                ticket.gross_usdc_micro = gross;
                ticket.vat_usdc_micro = vat;
                ticket.platform_usdc_micro = platform;
                ticket.creator_usdc_micro = creator;
                ticket.vat_key_version = vat_key_version;
            }
        }
        ticket
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::{borsh::to_vec, test_utils::VMContextBuilder, testing_env};

    #[test]
    fn old_lookup_map_can_be_read_and_rewritten_without_changing_its_root() {
        testing_env!(VMContextBuilder::new().build());
        let mut original = LookupMap::<String, Ticket>::new(StorageKey::TICKETS);
        let id = super::super::hex_sha256(&[7; 32]);
        let mut ticket = Ticket {
            ticket_id: id.clone(),
            ticket_public_key: public_key([7; 32]),
            publication_id: "fixture".into(),
            creator_id: "artist.testnet".parse().unwrap(),
            rail: TicketRail::Crypto,
            status: TicketStatus::Purchased,
            gross_usdc_micro: U128(5_000_000),
            vat_usdc_micro: U128(800_000),
            platform_usdc_micro: U128(210_000),
            creator_usdc_micro: U128(3_990_000),
            vat_key_version: 9,
            purchased_at_ms: U64(123),
            device_epoch: 4,
            devices: vec![TicketDevice {
                session_public_key: public_key([0; 32]),
                certificate_sha256: "ab".repeat(32),
                authorized_at_ms: U64(123),
                expires_at_ms: U64(456),
            }],
            card: None,
        };
        original.insert(&id, &ticket);
        let card_id = super::super::hex_sha256(&[8; 32]);
        let mut card = Ticket {
            ticket_id: card_id.clone(),
            ticket_public_key: public_key([8; 32]),
            rail: TicketRail::Card,
            gross_usdc_micro: U128(0),
            vat_usdc_micro: U128(0),
            platform_usdc_micro: U128(0),
            creator_usdc_micro: U128(0),
            vat_key_version: 0,
            card: Some(CardTicketData {
                payment_reference_hmac: "ef".repeat(32),
                gross_minor: U64(26351),
                currency: "TRY".into(),
            }),
            ..ticket.clone()
        };
        original.insert(&card_id, &card);
        let root = to_vec(&original).unwrap();
        let mut current = TicketStore::try_from_slice(&root).unwrap();
        assert_eq!(current.get(&id).unwrap(), ticket);
        assert_eq!(current.get(&card_id).unwrap(), card);
        card.status = TicketStatus::Voided;
        card.devices.clear();
        current.insert(&card_id, &card);
        let mut current = TicketStore::try_from_slice(&root).unwrap();
        assert_eq!(current.get(&card_id).unwrap(), card);
        assert_eq!(current.get(&id).unwrap(), ticket);
        let before = near_sdk::env::storage_usage();
        ticket.status = TicketStatus::WatchedInEscrow;
        current.insert(&id, &ticket);
        assert!(near_sdk::env::storage_usage() < before);
        assert_eq!(current.get(&id).unwrap(), ticket);
        assert_eq!(to_vec(&current).unwrap(), root);
        assert!(Record::try_from_slice(&[2]).is_err());
    }
}
