# Shift signups

A page where the community marks which shifts they could do each month, admins build the schedule from that, and the finished schedule is published on the same page (and in a calendar feed).

## How a month works

1. **Draft:** an admin creates the month, adds the possible shifts (date, start, end, optional label like "Afternoon") and sets a signup deadline. Volunteers can't see it yet.
2. **Signups open:** the page shows a "Sign up" card. Volunteers enter name + email, step through each shift day picking a role (Shift Lead, Full, Partial with a note on which part, Shadowing) or "can't make it" (unanswered shifts count as can't), say how many shifts they'd like (1, 2, 3+), then add a phone number and submit. Signups stop automatically after the deadline date.
3. **Scheduling:** admins see one card per shift listing everyone who marked it, color-coded by role. Tick people on or off. Cards show coverage (red: no lead, amber: lead only, green: lead + helper). A person's name greys out on other cards once they reach the number they asked for (it's a warning, not a block). Untick **Running** on days you won't do.
4. **Published:** the schedule appears at the top of the page with first name + last initial, and in the calendar feed. Admins can keep editing; changes show immediately.

After publishing, a volunteer can press **Can't make it** on their shift. Their card gets a red note for admins, who choose **Take off shift** or **Keep on**.

## Volunteers and privacy

- No accounts. After signing up, the volunteer's device remembers them, and they get a **personal link** to use on other devices. The link's secret part is after `#`, so it isn't sent to the server or kept in logs.
- Contact details are only visible to admins. The public page and calendar show "First L." (or just the first name if that's all they gave).
- Volunteers never see each other's availability.

## Site password

If the `SITE_PASSWORD` secret is set, the whole site (page, API, calendar files) shows a one-field password screen first. Getting in sets a cookie that lasts about a year on that device; changing the secret locks everyone out again. People who open their personal link from an email, or whose device already knows them, get in without typing it. Without the secret, the site is open. Wrong tries are limited to 10 per 15 minutes per device.

## Admin access

The **Admin** button (top right) asks for a name and the shared admin password. The name is only for the change history. Logging in lasts 30 days on that device. Changing the password logs everyone out. After 8 wrong passwords from one place (or 40 overall) logins are blocked for 15 minutes.

## Calendar

- Each shift has **Add to calendar** (Google Calendar link or an .ics file). These are one-time copies and won't update.
- `/calendar.ics` is a feed of every published shift. It's no longer linked from the page (the group already has a shared Google Calendar), but it still works if anyone wants to subscribe to it by address.

## Email

Sent through [Resend](https://resend.com) from `EMAIL_FROM` (in `wrangler.jsonc`). Nothing is sent until the `RESEND_API_KEY` secret is set.

- **Signup confirmation** each time someone submits or changes their availability, with a "Change my answers" link.
- **Your shifts** when a month is published, to everyone on a shift (with Add to Google Calendar links and a "can't make it" link).
- **Changes after publishing** are not sent automatically: the admin view lists who hasn't been told and has an **Email them now** button, so a batch of edits becomes one email per person.
- **Email me my link** on the public page re-sends someone's personal link (rate-limited; the page never says whether an address is signed up).
- Every email carries a fresh personal link; all of a person's links keep working.
- Email and phone are required on the signup form. Phone numbers are shown only to admins and to others on the same shift (in the tap-a-day details, emails and calendar links), never on the public calendar or feeds. If someone signs up again with an email that's already known (new phone, lost link), it's treated as the same person: their answers are saved to their existing record and the link goes to that email, not to the new device.
- Free plan limits: 3,000 emails a month and 100 a day.

Setup: add `updates.futurehooman.com` in Resend (a subdomain, so its reputation and records are separate from Gmail and Brevo on the main domain), add the DNS records it lists in Porkbun with **Add** only (they go on `send.updates` and `resend._domainkey.updates`; don’t add a DMARC record, the domain already has one), verify, create an API key with sending access, and save it in the Worker as a **Secret** named `RESEND_API_KEY`.

Local testing: add `EMAIL_DEV_LOG=1` to `.dev.vars` and emails are printed to the `wrangler dev` log instead of sent (`EMAIL_DEV_HTML=1` also prints the HTML, base64).

## One-time setup

1. **Deploy:** Cloudflare dashboard → Workers & Pages → Create → Import a repository → pick this repo → Deploy. The database is created on the first deploy.
2. **Admin password:** Worker → Settings → Variables and Secrets → Add. Type **Secret**, name `ADMIN_PASSWORD`, value: the shared admin password. If it's missing, admin login is turned off.
3. **Spam protection (recommended before sharing widely):** Cloudflare dashboard → Turnstile → Add widget, hostname = the app's address. Put the **site key** in `wrangler.jsonc` → `TURNSTILE_SITE_KEY` (it's public), and the **secret key** as a Secret named `TURNSTILE_SECRET`. Add the secret first, then the site key; with a site key but no secret, signups are refused.

## Files

- `src/index.js`: server (API, database migrations, admin login, calendar feed)
- `src/page.html`: the whole page (public view, signup form, admin view)

Local testing: put `ADMIN_PASSWORD=localtestpassword123` in `.dev.vars`, run `npx wrangler dev`, open http://localhost:8787/.
