# MOVIN × 6thSense Viewer

A viewer that shows a MOVIN TRACIN-R1 take and a 6thSense EGO take on one time axis, lets you line the two up frame by frame, and writes the aligned pair out.

## Run

```bash
npm install
npm run dev        # http://localhost:5173 (Chrome, Edge)
npm run app        # build, then open in an Electron window
npm test           # unit tests
```

The videos are HEVC, so the machine needs a GPU that decodes HEVC in hardware.

## Build (Windows, macOS)

```bash
npm run dist        # Windows: release/MOVIN-6thSense-Viewer-<version>.exe (portable)
npm run dist:mac    # on macOS only: release/…-mac-arm64.dmg, …-mac-x64.dmg and the zips
```

GitHub Actions (`.github/workflows/build.yml`) does the same on both platforms. Every push and pull request runs the type check and the tests. Pushing a version tag such as `v0.1.9` builds the Windows and macOS apps and attaches them to a **draft release** for that tag, which you publish by hand once it is good. Starting the workflow by hand from the Actions page keeps the apps as artifacts of that run. The released apps are built without the Hands panel (`VITE_HANDS=0`).

- There is no signing certificate. The Windows app is unsigned and the macOS app is signed ad hoc. A macOS app that was downloaded has to have its quarantine flag cleared once before it opens: `xattr -cr "/Applications/MOVIN 6thSense Viewer.app"`.
- On a laptop with two graphics chips the app asks for the fast one (`force_high_performance_gpu` in `electron/main.cjs`).
- `tools/build_mac_zip.py` makes a macOS zip without a Mac, for when Actions is not an option. That zip is not signed at all.

## Web

The viewer also runs as a web page: <https://movin3d.github.io/MOVIN-6thSense-Viewer/> (Chrome or Edge, with a GPU that decodes HEVC). Every push to `main` builds and publishes it (`web` job of `.github/workflows/build.yml`).

The page opens with the sample recordings in its list. They are not in this repository; they lie in a public dataset, <https://huggingface.co/datasets/rdsy/MOVIN-6thSense-Sample-Dataset>, and are read in parts as they are looked at (`src/core/remote.ts`), so a take opens without its videos and point clouds being downloaded first.

The page is for looking at the samples and differs from the desktop app in this:

- It shows only the recordings of its dataset. There is no **Open folder** and nothing can be dropped on it; a **Get the dataset on Hugging Face** button in its place leads to the dataset.
- There is no **Alignment** panel, no trim and no export: the samples are aligned exports already, and a page has nowhere to write. The Hands panel is left out as well.
- It opens with *Loading the sample recordings*, and says *Loading the recording* over the views while another recording is being read (the desktop app shows the same while it reads a take).

- It starts in **Free view**, from in front of the person, with the **Character** layer on.

A build is the web page when it is given an address for its samples, and the desktop app when it is not; both are built from the same branch.

- `VITE_DATA_URL` names the folder the page reads its samples from at build time (in the `web` job). When it is the `resolve` address of a Hugging Face dataset, the Dataset button leads to that dataset. The recordings are listed by their folders (T1, T2, …), and `VITE_DATA_FIRST` (or `?first=`) names the folder of the one the page opens with. `?data=<address>` on the page's address names another one.
- Such a folder holds take folders (to any depth) and a `manifest.json` that lists them: `node tools/make_manifest.mjs <folder>`. The server has to allow requests from the page (CORS) and should answer `Range` requests.

## Use

1. **Open folder** (or drop folders on the window): pick a TRACIN take folder (the one with `slots.idx`), an EGO take folder (the one with `video_live_0000.mp4`), or a folder above them that holds many of both. Takes recorded together are paired by their start times. With several recordings open, the list in the top bar names each by the folder it lies in.
2. Line the two takes up in the **Alignment** panel on the right.
   - `[` and `]` (or the ◀ ▶ buttons) start EGO one frame earlier or later; with Shift, ten frames. TRACIN stays where it is.
   - **Confirm & trim** locks the offset and keeps only the part the two takes share. **Edit** unlocks it again. The source files are never changed.
   - **Export…** writes both takes, trimmed, as two take folders in their own formats (`<name>_aligned`). Video is copied without re-encoding. The format is described in [docs/ALIGNED_EXPORT_SPEC.md](docs/ALIGNED_EXPORT_SPEC.md).
3. To export only a part, set **In** and **Out** at the playhead (`I`, `O`) or drag the edges on the timeline.
4. Playback: Space plays and pauses, ←/→ step one frame (Shift: ten), Ctrl+←/→ jump one second, Home/End go to the start and end of the common part. Ctrl+Z / Ctrl+Y undo and redo.

There is one sign rule: `t_TRACIN = scale × t_EGO + offsetSec`. A positive offset means EGO started later.

### Panels

- **TRACIN** (top): the 3D view. *EGO view* sits behind the EGO camera and follows the head; *Free view* orbits with the mouse. The TRACIN video sits in the top right corner of the 3D view with the motion drawn on it; click it to enlarge. The switches in the title bar turn the skeleton, contour and keypoints on the video, and the character, point cloud and EGO camera in 3D, on and off.
- **EGO** (bottom): the left and right eye pictures side by side.
- **Glove** (bottom right, only when the EGO folder holds `glove_left.bin` / `glove_right.bin`): the pressure of the 6thSense gloves at the EGO frame on screen, both hands from the palm side, one dot per pressure cell. Colours are counts above the unloaded glove; the title shows the highest count on each hand.
- **Motion** (right): says whether the TRACIN folder holds the online motion (`motion.bin.zst`, worked out while recording) and an offline motion (`motion_offline.bin.zst`, worked out again afterwards). When there is an offline motion, **Show offline next to online** splits the TRACIN panel into two 3D views, Online and Offline, each with the TRACIN video and its own motion drawn on it. The two views move together. The rule for the offline file is section 7.5 of [docs/ALIGNED_EXPORT_SPEC.md](docs/ALIGNED_EXPORT_SPEC.md); `tools/mark_offline_motion.py` checks a file against its take and marks it.

## Hands (polishing TRACIN fingers with EGO hand tracking)

Done in the **Hands** panel on the right. The panel is left out of the released apps; run from source to use it. The EGO take needs its stereo calibration (`calibration.json`).

1. **Track hands**: finds the wearer's two hands in every EGO frame. The model is the MediaPipe Hand Landmarker (Apache-2.0) that ships with the app; nothing goes over the network. Each eye is searched on its own and the two results are combined by triangulation.
2. **show**: draws the hands found on the EGO pictures. The lines are the combined 3D hand projected into that eye; the white dots are where the model put the landmarks in that eye. A faint hand was seen by one eye only.
3. **polished fingers**: combines the 15 finger joints of each TRACIN hand with the EGO hand and shows the result in the 3D view. The select box next to it picks how they are combined (see below). Fingers are rotations relative to the palm, so it does not matter where on the head the EGO camera sits; only the time alignment has to be right. Wrists and arms are not touched.
4. **TRACIN fingers on EGO**: draws the finger pose of the TRACIN motion (blue lines) over the hand in the EGO pictures. Turn *polished fingers* on and off to compare it with the real fingers.
5. **Export polished…**: writes the polished TRACIN take as a folder `<name>_polished` (`<name>_polished_aligned` for half of an aligned pair). The format is the same and only the finger rotations differ; the source is not changed. `take.json` gets a `movin_hand_polish` entry (model, method, statistics, how much of TRACIN was used per angle), and `hand_polish.csv` says for every slot how much the fingers lean on EGO (0–1).

Changing the alignment offset recomputes the polished motion for the new offset. The code is in `src/core/hands` (fisheye model and virtual pinhole crops, stereo combination, retargeting, fusion over time). The hand model sits behind the `HandModel` interface, so another model can take its place.

### How the two are combined

**blend (default).** Every finger angle is treated as one smooth signal that both devices measure.

- A bone's rotation is split into "where it points" (bend, spread) and "how far it has turned about its own axis" (roll). Landmarks cannot tell roll, so roll is always TRACIN's. The thumb bones of the sample take carry about 30° of roll.
- An EGO measurement is trusted more or less from frame to frame. It is trusted less when only one eye saw the hand, when the model's score is low, when a finger comes out beyond its joint limits, or when the angle moves the finger towards the camera (along the line of sight).
- How useful TRACIN is for each angle is measured on the take itself: where EGO sees well, the two are compared, which gives a weight and a mean difference per angle. On the sample only the bend of the first joint of the four fingers had a weight of 0.2–0.75 (correlation 0.3–0.6); the other angles were near 0. The "TRACIN" line in the panel shows these values.
- A Kalman smoother (`smoother.ts`) combines the two over time. It filters out EGO's frame-to-frame jitter (3–5° per angle on the sample) and bridges the short gaps where EGO lost the hand.
- When EGO loses the hand, the result follows the corrected TRACIN for 0.5 s and then returns to TRACIN's own values over 2 s. A stretch EGO did not see for long is bit-identical to the source.

**swap.** The first method, kept for comparison. It replaces the finger rotations wholesale wherever EGO saw the hand and blends over 8 slots at the ends of each stretch. Roll is lost (31° on average for the thumb), and a gap in EGO longer than 0.13 s falls back to the TRACIN source.

On the sample take, with EGO frames hidden on purpose and the method asked to fill them in (RMS difference from the hidden EGO measurement; the measurement's own noise is about 5°):

| Hidden for | TRACIN source | swap | blend |
|---|---|---|---|
| 1 frame | 21.0° | 7.6° | 5.8° |
| 0.13 s | 21.0° | 21.0° | 6.8° |
| 0.5 s | 21.8° | 21.8° | 10.7° |
| 1 s | 21.4° | 21.4° | 12.8° |
| 4 s | 20.3° | 20.3° | 15.1° |

The RMS angular acceleration from slot to slot was 1.02° for the TRACIN source, 1.24° for swap and 0.30° for blend. The reference in this comparison is EGO (MediaPipe) itself, so it measures agreement with EGO, not the error against the real hand.

## Layout of the code

- `src/core/tracin` take reader (indexes, zstd records, motion and forward kinematics, point cloud, overlay, projection onto the video)
- `src/core/ego` EGO take reader (segments, frame times from `frame_map.csv`, cutting out the eyes)
- `src/core/media` MP4 sample index and a frame-accurate WebCodecs decoder
- `src/core/align` alignment arithmetic
- `src/core/export` writing trimmed takes and aligned pairs
- `src/core/hands` EGO hand tracking and polishing of TRACIN fingers
- `src/app` the screen (React, three.js)
- `tools/` checks and build helpers (`check_export.py`, `mark_offline_motion.py`, `build_mac_zip.py`)
- `sample-data/` takes for the tests (not in git)

## License

Apache-2.0. See [LICENSE](LICENSE).
