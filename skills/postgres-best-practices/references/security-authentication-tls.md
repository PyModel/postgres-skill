---
title: Harden Authentication, pg_hba.conf, Passwords, OAuth, and TLS
impact: HIGH
impactDescription: Prevents credential theft, downgrade and MITM attacks, and accidental trust/MD5 logins
tags: authentication, pg-hba, scram-sha-256, md5, channel-binding, oauth, tls, ssl, sni, pg-hosts-conf, clientcert, radius, connection-limits
---

## Harden Authentication, `pg_hba.conf`, Passwords, OAuth, and TLS

Authentication is decided by the **first** matching `pg_hba.conf` line, then by the method on that line. A stray `trust` line above a strict one, an MD5 hash, or `sslmode=require` without certificate verification undoes every other control. Use SCRAM or certificates over verified TLS, and order HBA lines from most to least specific.

### 1. `pg_hba.conf`: First Match Wins

**Incorrect (broad line first; strict line below is never reached):**

```text
# TYPE   DATABASE  USER       ADDRESS        METHOD
host     all       all        0.0.0.0/0      md5
hostssl  appdb     app_login  10.0.0.0/8     scram-sha-256
local    all       all                       trust
```

**Correct (specific → general, TLS-only remote, explicit reject at the end):**

```text
# TYPE     DATABASE     USER          ADDRESS          METHOD          OPTIONS
local      all          postgres                       peer
hostssl    appdb        app_login     10.0.0.0/8       scram-sha-256
hostssl    appdb        +ops_admins   10.20.0.0/16     cert            clientcert=verify-full
hostssl    replication  replicator    10.0.1.0/24      scram-sha-256
hostnossl  all          all           0.0.0.0/0        reject
hostnossl  all          all           ::/0             reject
host       all          all           0.0.0.0/0        reject
```

- `hostssl` matches only TLS connections; `hostnossl` + `reject` closes the plaintext path explicitly.
- `+role` matches members of a role; `@file` includes a list. Prefer group roles over listing users.
- Edit, then `SELECT pg_reload_conf();` and inspect `SELECT * FROM pg_hba_file_rules WHERE error IS NOT NULL;` **before** you disconnect. A reload with errors keeps the old rules.
- Never use `trust` outside single-user local maintenance; never `password` (cleartext).

### 2. Passwords: SCRAM, Not MD5

```sql
-- postgresql.conf: password_encryption = 'scram-sha-256'   (default since PG 14)
-- Find roles still stored as MD5 (superuser):
SELECT rolname FROM pg_authid WHERE rolpassword LIKE 'md5%';
-- Re-set each password so it is re-hashed with SCRAM (use psql \password, never a logged literal):
-- \password app_login
```

| Version | MD5 status |
|---------|-----------|
| PG 14+ | `scram-sha-256` is the default `password_encryption` |
| PG 18 | MD5 passwords **deprecated**; `CREATE/ALTER ROLE` warns when setting one |
| PG 19 | Also warns after each successful MD5 **login**; silence with `md5_password_warnings = off` (don't) |

- An HBA line with `md5` still accepts SCRAM-hashed passwords; switch lines to `scram-sha-256` once no MD5 hashes remain.
- **Channel binding:** clients set `channel_binding=require` (libpq) with SCRAM over TLS, so a MITM terminating TLS can't relay the SCRAM exchange.
- **Expiry:** `CREATE ROLE ... VALID UNTIL '2027-06-30'`; PG 19 warns on login when expiry is within `password_expiration_warning_threshold` (default 7 days).
- **Complexity & secret hygiene:** PostgreSQL does not enforce password complexity natively; preload the `passwordcheck` contrib module (`shared_preload_libraries = 'passwordcheck'`) or enforce complexity in your IAM/provisioning pipeline. Keep credentials out of source code and hardcoded DSNs — use a secret manager, environment variables, or `.pgpass` (`0600`).
- `scram_iterations` (PG 16+, default 4096) only affects passwords set after the change.
- Never put passwords in SQL literals that land in logs or `pg_stat_statements`; use `\password` or a client-side pre-hashed SCRAM verifier.

### 3. OAuth 2.0 (PG 18+)

```text
# pg_hba.conf — bearer tokens are cleartext secrets: hostssl only
hostssl  appdb  all  10.0.0.0/8  oauth  issuer="https://idp.example.com" scope="openid postgres" map=oauthmap
```

- Server needs `oauth_validator_libraries` (postgresql.conf). Empty (default) refuses OAuth. **No validator ships with PostgreSQL**: install one from your IdP vendor or write one. With several libraries, each HBA line needs `validator=`.
- `issuer` must exactly match the IdP discovery document and the client's `oauth_issuer`. Use `map=` (pg_ident) or `delegate_ident_mapping=1` (not both).
- Client libpq needs `--with-libcurl` builds for the built-in device flow.
- PG 19: validator-specific HBA options (`validator.<opt>`), libpq `oauth_ca_file` / `PGOAUTHCAFILE`, and validators can report failure details.

### 4. TLS: Encrypt and Verify

```text
# postgresql.conf
ssl = on
ssl_cert_file = 'server.crt'
ssl_key_file  = 'server.key'
ssl_ca_file   = 'root.crt'            # needed to verify client certs
ssl_min_protocol_version = 'TLSv1.2'  # default since PG 13; set TLSv1.3 if all clients support it
```

| Client `sslmode` | Encrypts | Verifies CA | Verifies hostname | Use |
|------------------|----------|-------------|-------------------|-----|
| `disable` / `allow` / `prefer` | Maybe | No | No | Never in production (`prefer` silently falls back) |
| `require` | Yes | No | No | Vulnerable to MITM |
| `verify-ca` | Yes | Yes | No | Private PKI without stable hostnames |
| `verify-full` | Yes | Yes | Yes | **Default choice** |

```text
postgresql://app_login@db.example.com:5432/appdb?sslmode=verify-full&sslrootcert=/etc/ssl/pg-root.crt&channel_binding=require
```

- **Client certificates:** `cert` method authenticates by certificate CN (map with `map=` / `clientname=DN`); `clientcert=verify-full` on a SCRAM line requires both password and a matching cert.
- Check live sessions: `SELECT pid, usename, ssl, version, cipher FROM pg_stat_ssl JOIN pg_stat_activity USING (pid);`.

### 5. Server-Side SNI: Many Hostnames, One Server (PG 19)

```text
# postgresql.conf (hosts_file can only be set at server start)
ssl_sni = on
hosts_file = 'pg_hosts.conf'

# $PGDATA/pg_hosts.conf
# hostname[,hostname]        SSL_certificate      SSL_key          [SSL_CA_certificate]
tenant-a.db.example.com      tenant-a.crt         tenant-a.key     root.crt
tenant-b.db.example.com      tenant-b.crt         tenant-b.key     root.crt
/no_sni/                     legacy.crt           legacy.key
*                            default.crt          default.key
```

Pitfalls: a non-empty `hosts_file` **overrides** `ssl_cert_file`/`ssl_key_file`; CRL settings stay global; clients must send SNI (libpq `sslsni=1`, the default) to hit a named entry; on Windows set `SSL_passphrase_cmd_reload` on for every entry with a passphrase command.

### 6. Removed and Legacy Methods

- **RADIUS removed in PG 19** (UDP-only, unfixably insecure). Migrate to LDAP over TLS, OAuth, certificates, or a PAM stack before upgrading; `pg_hba.conf` lines using `radius` will fail to load.
- `ident` over TCP trusts the client host's identd — avoid; `peer` for local sockets is fine.
- `ldap`: use `ldaps://` or `ldaptls=1`; simple bind sends the password to the LDAP server.

### 7. Connection Limits and Reserved Slots

```sql
ALTER ROLE app_login CONNECTION LIMIT 200;          -- cap a runaway app/pool
ALTER ROLE analytics_login CONNECTION LIMIT 10;     -- reports can't starve OLTP
ALTER DATABASE appdb CONNECTION LIMIT 400;
-- PG 16+: reserve slots for operators beyond superuser_reserved_connections (server start only)
-- reserved_connections = 5
GRANT pg_use_reserved_connections TO ops_admins;
```

Pair limits with a pooler (`conn-pooling.md`, `conn-limits.md`) and least-privilege roles (`security-privileges.md`).

### Pitfalls

- `host ... md5` line before a `hostssl ... scram-sha-256` line — plaintext MD5 wins.
- `sslmode=require` treated as "secure" — no server identity check.
- OAuth enabled on `host` (non-TLS) lines — tokens readable on the wire.
- Editing `pg_hba.conf` without checking `pg_hba_file_rules` — silent rule errors.

Reference: [pg_hba.conf](https://www.postgresql.org/docs/current/auth-pg-hba-conf.html), [Password Authentication](https://www.postgresql.org/docs/current/auth-password.html), [OAuth Authorization](https://www.postgresql.org/docs/current/auth-oauth.html), [SSL/TLS (incl. SNI)](https://www.postgresql.org/docs/current/ssl-tcp.html), [Connection Settings](https://www.postgresql.org/docs/current/runtime-config-connection.html), [libpq SSL Support](https://www.postgresql.org/docs/current/libpq-ssl.html)
