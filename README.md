# Shift signups

A page where the community marks which shifts they could do each month, organizers build the schedule from that, and the finished schedule is published on the same page (and in a calendar feed).

## How a month works

1. **Draft:** an admin creates the month, adds the possible shifts (date, start, end, optional label like "Afternoon") and sets a signup deadline. Volunteers can't see it yet.
2. **Signups open:** the page shows a "Sign up" card. Volunteers enter name + phone/email, tap each highlighted day on a calendar and pick a role per shift (Shift Lead, Full, Partial with a note on which part, Shadowing), then say how many shifts they'd like (1, 2, 3+). Signups stop automatically after the deadline date.
3. **Scheduling:** admins see one card per shift listing everyone who marked it, color-coded by role. Tick people on or off. Cards show coverage (red: no lead, amber: lead only, green: lead + helper). A person's name greys out on other cards once they reach the number they asked for (it's a warning, not a block). Untick **Running** on days you won't do.
4. **Published:** the schedule appears at the top of the page with first name + last initial, and in the calendar feed. Admins can keep editing; changes show immediately.

After publishing, a volunteer can press **Can't make it** on their shift. Their card gets a red note for admins, who choose **Take off shift** or **Keep on**.

## Volunteers and privacy

- No accounts. After signing up, the volunteer's device remembers them, and they get a **personal link** to use on other devices. The link's secret part is after `#`, so it isn't sent to the server or kept in logs.
- Contact details are only visible to admins. The public page and calendar show "First L." (or just the first name if that's all they gave).
- Volunteers never see each other's availability.

## Admin access

The **Admin** button (top right) asks for a name and the shared admin password. The name is only for the change history. Logging in lasts 30 days on that device. Changing the password logs everyone out. After 8 wrong passwords from one place (or 40 overall) logins are blocked for 15 minutes.

## Calendar

- `/calendar.ics` is a subscribable feed of every published shift. Calendar apps refresh subscriptions on their own schedule (Google can take several hours or more), so it can lag behind the page.
- Each shift has **Add to calendar** (Google Calendar link or an .ics file). These are one-time copies and won't update.

## One-time setup

1. **Deploy:** Cloudflare dashboard → Workers & Pages → Create → Import a repository → pick this repo → Deploy. The database is created on the first deploy.
2. **Admin password:** Worker → Settings → Variables and Secrets → Add. Type **Secret**, name `ADMIN_PASSWORD`, value: a long passphrase (at least 12 characters; 4+ random words is good). If it's missing, admin login is turned off.
3. **Spam protection (recommended before sharing widely):** Cloudflare dashboard → Turnstile → Add widget, hostname = the app's address. Put the **site key** in `wrangler.jsonc` → `TURNSTILE_SITE_KEY` (it's public), and the **secret key** as a Secret named `TURNSTILE_SECRET`. Add the secret first, then the site key; with a site key but no secret, signups are refused.

## Files

- `src/index.js`: server (API, database migrations, admin login, calendar feed)
- `src/page.html`: the whole page (public view, signup form, admin view)

Local testing: put `ADMIN_PASSWORD=localtestpassword123` in `.dev.vars`, run `npx wrangler dev`, open http://localhost:8787/.
