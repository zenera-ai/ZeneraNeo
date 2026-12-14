# API simulator

Open **API simulator** in the local dashboard. The offline tools need no model, network access or API key.

## Cursor inspection

Paste a nonempty JSON array under **Records** and choose a page size from 1 to 50 and a page count from 1 to 10,000. **First page** and **Next page** call Gym's configured pagination runtime. It cycles through the input records as needed. The response shows the opaque token, and the dashboard displays the offset and total for recognized Gym cursors. Editing the inputs resets the cursor.

## HTTP requests

Start a trusted Gym server separately, then set `ZEN_DASH_GYM_PORT` to its port before starting the dashboard. The server only connects to that fixed IPv4 loopback target. Request paths must start with a single slash. Redirects are returned without following them. Gym may make provider calls when generating handlers.

**Load paged OpenAPI example** reads the repository's `packages/gym/test/specs/paged.yaml` with Gym's spec loader. Selecting an operation fills the method and path and lists declared query fields. This is a local catalog, independent of the connected server. Use a different path manually for other Gym documents.

- Choose GET, POST, PUT, PATCH or DELETE. Use URL-encoded query pairs such as `page_size=5&cursor=...`. They append to any query in the path.
- Enter a JSON object of allowed headers. Only Accept, Accept-Language, X-Request-ID and X-Correlation-ID are forwarded. Requests use JSON content type and a dedicated Gym stream. Keep the stream stable across pages.
- Use **Format body** to validate and indent JSON. GET requests ignore the body. Sending a write request asks for confirmation.
- Inspect the first response body, selected headers, HTTP status, duration and byte count. Bodies over 256 KiB are rejected. Never submit credentials or confidential records. Redaction is best effort.

## Load and fault tests

**Benchmark records** repeats the first offline page. **Run Gym GET** repeats a single HTTP GET. Both accept up to 50 attempts, four workers and a delay of up to two seconds per attempt. A failure interval of three substitutes a simulated 503 for every third attempt without contacting the target. Zero disables injection. The dashboard allows two concurrent simulator jobs, each with a 30-second overall time limit. **Cancel requests** stops further work and aborts outstanding requests. Already dispatched requests may still run on the target.

The report lists individual timings including configured delay, the nearest-rank p95 duration, transferred body bytes and injected failures. A null status means an attempt ended without a usable response. Only 2xx responses count as successful. Execution history records a single aggregate entry per job. **Download report** saves JSON metrics without paths, request bodies, response content or headers.
