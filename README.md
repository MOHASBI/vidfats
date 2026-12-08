# VidFats

Movies on BMW iDrive 7. TMDB is metadata. Each title plays one HLS stream:
the address configured for it, or, without one, the one the service's video
sources (VixSRC, then VidNest) find from the title's TMDB id. The picture is
decoded by `viddec` into `/dev/shm/mgu-video-vidfats` and drawn by
`mgu-render`. Sound is `audio.m4a` through BMW MediaPlayer when that service
is on the head unit.

```
TMDB  ->  vidfats-d  ->  viddec  ->  /dev/shm/mgu-video-vidfats  ->  mgu-render
                |                         |
                +---- audio.m4a ----------+---- BMW MediaPlayer
```

## What it plays

One HLS stream at a time: H.264 video (8-bit, up to 1080p) with AAC sound, in
MPEG-TS or fragmented MP4 segments, plain or AES-128 with a plain key, the
sound inside the video's segments or as its own playlist.

The head unit has no ffmpeg, so nothing is converted: `vidfats-d` takes the
H.264 and AAC out of the segments as they are. A title offered only as HEVC,
VP9, AV1, 10-bit H.264, AC-3, E-AC-3, DASH, a live stream or anything
copy-protected is refused with that reason on the screen, before or at the
first segment. From a master playlist it picks the best H.264 + AAC variant
at most `maxHeight` tall (30 fps or less first).

A show found by Search opens as its seasons, then that season's episodes
(from TMDB, ten a page); an episode is what plays. Back goes one step: the
episodes, the seasons, the results.

The whole title is fetched before it starts (the car's player needs a
complete sound file), with the percentage on the screen, and is removed when
playback stops.

## Settings

**The TMDB key is entered in the app, on the car.** With no key the app opens
on its Key page: type the 32 characters of the "API Key" (v3) from
themoviedb.org (Settings, API) and press Save. The service asks TMDB whether
the key is good, keeps it in `/var/opt/vidfats-d/state/settings.json` (root's
alone) and uses it at once. It survives updates, is never written to the log
and is never sent back to the app. A key TMDB refuses is not kept; one that
could not be checked because the car was offline is. "Forget the saved key"
on the same page removes it.

The rest is in `native/vidfats-d/config.json`:

```json
{
  "tmdbKey": "",
  "stream": "https://cdn.example/hls/movie/{id}/index.m3u8",
  "streamTv": "https://cdn.example/hls/tv/{id}/{season}/{episode}/index.m3u8",
  "sources": ["vixsrc", "vidnest"],
  "maxHeight": 1080
}
```

- `tmdbKey`: leave it empty and enter the key in the app. A key put here is
  used only while none was entered on the car.
- `stream`: an `https` address you are allowed to play that answers with an HLS
  playlist (`.m3u8`) itself, not a web page with a player in it. `{id}` is the
  TMDB id, `{type}` is `movie` or `tv`. An address with nothing to fill in
  plays the same stream for every title (a test stream).
- `streamTv`: the same for one episode of a show, with `{season}` and
  `{episode}` as numbers. Left empty, `stream` is used for episodes too.
- `sources`: with no stream address, the title's video is found from its TMDB
  id by these sources, in the order given: `vixsrc` (VixSRC) then `vidnest`
  (VidNest). The first that has the title's stream gives it; one that answers
  the title is not there says its reason on the screen, and when only
  unreachable sources fail the refusal stays general. `false` turns the
  sources off, so a stream address is needed after all. The shipped config
  has no address and the sources on.
- `maxHeight`: 144 to 1080.

On the car the service reads `/var/opt/vidfats-d/config.json` first (it
survives updates), then the `config.json` shipped with the tool. Anything
committed to a public repository is public, which is why the key is not kept
there.

What an address offers, and what would be played, from this Mac:

```
node native/vidfats-d/hlsfetch.js probe 'https://cdn.example/hls/movie/550/index.m3u8'
```

## On the car

Needs the MGU Store with its uplink (`mgu-uplink`) online, `mgu-render`
0.6.11 and `mgu-deploy` 0.7.0. Push this repository to GitHub and add it in
the Store on its branch: the Store builds the app on the car and installs the
tools from the committed files.

Root has no internet on the car. Everything that goes out (TMDB, posters, the
stream) runs in `hlsfetch.js` as a uid of the service's own, which the uplink
is told about; `ctl.sock` belongs to the app's uid alone. The service's log is
`/var/opt/vidfats-d/log/vidfats-d.log`.

## Build the app

The kit is the MGU app kit. BMW's `oap-sdk` is not in this repository and
must never be committed. The head unit supplies it from a stock BMW app
already on the car:

- Added to the MGU Store as a repository (`mgu-repo.json`), the Store
  generates the SDK into `oap-sdk/` and runs `kit/tools/build.py` on the car.
- Built here, the package has no `node_modules/oap-sdk`, and the head unit
  generates that module when the package is installed.

```
python3 kit/tools/build.py vidfats
```

That writes `dist/vidfats@0.5.4.tgz`.

## Native tools

```
native/vidfats-d     service (node vfd.js) and its internet helper (hlsfetch.js)
native/viddec        GPU decoder. Host tests: make test
                     Head unit binary: make target  -> prebuilt/viddec (committed)
native/mgu-render-id7-touch   optional full-width touch
native/ytd           not in mgu-repo.json: YouTube stays with RideTube
```

On the unit, `viddec` links the unit's own `libmfxhw64.so`.

## Tests

```
cd native/vidfats-d
VIDFATS_KEEP=1 node test/test_fetch.js   # HLS streams ffmpeg makes here, checked against ffprobe
node test/test_daemon.js                 # the service over its socket, viddec a stand-in
node test/test_sources.js                # the video sources against their stand-ins, and the fetch with one
node test/test_app.js                    # the built app's Key page against the service (build the app first)
# the same on the head unit's Node, as root (uid switching, socket and key file ownership):
cd ../..
docker run --rm -v "$PWD:/src:ro" node:8.16.2-alpine sh -c \
  'cp -r /src /tmp/v && chmod -R a+rX /tmp/v && cd /tmp/v/native/vidfats-d && sh check.sh && node test/test_fetch.js && node test/test_daemon.js && node test/test_sources.js && node test/test_root.js && node test/test_app.js'
```

`VIDFATS_SHOTS=<folder> node test/test_app.js` also writes the pages as PNGs.
