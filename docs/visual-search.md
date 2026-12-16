# Search footage

Select cameras, dates and detection types on the timeline. Open **Search footage**, describe what you saw and select a result to play the recording at the matching second. Select all cameras if you're unsure where it happened.

“Cat in the morning” searches for a cat between 5 a.m. and noon in Home Assistant's time zone. Try “before 7:30”, “after 10pm” or “between 3 and 5pm” to narrow the time. Use the date picker for specific days. Dawn and dusk use fixed hours. For a recording that overlaps two separate time ranges, search uses the longer overlap.

“Kids playing with RC truck” expands RC to “remote controlled toy”. A small toy or an action that happens between snapshots may be missing.

Words for something a Reolink camera detects put those detections first. Car, truck, van, SUV and vehicle match vehicle detections. Dog, cat, pet and animal match animals. Person, man, woman, kid and someone match people, faces and doorbell visitors. Package, parcel and delivery match packages. Results within each group keep the CLIP order. A search without these words, such as “snow on the lawn”, relies on CLIP alone. The labels come from the camera's detection sensors as recorded by Stamina, so snapshots indexed before this feature get them too.

Each search is judged on its own terms. CLIP scores the query against the newest 2,000 snapshots from all cameras, and a result counts as a match when the camera labelled it or when it stands well clear of the rest. When nothing does, search says there is no confident match and offers the closest images separately. With fewer than 30 snapshots in the index, every result shows, closest first.

Search covers the newest 2,000 playable rows in the current filters. Each row gets one result for its best snapshot. The count shows how many rows had an image to compare. A recording can have several detections or none at all.

## What gets saved

Once enabled, Stamina requests low-resolution snapshots when a Reolink detection sensor turns on. An unusual detection gets three: at once, two seconds later and five seconds later. A routine one gets only the first. [Learning what is normal](relevance.md) decides which is which from the detection type and the time of day. When that pairing is no rarer than chance for the camera (a person at the usual hour, the cat at its usual time), the detection is routine. Anything rarer counts as unusual. If an unusual detection fires during a routine one, Stamina still takes the later snapshots. Until a camera has about a week and a few hundred detections behind it, every detection gets three. The check uses the model Stamina built overnight, so it adds no work when a sensor fires.

On TrackMix and other dual-lens cameras they come from the wide lens. Snapshots cover all cameras Stamina monitors, even with the panel closed. Overlapping triggers on one camera join the running set. Stamina takes snapshots on at most six cameras at a time and at most 60 per camera per hour, so a busy street camera cannot keep a small host busy all day. Busy or unavailable cameras can miss a moment. Older recordings and stretches without detections have no images to search.

The service embeds each frame whole and as overlapping square crops along its long side, three for a 16:9 camera, so a car at the edge of a wide view is no longer a few pixels. That costs about four CLIP passes per snapshot, around 60 ms on an Apple M4 and roughly a second on a Raspberry Pi 5. It keeps 320-pixel JPEGs, their detection kinds and CLIP vectors in a local SQLite volume for seven days by default. At about 3,000 snapshots a day that is roughly 330 MB. After an upgrade, the service converts older snapshots in the background and they stay searchable meanwhile. It excludes expired results immediately and deletes expired rows on startup and every 15 minutes. Videos stay on the recorder. Protect this volume and any backups like the recordings themselves.

## Snapshots of what a camera learned

With search on, the chart of what a camera has learned shows a few snapshots from the index for the busiest times of each detection type. Select a bar on the chart for another hour. They are the detections the chart counted, so a pattern learned from the wrong thing is easy to see. Only administrators see them, the same as search.

## Unusual-looking snapshots

**Optional: let learning notice unusual-looking snapshots** in the settings is off by default. It lets [Learning what is normal](relevance.md) use the index for one extra signal: how unlike a camera's usual view a detection's first snapshot looks. The service groups each camera's recent snapshots into up to four typical views, then ranks a new snapshot by how far it is from the closest one. It needs at least 50 snapshots from the camera in the retention window. If the service doesn't answer within two seconds, scoring continues without it.

## Choose where search runs

As an administrator, open the Stamina panel settings. Hover over an information icon or tap it for setup steps.

- **Home Assistant on a Pi**. Copy the `search_service` directory without any private `.env` file to `/addons/stamina_search`. Refresh the app store and install Stamina Search under Local apps. Select **Enable AI search** and save. Stamina starts the app and handles the connection. The Pi app includes CLIP. It has no bundled Ollama server.
- **Another computer**. Install the service below. Select **Enable AI search** and **Host AI search processing externally**, then enter its address and token. The service still runs on your network. Each host has its own index.

## Install on an always-on host

Use a Linux host with Docker Compose and CPU capacity for image indexing. The search service runs separately from Home Assistant. No desktop GPU is required. Model downloads need internet access.

Run these commands from the repository root. Replace `YOUR_LAN_IP` with the search host's LAN address. Keep port 8099 private and restrict access to Home Assistant. HTTP sends the token and images in clear text, so use a trusted LAN or an HTTPS reverse proxy.

```sh
cd search_service
umask 077
test -e .env || {
  echo 'STAMINA_BIND_IP=YOUR_LAN_IP'
  printf 'STAMINA_SEARCH_TOKEN=%s\n' "$(openssl rand -hex 32)"
} > .env
docker compose up -d --build
docker compose exec ollama ollama pull moondream
```

Install `custom_components/reolink_stamina` in Home Assistant and restart Core. Enter `http://YOUR_LAN_IP:8099` and the search token from the private `.env` file. Wait for a new detection to appear in a recording. Only administrators can search.

Keep Home Assistant websocket debug logging off when entering tokens or viewing snapshots. Debug logs can include entire messages.

If the host has little memory, start just the index with `docker compose up -d --build search`. Local ranking works without Ollama. To change retention, set `STAMINA_RETENTION_DAYS` to 1 through 30 in `.env` and run `docker compose up -d`.

## Optional Cloudflare checks

A normal search stays local. CLIP ranks snapshots by likeness and can be fooled, so a vision model can re-check the top results. **Double-check with Cloudflare** in the search dialog applies to one search and is off by default. The setting in Stamina only allows it. Local search always runs first, then the model is asked whether each of the top ten images shows what you searched for. A yes makes the image a match and a no removes it from the matches. With Cloudflare allowed, the service sends your query and those ten resized images to Cloudflare, which uses ten of the day's checks. With Cloudflare off, out of quota or unreachable, it asks the Moondream model on the search host if Ollama runs there. The Home Assistant app does not include Ollama, so on a Pi the check needs Cloudflare. If a model times out or returns nothing, the local ranking still works. Check the recording before relying on a description.

Use a [Workers Free account](https://developers.cloudflare.com/workers-ai/platform/pricing/). It includes 10,000 neurons a day and stops at that allowance. A paid account can incur charges. Stamina cannot verify your billing plan. The cloud model is Mistral Small 3.1. Only the top snapshots of a checked search are sent. Cloudflare says Workers AI keeps no inputs or outputs after answering and does not train on them. Review [how Workers AI processes images](https://developers.cloudflare.com/workers-ai/platform/data-usage/) before enabling it.

If the guide says your host already has credentials, select **Optional: double-check results with Cloudflare AI** and save. Otherwise open [Workers AI](https://dash.cloudflare.com/?to=/:account/ai/workers-ai), select **Use REST API** and [copy the account ID and create a token](https://developers.cloudflare.com/workers-ai/get-started/rest-api/). On the Pi, enter both in the Stamina Search app configuration, enable the free plan option and restart the app. On an external host, add these settings to its private `.env` and run `docker compose up -d`. Then enable Cloudflare checks in Stamina. Keep the Cloudflare token separate from the search service token.

```dotenv
STAMINA_CF_FREE_PLAN=true
STAMINA_CF_ACCOUNT_ID=replace_with_account_id
STAMINA_CF_API_TOKEN=replace_with_api_token
STAMINA_CF_DAILY_LIMIT=100
```

The service counts requests, including failed attempts, separately from Cloudflare's neuron allowance. It allows at most 100 image requests per UTC day, or fewer with `STAMINA_CF_DAILY_LIMIT`. The settings dialog shows the host's limit. A quota error or HTTP 429 stops cloud checks until midnight UTC. Set the limit to zero to disable cloud checks. Changing the account to a paid plan requires turning cloud checks off first to avoid charges.

## Turn it off

Disable visual search in Home Assistant to stop new snapshots and clear the saved connection. Removing the integration leaves the separate Docker volumes in place. Run `docker compose down` in `search_service` to stop the services. Add `--volumes` only if you want to erase the image index, daily counter and downloaded Ollama models too.
