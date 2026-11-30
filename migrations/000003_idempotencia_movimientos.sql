-- Additive migration. Historical requests cannot reliably be reconstructed
-- from mutable movements; NULL means unverified and must never imply a match.
ALTER TABLE claves_idempotencia ADD COLUMN solicitud_sha256 TEXT NULL
  CHECK (solicitud_sha256 IS NULL OR solicitud_sha256 ~ '^[a-f0-9]{64}$');
