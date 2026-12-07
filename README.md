# Purple Boutique Billing

Independent React, Vite, and Supabase billing administration for Purple Boutique.

## Local setup

1. Copy `.env.example` to `.env` and add the dedicated Purple Boutique Supabase URL, public key, and portal passwords.
2. Apply the SQL files in `supabase/migrations` in filename order.
3. Run `npm install`.
4. Run `npm run dev`.

The app keeps the established dashboard, POS billing, catalog, category, coupon, invoice, receipt, WhatsApp, and print flows. Local browser sessions use Purple Boutique-specific storage keys and do not share state with other shop projects.

## Environment

- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `VITE_WHATSAPP_NUMBER=601133127107`
- `VITE_ADMIN_ID`
- `VITE_ADMIN_PASSWORD`
- `VITE_STAFF_ID` (optional; defaults to `VITE_ADMIN_ID`)
- `VITE_STAFF_PASSWORD`

The current SVG in `public/purple-boutique-logo.svg` is a temporary placeholder. Replace it with the final logo at the same path when supplied.
# Compressing stored invoices

The local maintenance script requires Ghostscript (`gs` on macOS/Linux or
`gswin64c` on Windows) and Poppler's `pdfinfo`. It never deletes an invoice.
It downloads every PDF to `invoice-backup/` before processing, and aborts
before any upload if a backup fails. Keep that folder somewhere safe.

Set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in your local shell
environment. The service role key must not be added to `.env` variables with a
`VITE_` prefix or committed to the repository.

Run from the project directory:

```sh
npm run compress:invoices -- --dry-run
npm run compress:invoices -- --limit=5
```

Open the five test PDFs from `invoice-backup/` and compare them with the
corresponding stored PDFs before continuing. Then run the full job:

```sh
npm run compress:invoices
```

The script writes resumable progress to `processed.json`; rerunning skips paths
already handled. A dry run creates backups and temporary output but does not
upload files or update `processed.json`. Supabase Storage usage can take up to
an hour to reflect replacements.
