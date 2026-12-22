# Artifacts and result viewing

`packages/contracts/src/artifact-viewer.ts` defines what a viewer receives. [Configured runs](configured-runs.md#results-and-artifacts) defines what each task kind produces, and the [runner protocol](runner-protocol.md#reports-and-artifacts) defines upload and verification.

## Storage

- **ART-1** Each artifact records its safe relative name, kind, media type, byte count, and SHA-256 digest. The server verifies size and digest against the received bytes before accepting the outcome.
- **ART-2** Accepted bytes are stored in PostgreSQL and are immutable. Nothing expires or deletes them, including deleting a runtime.
- **ART-3** Downloads return the original bytes as an attachment. Management downloads are always `application/octet-stream`.

## Result presentation

The server selects what to show and supplies same-origin URLs. The shared viewer builds no URLs of its own, so management and grading use it with different authority.

- **ART-4** A presentation contains the primary result, declared outputs, and [captured inputs](configured-runs.md#captured-inputs). Diagnostics are never included.
- **ART-5** Text shows the whole `answer.txt`. Older outcomes without that file show the saved summary and have no download. When a text input was captured, the viewer can also show the changes against the first one.
- **ART-6** Code shows the changed-file tree, the saved final bytes, the unified patch, and the number of passed checks if any ran. Unchanged repository files are not saved.
- **ART-7** Browser results show the recording, screenshots, and the replay steps that were collected.
- **ART-8** Images need a PNG, JPEG, or WebP header with nonzero dimensions of at most 40,000,000 pixels. Recordings need an EBML header naming `webm`. The server reads headers only; the viewer's browser decodes.
- **ART-9** Invalid UTF-8, binary files, SVG, and media that cannot be decoded show an unsupported message and keep their download. HTML source and other declared HTML outputs appear as escaped text.
- **ART-10** Media responses use `nosniff` and a sandbox policy.

## HTML previews

- **ART-11** HTML runs only in the viewer's browser, in a sandboxed frame. No application server is started for a bundle.
- **ART-12** Opening a preview needs dashboard or grading authority and issues a random 256-bit link that expires after 30 minutes. Only its SHA-256 hash is stored. Each opening issues a new link.
- **ART-13** The link alone grants access; cookies are ignored. It serves only the entry page and assets of that one result. Diagnostics, other attempts, and unlisted paths return 404. The link works until it expires, even after logout.
- **ART-14** Every preview response is sandboxed with an opaque origin, even when opened directly. Scripts run, but cannot read dashboard cookies, storage, or the parent page, make network requests, submit forms, open windows, or navigate the dashboard. Scripts, styles, images, media, and fonts load only from the same bundle, inline, or from the `data:` and `blob:` sources the policy allows.
- **ART-15** Only the dashboard origin may frame a preview, and the dashboard may frame only preview URLs.
- **ART-16** Viewports are desktop (1280×800), tablet (768×900), and mobile (390×844), scaled to fit.

Channels that Content Security Policy does not cover, such as WebRTC, are not blocked. A preview could use one to reveal that someone viewed it.

## Anonymous access

[Blind grading](blind-grading.md#authority-and-anonymous-output) defines which fields a grader receives. File names become neutral labels and URLs use positions instead of artifact IDs. Submitted content is never rewritten, so source paths, patches, and the content itself can still identify their author.
