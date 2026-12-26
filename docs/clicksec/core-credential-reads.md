# Supported core credential reads

Single-node queries and collector offers validate their original core capability,
team, ready phase, retained inventory, database and all eight physical table
identities before obtaining credentials. Each caller also reads and validates the
owned encrypted secret and checks the current recipient key state.

Concurrent callers with the same verified team, capability, secret, wrapping
version, key identity, private-key path and exact ciphertext share only a pending
decrypt in the same crypto runtime. Different inputs never share. At most four
distinct decrypts can be pending; the existing global age process cap is unchanged.
The pending entry is removed on success or failure. The original plaintext buffer
is zeroed, and completed credentials are never cached for subsequent requests.
Reader and writer bindings continue to return their own copied credential fields.

This avoids redundant decryption exhausting the crypto process cap during normal
concurrent reads. It adds no retry, durable state, key generation or permission,
and does not bypass per-request validation or change retention and recovery. An
already admitted request is not a guarantee of retroactive revocation during its
execution; subsequent callers must pass the current key and capability checks.

`singleNodeHotCredentials.test.ts` exercises the real bounded age adapter with
controlled subprocess streams, concurrent reader/writer admission, changing
ciphertext, wrapping version and key identity/path, refusal controls, original
buffer clearing and failed-attempt cleanup.
These source tests do not establish native crypto, browser or cold-restore
acceptance; those require the actual pinned supported package.
