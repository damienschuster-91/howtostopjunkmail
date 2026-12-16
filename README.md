# HowToStopJunkMail.org

Static site deployed on Vercel at [howtostopjunkmail.org](https://howtostopjunkmail.org).

## Build

```
node build.js
```

Runs six steps:
- **A** — Updates the sidebar nav in every `guides/*/index.html` (reads from `guides.json`)
- **B** — Updates the Guides nav dropdown in every HTML file; injects hamburger CSS and favicon tags if missing
- **C** — Regenerates `sitemap.xml` from `guides.json`
- **D** — Regenerates `llms.txt` from `guides.json`
- **E** — Regenerates the guide card grid in `guides/index.html` from `guides.json`
- **F** — Regenerates the three guide columns on the homepage (`index.html`, between the `GUIDES:START` and `GUIDES:END` markers) from `guides.json`

Always run `node build.js` after adding or editing a guide.

## Adding a new guide

### Option 1 — Interactive scaffold

```
node build.js --new-guide
```

You will be prompted for each token value. For multi-line content (body, sidebar TOC, citations), enter a short placeholder and edit the file afterward.

### Option 2 — JSON data file

Create a `tokens.json` file:

```json
{
  "SLUG":              "my-new-guide",
  "TITLE":             "My New Guide",
  "META_DESCRIPTION":  "One sentence describing the guide.",
  "H1":                "My New <em>Guide</em>",
  "LEAD":              "Opening paragraph shown below the h1.",
  "DATA_BG":           "Guide",
  "SIDEBAR_TOC":       "<li><a href=\"#section-1\">Section One</a></li>",
  "MAIN_CONTENT":      "<p>Guide body goes here.</p>",
  "FOOTER_CITATIONS":  "<li>Source: <a href=\"https://example.com\">Example</a></li>"
}
```

Then run:

```
node build.js --new-guide --data=tokens.json
```

You can also pass JSON inline:

```
node build.js --new-guide --data='{"SLUG":"my-guide","TITLE":"My Guide"}'
```

### After scaffolding

1. Add the guide to `guides.json` (controls nav, sitemap, llms.txt, and the guides index card grid)
2. Edit `guides/[slug]/index.html` to fill in any remaining `{{TOKEN}}` placeholders
3. Run `node build.js`
4. Commit and push — Vercel deploys automatically

## Styles

- `site.css` is the shared look for every page except the homepage: header, footer, buttons, guide layout, tool layout. It loads after each page's older inline styles, so its rules win.
- `index.html` carries its own copy of the header and footer styles inline.
- `shared.css` is the previous stylesheet. Pages still inline parts of it, but nothing links to the file.
- `privacy-policy/`, `disclaimer/` and `contact/` are plain pages that use `site.css` only.

## Mailer directory

`tools/mailer-directory/index.html` contains a static copy of the company list so search engines can read it without running the script. The page script rebuilds the list from the `MAILERS` array on load, so visitors always see current data. After changing `MAILERS`, refresh the static copy by opening the page in a browser and pasting the contents of `#directory` back into the file.

## Permanent opt-out mailing tool

`/tools/permanent-opt-out/` lets a visitor upload their Permanent Opt-Out Election form, sign it on screen, pay $3.99, and have it printed and mailed.

- `tools/permanent-opt-out/` is the page. Everything before payment happens in the browser (`app.js`, with pdf.js and pdf-lib from `vendor/`).
- `api/optout-status.js`, `api/optout-checkout.js` and `api/optout-send.js` are Vercel functions with no npm dependencies.
- The card is only authorized at checkout. It is captured after Lob accepts the letter. If Lob rejects it, the hold is released.

Environment variables (Vercel, Settings, Environment Variables):

| Name | Value |
|---|---|
| `STRIPE_SECRET_KEY` | Stripe secret key (`sk_test_...` or `sk_live_...`) |
| `LOB_API_KEY` | Lob secret key (`test_...` or `live_...`) |

Both keys must be in the same mode. With no keys, or mismatched keys, the page says mailing is not switched on and the pay button stays disabled. With test keys the page shows a test-mode banner, takes Stripe test cards and mails nothing.

Tests: `npm test`. The page is `noindex` and not linked from other pages until the service is live.

## Affiliate links

Affiliate redirects are managed in `vercel.json` under `redirects`. Use `/go/incogni`, `/go/deleteme`, `/go/optery` in guide HTML. To update a destination, edit only `vercel.json`.

## Template

The canonical guide template lives at `templates/guide-template.html`. It is a copy of `guides/can-you-recycle-junk-mail/index.html` with placeholder tokens for all page-specific content.
