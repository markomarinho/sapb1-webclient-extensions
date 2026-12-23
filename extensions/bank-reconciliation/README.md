# SAP Business One Web Client — Bank Reconciliation Extension (MT940 & Norma 43)

An on-premise **SAP Business One (SAP HANA) Web Client** extension for **SWIFT MT940** and **Norma 43 (AEB Cuaderno 43)** bank statement ingestion, HANA-accelerated match suggestions, and one-click Service Layer reconciliation.

## Architecture & Security Highlights

* **100% Internal / Air-Gapped On-Premise:** Zero third-party cloud or internet traffic required.
* **Generic Banking Standards:** Supports any bank exporting standard **SWIFT MT940** (`.mt940`, `.sta`, `.940`) or **Norma 43 / AEB Cuaderno 43** (`.n43`, `.c43`, `.aeb`, `.txt`) statements.
* **Direct Read-Only SAP HANA (`@sap/hana-client`):** Sub-10ms `SELECT` queries using a dedicated restricted HANA user (`B1_RECON_RO`) created via `sql/01_create_hana_readonly_user.sql` (physically incapable of `INSERT`/`UPDATE`/`DELETE`).
* **Strict SAP B1 Service Layer Writes:** All postings (`IncomingPayments`, `VendorPayments`, `BankPages`, and `ExternalReconciliationsService_Reconcile`) run through the official Service Layer with resumable crash recovery.
* **Native SAP Fiori Horizon UI:** Built with React + `@ui5/webcomponents-react` (`sap_horizon` theme) to blend seamlessly inside the SAP B1 10.0 Web Client.
* **Mathematical Balance & Idempotency Verification:** Verifies `Opening + Credits - Debits == Closing` (and Norma 43 Record `33` control totals) and deduplicates overlapping statements automatically.

---

## Quick Start (Local Development / Mock SAP HANA Mode)

> Part of the [SAP B1 Web Client Extensions monorepo](../../README.md). Run `npm install` once at the repository root; run the commands below from this folder (`extensions/bank-reconciliation`), or from the root with `-w extensions/bank-reconciliation`.

```bash
# 1. Install dependencies
npm install

# 2. Run automated test suite (MT940, Norma 43, Vault, Matching Engine, Crash Recovery)
npm test

# 3. Launch Backend API (:4010) + SAP Fiori Web Client UI (:5173)
npm run dev
```

Open `http://localhost:5173` and click **"Carregar Exemplos (MT940 + Norma 43)"** (or drag-and-drop `samples/statement_2026_11.mt940` and `samples/statement_2026_11.n43`).

---

## Production Setup (On-Premise SAP HANA + SAP B1 Extension Manager)

1. **Create Restricted Read-Only HANA User:**
   Inspect and run `sql/01_create_hana_readonly_user.sql` in SAP HANA Studio / HANA Cockpit (replacing `"SBO_COMPANY_PT"` with your company schema).
2. **Configure `.env`:**
   Copy `.env.example` to `.env`, set `B1_MODE=live`, and fill in your internal `HANA_HOST`, `HANA_SCHEMA`, `HANA_READONLY_USER`, and `B1_SERVICE_LAYER_URL`.
3. **Start the Internal Backend Container:**
   ```bash
   docker compose up -d --build
   ```
4. **Build `.mtar` Archive for SAP B1 Extension Manager:**
   ```bash
   npm run build:mtar
   ```
   Upload `extensions/bank-reconciliation/mta_archives/Bank-Reconciliation_<version>.mtar` in **SAP Business One Extension Manager** (`https://<b1-server>:40000/ExtensionManager`) and assign it to your company database.

## Sessions and access

With `B1_MODE=live`, every backend API request except `/api/health` needs a valid SAP B1 session, and is otherwise refused with 401. Reads trust a verified session for up to 60 seconds; writes check it every time. The user recorded in the audit log is the one SAP returns for that session.

- **Web Client users:** the browser holds the Web Client `SESSION` cookie, which is verified through `B1_WEBCLIENT_URL/b1s/v1`. Set `B1_WEBCLIENT_URL`, and serve the backend from the same host as the Web Client so the browser sends the cookie. The shared proxy in `../delivery-to-invoice/proxy/nginx.conf` serves it at `https://<host>/recon`; open the extension once with `?apiUrl=https://<host>/recon`.
- **Service Layer clients:** a `B1SESSION` cookie is verified directly against `B1_SERVICE_LAYER_URL`.
- **One company:** only sessions of the company in `B1_COMPANY_DB` are accepted, because HANA reads always use that company. `B1_TECH_USER` / `B1_TECH_PASSWORD` are required to look up its name.
- **SAP certificate:** `docker-compose.yml` trusts the self-signed certificate in `../delivery-to-invoice/proxy/certs/b1-service-layer.pem`. Replace the file and restart when SAP's certificate changes.
- **Without a session:** `B1_ALLOW_SESSIONLESS_ACCESS=true` lets requests read and write as `B1_TECH_USER`. Use it only for local standalone use, or temporarily to repair a wrong connection setting.

In mock mode there are no sessions, so do the initial connection setup before exposing the backend on the network.
