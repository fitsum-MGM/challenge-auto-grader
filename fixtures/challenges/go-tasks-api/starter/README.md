# Go Tasks API Challenge

Implement a standard-library (`net/http`) JSON Tasks API with:

- `GET /health` -> `200 OK`
- `POST /tasks` -> `201 Created` (validates non-empty `title`, returns `400 Bad Request` otherwise)
- `GET /tasks` -> `200 OK` returning JSON array of tasks
- `GET /tasks/{id}` -> `200 OK` or `404 Not Found`

## Running

```bash
go run .
go test -v ./...
```
