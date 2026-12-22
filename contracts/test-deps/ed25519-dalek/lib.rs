pub use upstream::*;

// NEAR's sandbox passes a rand_core 0.6 generator to the 3.x signing API.
#[cfg(feature = "rand_core")]
pub struct SigningKey(upstream::SigningKey);

#[cfg(feature = "rand_core")]
impl SigningKey {
    pub fn generate<R: rand_core_compat::rand_core_0_6::CryptoRngCore + ?Sized>(
        rng: &mut R,
    ) -> Self {
        Self(upstream::SigningKey::generate(
            &mut rand_core_compat::Rng06(rng),
        ))
    }

    pub fn from_bytes(bytes: &SecretKey) -> Self {
        Self(upstream::SigningKey::from_bytes(bytes))
    }

    pub fn from_keypair_bytes(bytes: &[u8; KEYPAIR_LENGTH]) -> Result<Self, SignatureError> {
        upstream::SigningKey::from_keypair_bytes(bytes).map(Self)
    }
}

#[cfg(feature = "rand_core")]
impl core::ops::Deref for SigningKey {
    type Target = upstream::SigningKey;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}
