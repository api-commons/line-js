# line-js

The JavaScript (Node.js) implementation of **[Line](https://github.com/api-commons/line-spec)**, a composable edge: a proxy with one setting, `reverse` or `forward`, and nothing else until you declare a module.

```sh
npx @api-commons/line line.yaml
```

```yaml
line: "0.1"
mode: reverse
listen: ":8080"
upstream: https://api.example.com
```

Node 18+ standard library (`http`, `https`, `net`); the only dependency is `yaml`.

## Status

Passes the full Line 0.1 conformance suite: 10 core cases and 44 module cases (54 of 54). Modules: `timeouts`, `cors`, `auth` (API key, JWT with RS256/ES256 from the issuer's published keys), `rateLimit` (IETF RateLimit headers), `routes` (prefix rules, OpenAPI operation matching), `telemetry` (OpenTelemetry traces, logs and metrics over OTLP/HTTP JSON, W3C Trace Context). `routes.overlay` and `boundary` are not provided yet, so declaring them is a refusal to start, as the specification requires.

```sh
npm install
npm run conformance   # expects line-spec checked out next to this repo
```

Each module is its own file under `src/modules/`, imported only when a configuration declares it. Modules from other packages can be added with `register(name, specifier)`.

## License

Apache-2.0. The specification is in [line-spec](https://github.com/api-commons/line-spec).
