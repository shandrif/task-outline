# HM Training Division: rules for every session

Several sessions work on this app, sometimes at the same time. `main` must always equal what is live. These rules stop one session from removing another's work.

## 1. Before starting
- Run `git fetch origin main` and make sure your branch contains it: `git merge-base --is-ancestor origin/main HEAD && echo ok`. If it doesn't, run `git merge origin/main` first.
- Work on your own branch. Never commit unfinished or unapproved work to `main`, and never force-push `main`.

## 2. While working
- Change only what the task needs, and push your branch often: unpushed work is lost when the session ends.
- Database changes go in a new file in `migrations/`. Never edit a migration that is already on `main`. Fetch `main` before choosing the number; if another session has taken it, use the next one.
- This repository is public: no passwords, keys, staff data or backup files in it.

## 3. Testing
- Test on the test site. It has its own Worker and its own database (`hm-staff-evaluation-test`):
  `npx wrangler d1 migrations apply hm-staff-evaluation-test --env test --remote`, then `npx wrangler deploy --env test`.
- Sessions share the test site, so a deploy replaces what another session is testing. Ask the owner before replacing it.
- A `versions upload` preview of the live Worker uses the **live** database and sends real emails. Use one only if the owner agrees.

## 4. Going live
Only when the owner clearly says to go live, one session at a time:
1. `git fetch origin main`, merge it into your branch, and test again if anything came in.
2. Check that live still equals `origin/main`, using the check below. If it differs, **stop and tell the owner**: another session put something live without merging it.
3. Merge your branch into `main` and push. If the push is rejected, go back to step 1.
4. If there are new migrations: `node scripts/db-backup.mjs backups-now`, then `npx wrangler d1 migrations apply hm-staff-evaluation-eu --remote`.
5. Deploy from an up-to-date, clean `main`: `npx wrangler deploy --tag "$(git rev-parse --short HEAD)" --message "<what changed>"`.
6. Run the check again and tell the owner the result. To undo, see `RECOVERY.md`.

Never deploy from any other branch, and never run `npm run setup:cloud` on the existing app: it replaces the admin password.

### Check that live equals main
Front end (prints only files that differ; no output means they match):

```bash
git ls-tree -r --name-only origin/main public | while read -r f; do
  curl -fsSL "https://hm-staff-evaluation.magictales64.workers.dev/${f#public/}" | cmp -s - <(git show "origin/main:$f") || echo "DIFFERENT: $f"
done
```

Backend: `npx wrangler deployments list` shows the latest deployment, and `npx wrangler versions view <version-id>` shows its tag, which is the commit it was built from. That commit must be in `origin/main`, and `git diff <commit> origin/main -- src wrangler.jsonc migrations` must be empty. Changing a secret creates a version without a tag; use the version before it.

Wrangler needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (here the token is stored as `CLOUDFLARE_API_KEY`: `export CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_KEY"`).
