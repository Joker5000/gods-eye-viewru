# Russian public camera sources

This document tracks Russian camera directories reviewed for the Russian fork. It is deliberately a source register, not a feed importer: a directory listing is not permission to copy a camera stream, proxy it, or bypass the operator's player.

## Priority cities

| City | Publicly discoverable sources | Current integration status |
|---|---|---|
| Belgorod | [Zapravki Online — Belgorod](https://zapravki-online.info/efir/belgorod) lists one regional TV stream, not a city street-camera feed. [Belgorod.Camera](https://belgorod.camera/) states that public access to its RTS camera project is closed. | No direct CCTV feed registered. Do not attempt to access the closed RTS network. |
| Yekaterinburg | [Zapravki Online — Yekaterinburg](https://zapravki-online.info/efir/ekaterinburg) lists the Shartash lake / UBA camera. [Webcameraonline](https://webcameraonline.ru/russia-1/917-ekaterinburg/) lists five public webcams and links to their source operators. | Candidate sources only; obtain and verify each operator's embed/feed permission and exact player URL before integration. |
| Moscow | [OpenCCTV — Moscow](https://opencctv.org/cameras/russia/moscow/moscow) lists 12 cameras, including traffic and image feeds. | Use only the per-camera embed code supplied by the individual OpenCCTV camera page, retaining its visible attribution link. No bulk scraping or direct-feed extraction. |

## Integration rules

1. Add only feeds whose operator explicitly publishes a public feed and whose terms allow this application's intended use.
2. For OpenCCTV, use the exact embed code from each camera page. Keep the required visible credit link pointing to that camera's OpenCCTV page. Do not alter the player, hide attribution, scrape the catalogue, or proxy around its controls.
3. For third-party players, load them only after a clear user action/consent where required. The third-party operator may receive the viewer's IP address and set cookies.
4. Do not add enforcement/speed-camera inventories as live webcams. Do not add private or closed surveillance networks.
5. Verify the camera's city coordinates, current availability, refresh interval, feed type, operator, and applicable licence/terms before adding a source record. Never invent coordinates or feed URLs.
6. Re-check operator terms and feed availability periodically; operators can withdraw feeds.

## Reviewed references

- [OpenCCTV terms](https://www.opencctv.org/terms) permit embedding using the embed code on an individual camera page, free of charge, with the supplied visible credit link retained. The terms prohibit scraping, bulk downloading, and circumventing access controls.
- [Zapravki Online live-camera directory](https://zapravki-online.info/efir) distinguishes its own open HLS streams from third-party owner players that load only after viewer consent.
- [Belgorod.Camera](https://belgorod.camera/) currently says public access to its camera project is closed.

No camera stream is claimed to be integrated by this document. The entries above are discovery links pending operator-level verification.
