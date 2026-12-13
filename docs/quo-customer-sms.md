# Gatehouse customer service texts

A priced quote records the customer's explicit choice and the exact disclosure. Only a new Quo-enabled booking can qualify. Earlier collect-only decisions, cleaner subscriptions and telephone numbers from email inquiries never enroll a customer. Every dispatch rechecks the number, consent, visit state, opt-out and the environment's dispatch switch.

## Customer notification matrix

| Event | Channel and condition | Text between the brand and opt-out instruction |
|---|---|---|
| Request received or card saved | Email and confirmation screen with the private visit link. No charge and no confirmed date. | No SMS |
| Owner confirms | SMS if the agreed date and window, assigned cleaner and current consent are present. Confirmation email remains available. | Confirmed: Maria arrives Fri, Dec 18, 9-11 AM. [visit link] |
| 24-hour reminder | SMS for a confirmed, upcoming visit. Scheduled from arrival in America/New_York. Late confirmation skips this reminder. | Tomorrow: Maria, 9-11 AM. Please allow entry. [visit link] |
| Reschedule or assigned cleaner changes | One current update for combined date, time and cleaner changes. | Visit update: Maria arrives Fri, Dec 18, 9-11 AM. [visit link] |
| Cancellation | Current cancellation of a previously notified visit. | Your cleaning visit was canceled. Details: [visit link] |
| Published photo report | Available report and current payment state. Use the exact Eastern deadline. Omit the charge sentence when automatic payment is blocked. | Your cleaning report is ready. Approve or report an issue: [visit link] Without a response, your card will be charged after Dec 19 at 4:30 PM ET. |
| Payment problem requiring action | One notice for the current publication while customer action is still necessary. | Payment needs attention. Review your options: [visit link] |
| Payment succeeded | Existing email receipt and paid status in the visit. | No SMS |

The isolated pilot confirmation labels the visit as a one-time test and explicitly says no visit is booked and no reply is needed. Schedule just this one confirmation for the authorized handset.

Each SMS starts with `Gatehouse Home Cleaning: ` and ends with ` Reply STOP to opt out.` Dates, names, times and links above are examples. A visit link carries an opaque token in its fragment. It opens the visit's current state. Legacy booking IDs shared by multiple visits are excluded from SMS to preserve order isolation. Existing booking emails continue independently. The existing access reminder email applies when entry information is missing.

For the production link format, Maria, and a 9–11 AM window, the confirmation and reminder take one GSM-7 segment each. The report with its deadline takes two. At $0.01 per segment these three texts cost $0.04 per visit, or $4 for 100 comparable visits, excluding plan and registration fees. Short-notice visits, exceptions, longer names, different windows and Unicode change the total. [Quo API pricing](https://www.quo.com/docs/mdx/pricing-support/pricing-overview)

## Controlled activation

1. Install `supabase/migrations/20261211_quo_client_sms.sql` in the isolated project first. It starts with both dispatch switches off. Run `supabase/tests/quo-client-sms.sql` there only. Its fixture rolls back. For a real pilot, assign a dedicated Gatehouse subdomain to a Vercel preview connected to the isolated Supabase project and Stripe test account. Use only the separately authorized test recipient. The same preview must receive the message webhook and redeem the pilot visit link.
2. Store `QUO_API_KEY`, `QUO_PHONE_NUMBER_ID`, `QUO_WEBHOOK_SECRET` and the worker secret in server-only Vercel settings. Use the existing Gatehouse number. Keep legacy `SMS_MODE` off and `VITE_SERVICE_SMS_ENABLED` disabled. Configure the Quo webhook for the selected number and the four events `message.received`, `message.delivered`, `message.failed`, `message.undelivered` at `/api/resend-webhook?provider=quo` on the environment's exact HTTPS origin. Use API version `2026-03-30`.
3. Set the preview’s `QUO_SMS_MODE=pilot`, `QUO_PILOT_PHONE`, and `QUO_PILOT_SITE_ORIGIN`. Verify the approved campaign and assigned sender, US permissions and the exact webhook with `node scripts/check-quo-readiness.mjs` from the private environment. The script issues GET requests and prints only check results. The build also enforces these checks for active modes.
4. Configure `gatehouse_sms_worker` in the isolated project's Vault to match Vercel’s worker secret and set `gatehouse_quo_pilot_origin` to its dedicated pilot origin. With both switches off, run the two parts of `supabase/operations/check-quo-pilot.sql` separately. Stop unless routes_reachable is true. Enable the test lane only for that specific phone in `gh_quo_settings` before confirming the visit. Disable it immediately after the attempt to prevent additional texts. Install `supabase/operations/enable-quo-dispatch.sql` in the matching environment. The named job wakes the worker once a minute. Use an isolated test visit with verified test-price mode and the active consent form. Confirm it after assigning a cleaner and window. Record provider acceptance, signed delivery and the recipient’s handset confirmation separately. Check the link opens that test visit. No real charge is needed.
5. Enable customer delivery only after the pilot passes and the public disclosures match availability. Apply the checked schema in production, configure its own webhook, Vault and server variables, set `QUO_SMS_MODE=live` on the production deployment, and enable only the live lane in its database. Check the published commit and worker again. Do not import earlier decisions or run test fixtures on production.

## Stop, help and recovery

STOP suppresses future service texts and revokes the SMS link. Quo handles its carrier opt-out confirmation. Recognized free-text withdrawals also suppress locally. For requests by email, phone or other wording, the owner can record an opt-out against the current number in the order. HELP creates an owner follow-up in the order; verify any provider-generated reply on the registered number. START alone does not revive the earlier booking's consent. [Quo opt-out](https://support.quo.com/core-concepts/messaging/opt-out)

The owner can distinguish provider acceptance, delivery, failure and unknown outcome. On unknown acceptance, inspect the private Quo conversation before acting; an automatic resend could create a duplicate. Payment and booking transactions continue if Quo is down. To stop delivery immediately, set both switches in `gh_quo_settings` to false. Redeploy with `QUO_SMS_MODE=off` to disable the application worker and display the collect-only form. Keep the signed inbound receiver available for opt-outs and late receipts. Preserve the consent journal and signed delivery records during rollback. [Quo API documentation](https://www.quo.com/docs/2026-03-30/messages/send-a-message)
