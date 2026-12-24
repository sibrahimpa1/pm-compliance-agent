# Compliance Desk

A work queue for property managers: it reads vendor and owner documents, decides which jobs may go ahead, and chases what is missing. A person approves everything that leaves the desk.

**Live demo:** https://sibrahimpa1.github.io/pm-compliance-agent/ (synthetic data, runs in the browser, nothing is sent)

![Overview with the deadline calendar, the jobs a plan would clear and what needs a person](docs/screenshots/overview.png)

| Work | Dispatch |
| --- | --- |
| ![A certificate beside the jobs it clears](docs/screenshots/work.png) | ![Jobs by day with the decision for each](docs/screenshots/dispatch.png) |
| **Properties** | **Vendors** |
| ![A card for each property](docs/screenshots/properties.png) | ![Requirements met by each vendor](docs/screenshots/vendors.png) |

![A plan that clears five of nine jobs on hold in four steps](docs/screenshots/plan.png)

## What it does

- **Documents.** Reads certificates of insurance, W-9s, trade licences and owner files. Each value keeps the page and line it came from. Scans and doubtful values go to a person, shown beside the page.
- **Rules.** Requirements by trade, property type, HOA and job value, in versions with a start date. Before publishing a new version you see which booked jobs it would hold or clear.
- **Dispatch.** A job is judged by the rules in force when it starts, and by cover on every day of the work. Limits, umbrella, additional insured, waiver, name and licence are all checked. A manager can override a hold for up to 72 hours with a reason; it ends early if a new gap appears.
- **Clear the week.** One plan for the jobs on hold: which replies to file and which jobs to give to a vendor who is already cleared, with the jobs and value each step frees. Untick a step and the result updates. The plan never checks a document, accepts bank details or overrides a rule; those jobs are listed for a person.
- **Reminders.** One step at a time, ending with a call. They stop while a reply is unread, and an approved message returns to the queue if what it asks for has changed.
- **Replies.** Matched to the request by reference, sender and the name on the document. Tax or bank details from an unknown address need a phone call before they can be filed.
- **Audit pack.** One ZIP per property with decisions, overrides, days without cover, the log and the certificates, all hashed. Tax and bank forms are listed but left out.

## Run it

Python 3.9 or newer. Offline mode needs only pypdf.

```bash
pip install -e ".[test]"
python -m pmcompliance.demo             # builds site/index.html and out/report.html
python -m pmcompliance serve --demo     # the same desk with sign-in and a database
pytest -q                               # the parity tests need Node
```

`serve --demo` prints the address and a generated password. For your own data, add people with `python -m pmcompliance user add`, then run `serve` behind a TLS proxy with `--public-host`. `python -m pmcompliance --help` lists the other commands.

Live extraction with Claude: `pip install -e ".[live]"`, set `ANTHROPIC_API_KEY`, then `python -m pmcompliance audit --live`.

## How it is built

```
Buildium API, CSV exports ─┐
documents, uploads, inbox ─┴─ extract ─ check against the page ─ facts
                                                                   │
                       decisions (SQLite) ── desk.py ── queue ── outbox
                                                │
                                   engine.js (same rules, browser)
```

- **The model reads, code decides.** A quote has to appear on the page and contain its value. Dates, limits and names are compared in code.
- **One engine, two runtimes.** `desk.py` is a pure function of facts, decisions and the date. `web/engine.js` is its port, so the page can show the effect of a choice before it is made. The tests run both through the same command sequences and compare the state after each one. On the server only Python decides.
- **Every command is one transaction.** Repeating a request runs it once, and the second of two people is told who was first. Sends are claimed before they go out and settled after a crash.
- **The log is a hash chain.** `verify-log` finds an edited or removed entry.
- **Buildium gaps.** Fields the API does not return come from exports. Changes with no API field are entered by hand after approval and count as done only when the next audit reads them back. See [docs/browser-steps.md](docs/browser-steps.md).
- **Security.** Roles are checked on the server for each command and document. Tax IDs and account numbers are masked to the last four digits in the database, logs and pages. Uploads are first opened in a separate process with a time limit. The page allows only its own scripts.

## Limits

- The Buildium adapter reads sample responses, and the fields listed in `API_GAPS` are assumptions to confirm against a real account.
- Sending writes to a local outbox file. Connect a mail provider there. The inbox is read from a folder.
- A new vendor for a job is recorded on the desk only. Enter it in Buildium too. If Buildium then names a different vendor for a released job, the release is taken back.
- The plan knows which vendors have other jobs here that day, not their real calendars.
- The sample extractions come from the same source as the synthetic PDFs, so offline runs say nothing about model accuracy.
- In live mode a scan is sent to the model as an image, unmasked.
- One company per database.

All vendors, owners, policies and numbers are invented. Not affiliated with Buildium.

MIT License. Copyright (c) 2026 Senka Ibrahimpašić. The DM Sans font is under the SIL Open Font License, the icons are from Lucide under the ISC License.
