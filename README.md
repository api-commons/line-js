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

Passes the Line 0.1 **core** conformance suite (10 of 10). No modules yet: a configuration that declares one, or a `boundary`, is refused at startup, as the specification requires. A line never ignores a setting.

```sh
npm install
npm run conformance   # expects line-spec checked out next to this repo
```

Modules will ship as separate packages (`@api-commons/line-<module>`) that register themselves when imported, so an install contains only the modules it uses.

## License

Apache-2.0. The specification is in [line-spec](https://github.com/api-commons/line-spec).
