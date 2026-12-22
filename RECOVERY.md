# Arkive recovery and alerts

Arkive checks job and API health every minute. Alert events appear as JSON in backend logs even when a webhook is unset.

| Event | Default threshold |
| --- | --- |
| `upload_queue_delayed` | The oldest extraction job eligible to run has waited at least five minutes. Backoff time before a retry is due is excluded. |
| `queue_jobs_failed` | An Arkive job reached the failed state in the past ten minutes. The event lists the affected queues and counts. |
| `api_error_burst` | Five or more completed HTTP responses with a 5xx status during a monitoring interval. Each 5xx is also logged individually. |
| `ai_quota_exhausted` | Cloudflare Workers AI reported that the daily allocation was exhausted. The event includes the UTC reset time. |
| `queue_monitor_unavailable` | The backend could not read queue state from Postgres. |

Set `OPS_ALERT_WEBHOOK_URL` to an HTTPS receiver that accepts an Arkive JSON POST. The envelope contains `service`, `event`, `at`, and `details`. It contains no request URLs, file names, payloads, or credentials. Alerts are deduplicated for 15 minutes per process and event. Failed webhook delivery is logged, and recurring conditions can retry after one minute. Test the receiving service with a staging event before relying on it.

Use an external uptime check against `/health` so a stopped process can still be detected. For a delayed queue, check the running worker, database connections, and recent failed jobs in `pgboss.job` before retrying. Use Arkive's file retry action for a failed upload once its dependency is healthy. Trash cleanup leaves rows in place on Storage errors and exits unsuccessfully so pg-boss can retry. For AI quota exhaustion, keyword search remains available while you wait for the daily reset.

## Back up and restore

1. Take a Supabase database backup or secured logical export. Separately export the private Storage bucket, preserving the object paths, bytes, metadata such as content type, and checksums. Protect both copies with access controls. Test restoration before relying on the schedule. Supabase database backups only include Storage metadata. [Supabase backup guide](https://supabase.com/docs/guides/platform/backups)
2. Rehearse with a new project or isolated staging fixtures. Restore the app database and account relationships following the Supabase guide. Restore object bytes at the same paths in a private bucket. Keep application writes and cleanup paused in the destination until both parts match.
3. Verify a sample row's owner, path, and size, then download the actual object and compare its checksum. Sign in as the owner and confirm preview and download. Confirm that a different account cannot read it. Record how long recovery took and when each backup was taken.

The staging rehearsal covers one sample file and its application row. A project-wide restore also needs authentication data, collection membership, search indexes, and a matching snapshot of all file objects.
