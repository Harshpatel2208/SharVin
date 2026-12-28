# Encrypted PostgreSQL backups

These scripts create an AES-256-GCM encrypted PostgreSQL custom-format archive and verify its authentication and archive table of contents. They do not schedule jobs, upload files, or restore a database.

## Requirements

- Node.js and PostgreSQL client tools compatible with the database version. `pg_dump` must not be older than the server.
- Set `DATABASE_URL` to the direct PostgreSQL connection URL through the job's secret manager. Use a dedicated read-only backup role with access to all required tables and sequences. Test permissions and row security behavior.
- Set `BACKUP_ENCRYPTION_KEY` to a securely generated base64-encoded 32-byte key. Store a recovery copy in a separate secrets vault. Never commit it or put it in logs.
- Set `BACKUP_DIR` to a private directory outside the repository. Optional `PG_DUMP_BIN` and `PG_RESTORE_BIN` override the client executable paths.

## Run manually

```sh
node deploy/backups/backup.mjs
node deploy/backups/verify.mjs /private/backups/example.svbak
```

Use the actual generated path for verification. The verification command never connects to a database. A successful listing is useful but does not replace a full restore drill.

## Production rollout

1. Configure a dedicated scheduled job with the secrets above and a private temporary directory. Use a direct database endpoint and TLS with certificate verification where supported.
2. Run daily, verify each archive, then upload it to a private, versioned storage bucket using least-privilege credentials. Enable server-side encryption and retention policies. Keep an independent copy in a separate account or failure domain.
3. Alert on failures and missing backups. Restrict access to the job, bucket and recovery key. Keep keys separate from the archives and document key rotation before changing keys.
4. Restore periodically into an isolated, empty test database using the recovery key and compatible PostgreSQL tools. Authenticate the complete archive before releasing plaintext to a restore process. Never restore over production during a drill.
5. Record recovery time and data-loss targets. Confirm managed database point-in-time recovery separately with the hosting provider.

The archive format does not currently include a key identifier. Retain the key associated with each backup until its retention period ends.
