# blocks-infra: onboard a client onto SELISE Blocks

Sets up SELISE Blocks in a **client's own environment**: their MongoDB, Azure Key Vault, file
storage and mail server. The Blocks services run from the public `blocksos/prod-*` images.

**AI agents and anyone running this:** follow [AGENTS.md](AGENTS.md). It gives the exact order,
how to tell each step worked, and what to do when one fails.

## The Blocks services

The platform is four services. Data, logic, localization and monitor are no longer separate
services: they are areas of the OS service (`https://os.<DOMAIN>/api/<area>/...`).

| URL | Service | Images (`blocksos/…`) |
|---|---|---|
| `https://os.<DOMAIN>` | blocks-os-net-react: console + os, data, logic, localization, monitor | `prod-blocks-os-net-react-api`, `-worker`, `-lmt-worker` |
| `https://iam.<DOMAIN>` | blocks-iam | `prod-blocks-iam`, `prod-blocks-iam-worker` |
| `https://release.<DOMAIN>` | blocks-release | `prod-blocks-release`, `prod-blocks-release-worker` |
| `https://utilities.<DOMAIN>` | blocks-utilities | `prod-blocks-utilities`, `prod-blocks-utilities-worker` |

Every image listens on port `5000`. Tags are commit SHAs. The `-api` and `-worker` images of a
service share a tag, and there is no `latest`. Agents and Studio are optional: their URLs are
configured by `setup.sh` (`AGENTS_URL`, `STUDIO_URL`), but they are not in `deploy/`.

## Contents

| Path | What it is |
|---|---|
| `setup.sh` | The onboarding script. One command per step. |
| `client.env.example` | The client's settings. Copy it to `client.env` and fill it in. |
| `configure.js` | Applies `client.env` to the databases (run by `setup.sh`) |
| `storage-seed.js` | Copies the storage configuration to the new-project seed (run by step 4) |
| `deploy/docker-compose.yml` | Step 3 on a Docker host: the services, TLS (Let's Encrypt), the public JWT certificate, optional Redis/RabbitMQ/MongoDB |
| `template/` | Template databases (not in git, see [The template](#the-template)) |
| `template-tools/` | Builds `template/` from a Blocks environment, with credentials removed |

## Requirements

**Tools:** `bash` (Linux/macOS, or Git Bash on Windows), `mongosh`, MongoDB Database Tools
(`mongorestore`), `openssl` and `curl`. For `deploy/`, Docker with Compose. `az` is only needed for
`CERT_STORAGE=keyvault` without a service principal.

**From the client:**
- a MongoDB, with a user that can write `BlocksRootDb` and `BlocksConfiguration` (or use the
  `mongodb` profile of `deploy/`)
- an Azure Key Vault, and a service principal or managed identity that can read and write its secrets
- a domain: DNS for `os`, `iam`, `release` and `utilities.<DOMAIN>`
- file storage (Azure Blob, AWS S3, an S3-compatible store or SFTP) and an SMTP server

## The five steps

```bash
cp client.env.example client.env      # fill in

bash setup.sh db         # 1 database: restore template/, apply client.env
bash setup.sh cert       # 2 JWT signing certificate -> output/blocks-public.pfx
                         # 3 deploy the services, then:
bash setup.sh check      #   verify step 3
bash setup.sh storage    # 4 file storage (keys go to the Key Vault)
bash setup.sh mail       # 5 mail password (goes to the Key Vault)

bash setup.sh status     # what's done, and the next step
```

The order matters:
- The services can't start without the database (step 1).
- Steps 4–5 sign in to IAM, and IAM signs with the certificate (step 2).
- Steps 4–5 call the running OS service, because only it can write secrets into the client's Key
  Vault (step 3).

Step 1 generates `INSTALL_SECRET` and saves it in `client.env`. Every client secret and certificate
password is derived from it. Keep `client.env` in a secret manager: every later run needs the same file.

### Step 3 on a Docker host

```bash
docker compose -f deploy/docker-compose.yml --env-file client.env --profile edge --profile apps up -d
```

| Profile | Starts | When |
|---|---|---|
| `apps` | all service containers (per service: `os`, `iam`, `release`, `utilities`) | always |
| `edge` | `nginx-proxy` + `acme-companion` (Let's Encrypt for every service URL), and `output/blocks-public.pfx` at `https://os.<DOMAIN>/certs/blocks-public.pfx` | the host is the public entry point |
| `infra` | Redis, RabbitMQ | the client has neither |
| `mongodb` | MongoDB, as the one-node replica set `rs0` | the client has none. Start it before step 1 and wait until it is healthy (`… --profile mongodb up -d --wait mongodb`). From this host, `MONGO_URI` ends in `?authSource=admin&directConnection=true`; set `TENANT_DB_CONNECTION_STRING` to the in-network address `…@mongodb:27017/?authSource=admin&replicaSet=rs0` |

With the `edge` profile, set `PUBLIC_CERT_URL=https://os.<DOMAIN>/certs/blocks-public.pfx`. DNS of the
four service hosts must point at this host, with ports 80 and 443 open.

On Kubernetes or another platform, devops uses the same images and the environment variables in
[deploy/docker-compose.yml](deploy/docker-compose.yml): `BLOCKS_VAULT_TYPE=1`, the
`BlocksSecret__*` connection strings and `KeyVault__*`. The full checklist is in
[AGENTS.md](AGENTS.md#step-3-deploy-the-blocks-services-user-or-devops-then-verify).

### The Blocks CLI on this install

Step 1 also registers the CLI's sign-in client in IAM (`Blocks CLI`: public, device flow, no secret)
and writes the values of the discovery document `https://os.<DOMAIN>/.well-known/blocks.json`: CLI
client id, instance name, public API base URL and routing. Template values from the source
environment are replaced, and a template `BLOCKS_PLATFORM_VERSION` is removed. The settings are
`CLI_CLIENT_ID`, `INSTANCE_NAME`, `PUBLIC_API_BASE_URL` and `API_ROUTING` in `client.env` (all
optional; see the comments there). With the defaults, `deploy/` (no API gateway) advertises the OS
host with routing `os-host`.

The document is served only by an OS image that contains the discovery endpoint (blocks-os `dev`/`stg`
builds today, not yet the `prod-*` tags). The CLI client works either way: `blocks login` uses it
through device flow.
### MongoDB

The OS Data gateway's batch requests run as MongoDB transactions, and MongoDB allows transactions only
on a replica set. A client's own MongoDB should therefore be a replica set (a one-node set is enough) or
MongoDB Atlas; step 1 prints `WARNING: this MongoDB is a standalone server` when it is not. Blocks
still runs on a standalone server, but batch requests fail.

The `mongodb` profile of `deploy/` is already the one-node replica set `rs0`: its healthcheck
([deploy/mongo-rs.js](deploy/mongo-rs.js)) initiates the set on the first start, with the member
`mongodb:27017`, and reports healthy once the node is primary. To convert a client's standalone server,
restart `mongod` with `--replSet rs0` (and `--keyFile` when auth is on), then run
`rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "<host>:27017" }] })` once, with `<host>` the name
the services use.

### Finish

1. Clear Redis (`FLUSHALL`) and restart the services.
2. At `OS_URL`, use **Forgot password** for `cloudsuperadmin@yopmail.com` and set a new password.
   Until then, the account still has the template's development password.
3. Create a project and upload a file.

## Later changes

| Need | Command |
|---|---|
| Re-apply changed settings (URLs, mail server, CLI client, …) | `bash setup.sh db --reconfigure`, then `FLUSHALL` Redis and restart |
| Change file storage (replaces `Default`) | `bash setup.sh storage` |
| Change the mail password | `bash setup.sh mail` |
| Move the private certificate (MongoDB ↔ Key Vault) | change `CERT_STORAGE`, then `bash setup.sh cert` |
| New JWT certificate (signs everyone out) | `FORCE_CERT=1 bash setup.sh cert`, serve the new public file, `FLUSHALL` Redis |
| Update the services | change `*_TAG` in `client.env`, then `docker compose … pull` and `up -d` |
| Wipe and restore from the template (destroys the data) | `FORCE_RESTORE=1 bash setup.sh db`, then steps 2–5 |
| Another settings file | add `--env acme.env` to any `setup.sh` command |

## The template

`template/` holds `BlocksRootDb` and `BlocksConfiguration` as a mongodump, plus `MANIFEST.json` and
`EXPORT-REPORT.txt` (what was exported, and when). It is not in git. To build it from the current
state of a Blocks environment (maintainers):

```bash
# .env.dump: DUMP_MONGO_URI=mongodb://<user>:<pass>@<host>/?authSource=admin   (gitignored)
bash template-tools/export-template.sh             # -> template/
```

The export only reads from the source. It keeps what each collection rule in
[template-tools/template-rules.js](template-tools/template-rules.js) allows, then removes the source's
credentials in a scratch copy ([sanitize-template.js](template-tools/sanitize-template.js)). Before
using a new template, check `EXPORT-REPORT.txt` for unclassified collections. Ship the template with
image tags from the same date.

Upstream: `setup.sh`, `configure.js`, `storage-seed.js` and `template-tools/` come from the
blocks-selfhost package (`db-setup/`, `scripts/`, `template-tools/`). Change them there first, then
copy them here.
