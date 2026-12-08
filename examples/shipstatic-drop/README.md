# Zero-Config Anonymous Drop (ShipStatic CLI)

Publishes a file or directory anonymously using `npx -y @shipstatic/ship` with
zero account or config, wrapped behind a **192-bit random URL path token**
(`/s/<token>/`) so anyone hitting the subdomain root from Certificate
Transparency logs only sees `Not found`.

## Usage

```sh
node examples/shipstatic-drop/drop.mjs examples/shipstatic-drop/preview.html
```
