# Node CRUD Runner (`node-crud`)

The `node-crud` runner evaluates Express-based Node.js CRUD submissions implementing the `/person` API.

## How the Sidecar Harness Works

The runner launches two isolated containers via `@grader/sandbox`: the candidate server runs inside `grader-node-crud-deps:1` (`--network none`, `--read-only`, `--memory 256m`, `--pids-limit 128`, non-root `65534`) executing `node index.js` with `NODE_PATH=/opt/deps/node_modules`, and a separate trusted harness container runs `node run.js` joined to the server's network namespace (`--network container:<server>`). Both containers share only `127.0.0.1` while keeping separate PID namespaces, `/tmp` mounts, filesystems, and `stdout`/`stderr` streams, so only the single `GRADER_REPORT_V1 <json>` line emitted by the harness is trusted.

## Building the Dependency Image

The dependency image pre-installs only the template's production dependencies (`express`) with `--ignore-scripts`:

```bash
npm run challenge:build:node-crud
```

This builds `grader-node-crud-deps:1` from `challenges/node-crud/Dockerfile`.

## Test Cases and Accepted Status Codes

All accepted HTTP status codes are defined in one table (`ACCEPTED_STATUSES`) in `challenges/node-crud/harness/harness.js`:

| Test ID                          | README Ref | Level         | Accepted Statuses   | Description                                                                           |
| -------------------------------- | ---------- | ------------- | ------------------- | ------------------------------------------------------------------------------------- |
| `list-persons`                   | `README-2` | `required`    | `200`               | `GET /person` returns a JSON array                                                    |
| `create-person`                  | `README-2` | `required`    | `200`, `201`        | `POST /person` returns created person with server-generated UUID `id`                 |
| `create-empty-hobbies`           | `README-3` | `required`    | `200`, `201`        | `POST /person` accepts `hobbies: []`                                                  |
| `server-generates-id`            | `README-3` | `required`    | `200`, `201`        | `POST /person` ignores client-supplied `id` and generates a new UUID                  |
| `get-person-by-id`               | `README-2` | `required`    | `200`               | `GET /person/:id` returns the created person                                          |
| `list-contains-created`          | `README-2` | `required`    | `200`               | `GET /person` includes the created person                                             |
| `update-person`                  | `README-2` | `required`    | `200`               | `PUT /person/:id` updates fields and persists on subsequent `GET`                     |
| `delete-person`                  | `README-2` | `required`    | `200`, `204`        | `DELETE /person/:id` removes the person; subsequent `GET` returns `404`               |
| `validation-missing-name`        | `README-3` | `required`    | `400`, `422`        | `POST /person` without `name` is rejected                                             |
| `validation-age-not-number`      | `README-3` | `required`    | `400`, `422`        | `POST /person` with non-numeric `age` is rejected                                     |
| `validation-hobbies-not-array`   | `README-3` | `required`    | `400`, `422`        | `POST /person` with non-array `hobbies` is rejected                                   |
| `validation-hobbies-not-strings` | `README-3` | `required`    | `400`, `422`        | `POST /person` with non-string elements in `hobbies` is rejected                      |
| `unknown-route`                  | `README-4` | `required`    | `404`               | `GET /some-non/existing/<random>` returns `404`                                       |
| `malformed-json`                 | `README-5` | `required`    | `400..499`          | `POST /person` with malformed JSON returns `4xx` and server stays alive               |
| `cors-simple`                    | `README-6` | `required`    | `200`               | `GET /person` with `Origin` returns `Access-Control-Allow-Origin`                     |
| `get-unknown-person`             | `README-2` | `recommended` | `404`               | `GET /person/<random-uuid>` returns `404`                                             |
| `update-unknown-person`          | `README-2` | `recommended` | `404`               | `PUT /person/<random-uuid>` returns `404`                                             |
| `delete-unknown-person`          | `README-2` | `recommended` | `404`               | `DELETE /person/<random-uuid>` returns `404`                                          |
| `invalid-uuid`                   | `README-2` | `recommended` | `400`               | `GET /person/not-a-uuid` returns `400`                                                |
| `cors-preflight`                 | `README-6` | `recommended` | `200`, `204`        | `OPTIONS /person` returns `Access-Control-Allow-Origin` and `POST` in `Allow-Methods` |
| `json-content-type`              | `README-2` | `recommended` | `200`               | `GET /person` includes `application/json` `Content-Type`                              |
| `no-stack-leak`                  | `README-5` | `recommended` | `400`, `404`, `422` | Error responses do not leak `node_modules` or `.js:<line>` stack traces               |

## Adding a Fixture and Expected Failures

1. Add a directory under `challenges/node-crud/fixtures/<fixture-name>/` containing `package.json` and `index.js` (using only dependencies from `challenges/node-crud/template/package.json`).
2. If it is a mutant fixture, add an entry in `packages/runners/src/node-crud/expected-failures.json` mapping `<fixture-name>` to `{ "required": [...], "recommended": [...] }`.
3. Run the Docker integration suite to verify:

```bash
npm run challenge:build:node-crud
SANDBOX_TESTS=1 npm test --workspace=packages/runners
```

## Known Limits

- The challenge README specifies no HTTP status codes, so ambiguous endpoints accept common REST conventions (for example `200` or `201` on create, `200` or `204` on delete, `400` or `422` on validation errors, and any `4xx` on malformed JSON).
- A candidate server can attempt to recognize test traffic patterns.
- To defend against hardcoded responses, every test generates randomized names, ages, hobbies, and UUIDs from the injected random source.
