# Meta Monitor

A dashboard and alert system for every Facebook Page and Meta ad account in your Business Manager. It tracks three things:

| Monitor | What's flagged | Where it shows |
|---|---|---|
| 💳 **Payments** | Ad accounts that are disabled, *unsettled* (payment failed), in their grace period, pending review or settlement, at their spend cap, or had no spend yesterday | Dashboard and daily email |
| 📅 **Posting** | Days since each Page's last published post. Amber at 3 days, red at 7 | Dashboard and daily email (red only) |
| 💬 **Inbox** | Unread Messenger conversations per Page. Anything unread for **more than 3 days** triggers an alert | Dashboard and daily email |

**How it works:** a GitHub Action runs `scripts/collect.mjs` every 3 hours. The script calls the Meta Graph API and writes the results to `data.json`, and `index.html` displays that file. At 9:00 AM MYT the Action also posts an alert digest to a Make webhook (scenario *Meta Monitor – Gmail alert*), which emails it to gfg.cycheok@gmail.com. If there's nothing to report, no email is sent.

---

## Setup (about 10 minutes)

### 1. Create a Meta system-user token (one token covers all clients)
1. Go to **business.facebook.com → Settings → Users → System users → Add**. Create an *Admin* system user, for example "Meta Monitor".
2. Click **Assign assets**:
   - **Ad accounts:** select all of them and give *View performance* (or *Manage*) access.
   - **Pages:** select all of them and give at least *Content* and *Messages* (or *Full control*) access.
3. Click **Generate token**. Choose your app (create a basic Business app at developers.facebook.com if you don't have one), set **Token expiration: Never**, and tick:
   `ads_read`, `business_management`, `pages_show_list`, `pages_read_engagement`, `pages_messaging`
4. Copy the token. Don't paste it anywhere except step 2 below.

> Client Pages or ad accounts in *another* Business Manager must first be shared with your agency's BM as partner assets. After that, assign them to the system user.

### 2. Add GitHub secrets
Go to the repo's **Settings → Secrets and variables → Actions → New repository secret**:

| Name | Value |
|---|---|
| `META_TOKEN` | the system-user token from step 1 |
| `ALERT_WEBHOOK` | `https://hook.us2.make.com/tf2ybtnbivbisxp6zdtnecig4nvj0pja` |

Optional: on the **Variables** tab, add `DASHBOARD_URL` = your hosted dashboard link. It's included in the email.

### 3. Turn on the Gmail alert in Make
1. Authorise Gmail using the credential-request link Claude gave you.
2. Open the scenario **Meta Monitor – Gmail alert** in Make. Select the Gmail connection in the "Send an Email" module, then switch the scenario **ON**.

### 4. First run
Go to **Actions → Meta Monitor → Run workflow** and tick "Send the email alert". When the run finishes, `data.json` is committed and the dashboard shows real data.

### 5. Host the dashboard
`data.json` contains client account names and balances, so **keep this repo private**. Then do one of these:
- **Netlify:** New site → Import from GitHub → pick this repo. No build command; publish directory `/`. It redeploys automatically every time the Action commits.
- **GitHub Pages:** works on private repos only with GitHub Pro or Team.

---

## Tuning
Set these as `env` values in `.github/workflows/monitor.yml`:
- `UNREAD_ALERT_DAYS` (default 3)
- `POST_WARN_DAYS` (default 3)
- `POST_ALERT_DAYS` (default 7)
- `GRAPH_VERSION` (default `v23.0`)

Schedules are in the same file. Cron times are in UTC: `0 1 * * *` is 9:00 AM MYT.

## Notes
- Only Messenger conversations are checked. Instagram DMs need a separate `platform=instagram` call and the `instagram_manage_messages` permission.
- Customer names and message text are never stored. Only counts and ages are saved.
- If a Page or account shows "No access" or an error, it usually isn't assigned to the system user, or a permission is missing.
