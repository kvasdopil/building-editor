# Insights: LiDAR tile cache in Vercel Blob

- Capped IGN tiles are exactly 4,500,016 bytes (500,000 points × 9 bytes + 16-byte header), and
  local Skog tiles reach 3.99 MB. Vercel refuses a buffered function response over 4.5 MB, so a
  capped IGN tile sat at the limit. The tile routes now stream their bodies; recorded in ADR 0014
  and the production deployment spec.
- Vercel Blob access (private or public) is fixed per store at creation, not per blob.
  `@vercel/blob` 2.9 `get()` returns `null` on a missing blob, so a miss needs no error handling.
- Vercel's CDN cache is per deployment: every deploy starts cold, which is why the CDN alone never
  made a cold Skog tile rare. Recorded in the production deployment spec.
- `next/server`'s `after` cannot be called outside a request, so the cache takes it as a `defer`
  option from the route rather than importing it; tests and `yarn advice` await the write instead.
- Before this change oxlint type-checked the `scripts/lib/*.test.mjs` files without Node's types,
  so `node:test`'s `test()` looked untyped and `no-floating-promises` never fired. `@vercel/blob`'s
  declarations import `stream` and `undici`, which brought Node's types into that program once
  `yarn advice` reached it through `skog/cache.ts`; every top-level `test(...)` then failed the
  rule. The calls are now `void test(...)`, as the rule's own help suggests.
