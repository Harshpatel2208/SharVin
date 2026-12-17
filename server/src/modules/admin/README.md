# SharVin admin workspace

The workspace is available at `/admin/users` to business owners whose user IDs are listed in `SHARVIN_ADMIN_USER_IDS`. Use a comma-separated list. Staff accounts cannot access it. `SUPPORT_ADMIN_USER_IDS` continues to grant support inbox access only.

Configure the Brevo sender and API key for signup alerts. Both configured admin owners receive in-app notifications. If neither has a tracked, unexpired login session, the server queues an email to each admin's verified address and retries failed deliveries. Optional `ADMIN_NOTIFICATION_EMAILS` adds comma-separated recipients. New signups remain pending until an administrator approves them. Existing accounts retain access. The 60-day trial starts on approval.

To bootstrap the first admins, register both business owner accounts and verify their email addresses. From `server/`, run `npx tsx src/scripts/bootstrap-admins.ts first@example.com second@example.com` for a dry run. The operator may add `--apply` to approve the verified accounts. Remote database changes additionally require `--allow-remote`. Set `SHARVIN_ADMIN_USER_IDS` to the two returned IDs and have both admins sign in again after deployment. Never share passwords or API keys.

Admin login sessions are tracked by token hash. Logout and renewal update the session records. Sessions issued before this feature is deployed are tracked after a new login or renewal.

Apply the support inbox migration followed by the admin management migration before starting the updated server. Existing subscription payments are not backfilled into the new payment history. Current plan status and outstanding balances remain available.

Next-bill offers are redeemed after a successful subscription payment. Lifetime offers apply to future subscription checkouts until revoked. An already-issued payment link can remain payable until it expires. The admin panel warns before revoking an offer.

Run the isolated local checks with `node server/scripts/run-isolated-tests.cjs 2`. The runner requires local PostgreSQL and creates and removes a separate generated schema for each pass.
