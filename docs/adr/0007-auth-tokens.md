# ADR-0007: Auth with short JWT access tokens + rotating refresh tokens

- Status: Accepted (fixed decision, details D3/D4 approved)

## Decision

- **Access token:** JWT HS256 (`jose`), 15 min, claims `sub`, `tid` (tenant), `role`, `iss`, `aud`. Lives only in browser memory. Verification pins `alg=HS256`, issuer and audience.
- **Refresh token:** opaque 256-bit random value. Only its SHA-256 is stored. Sent as cookie `rt`: `HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`; lasts 30 days.
- **Rotation:** every refresh marks the token used (atomic `UPDATE ... WHERE used_at IS NULL`) and issues a child in the same `family_id`.
- **Reuse detection:** presenting a used token (or losing the single-use race) revokes the _entire family_ and writes `auth.refresh_reuse_detected` to the audit log. The attacker and the victim both get logged out; the victim logs in again.
- **Passwords:** argon2id, m=19 MiB, t=2, p=1 (OWASP baseline). Max 128 chars to prevent hashing DoS. Unknown emails still run a dummy verify (timing parity), and the error is identical for unknown email and wrong password.
- **Logout:** revokes the family and clears the cookie. It is idempotent.

## Why HS256 and not asymmetric (D4)

There is one issuer and one verifier (the API). A keypair adds rotation ceremony for no gain. Revisit if other services need to verify tokens.

## Why opaque refresh tokens (D3)

They are revocable server-side, have no claims to leak, and a database lookup is needed anyway for rotation.

## Multi-tab grace window (added in Phase 1 review)

Reusing the **just-rotated parent within 10 s** (`REFRESH_REUSE_GRACE_SEC`) returns the **same** child token instead of tripping reuse detection. That covers two tabs or parallel requests refreshing at once. To return the same child without storing raw tokens, children are derived: `child = HMAC-SHA256("refresh-child-v1:" + secret, parent)`. Root tokens stay random. The window is measured on the DB clock. It does not apply if the family is revoked (logout or prior reuse detection), or if the child was revoked. Reuse **after** the window revokes the whole family as before.

Trade-off: an attacker who steals the parent and replays it within 10 s of the legit rotation also gets the child. That is the accepted cost of any grace window. It is bounded to 10 s, and the theft still becomes detectable on the next out-of-window reuse.
