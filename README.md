# Reolink Stamina

[![HACS Custom](https://img.shields.io/badge/HACS-Custom-41BDF5.svg)](https://hacs.xyz) [![Home Assistant](https://img.shields.io/badge/Home%20Assistant-2026.1%2B-41BDF5.svg)](https://www.home-assistant.io) [![Release](https://img.shields.io/github/v/release/marl1w/reolink-stamina-ha?display_name=tag&sort=semver)](https://github.com/marl1w/reolink-stamina-ha/releases) [![Licence: MIT](https://img.shields.io/badge/Licence-MIT-blue.svg)](LICENSE)

*Your NVR has the memory. This has the stamina.*

Reolink hardware records diligently and then makes the footage tedious to get at: one camera at a time, one app or one folder at a time, and nothing that survives the recorder being stolen. Reolink Stamina closes that gap from inside Home Assistant.

The official [Reolink integration][reolink] supplies every device, camera and recording. Stamina uses the camera credentials you already set up there.

## Features

| | |
| --- | --- |
| **[One timeline across every device →](docs/timeline.md)** | Every camera's detections in a single list, with the clip one click away and the playhead already at the event. |
| **[Search footage](docs/visual-search.md)** | Describe what you saw to find new detections. Search runs on a separate host or in a Home Assistant app. Moondream and Cloudflare checks are optional. |
| **[A second copy of what mattered →](docs/cloud-sync.md)** | A clip of each detection sent to your NAS or your own cloud, so the footage outlives the recorder it was written on. |
| **[Learning what is normal →](docs/relevance.md)** | A record of what each camera usually sees, so the handful of events worth opening can be told from the hundreds that are not. |

## Requirements

- Home Assistant 2026.1 or newer, any install type
- The official **Reolink integration**, with at least one **NVR** with a working HDD
- For cloud sync only, one of **Synology DSM**, **WebDAV**, **SFTP Storage**, **OneDrive** or
  **Google Drive** already set up — whichever you use, its connection is reused
- **ffmpeg**, only for converted playback and for cutting clips out of 24/7 footage

## Install

[![Open in HACS](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=marl1w&repository=reolink-stamina-ha&category=integration)

1. HACS → **⋮** → **Custom repositories** → add `https://github.com/marl1w/reolink-stamina-ha`, category **Integration**.
2. Install **Reolink Stamina**, then restart Home Assistant.
3. **Settings → Devices & services → Add integration → Reolink Stamina.**

Setup asks nothing: it discovers your NVRs through the Reolink integration and adds itself to the sidebar. Home Assistant also offers it by itself once a Reolink recorder is set up, as a **Discovered** card.

> **Tested against:** Home Assistant 2026.8.4 · Reolink RLN8-410 (N7MB01) on firmware v3.6.5.562_26062933 · cameras B800, RLC-81MA, Duo 2 PoE, Duo 2v PoE. Other NVRs should work; other *models* of recorder are where surprises live, so reports are welcome.

In case of trouble, see the [FAQ and troubleshooting](docs/faq.md) for symptoms, causes and debug logging.

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Maintained by [marl1w](MAINTAINERS.md).

```bash
make          # what there is to run
make setup    # once
make check    # lint, format, tests, frontend
make preview  # the panel in a browser, no Home Assistant needed
```

## Licence

[MIT](LICENSE) · [Reolink integration][reolink]

[reolink]: https://www.home-assistant.io/integrations/reolink/
