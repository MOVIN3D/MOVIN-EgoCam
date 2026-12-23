# Aligned and trimmed TRACIN + EGO data specification (movin.alignment/1)

This is the format of the data produced by **Export** in MOVIN + EgoCam (called MOVIN × 6thSense Viewer up to 0.1.15). It is the result of taking a pair of takes recorded simultaneously of the same scene, a TRACIN-R1 take and a 6thSense EYE2 Pro (EGO) take, aligning them in time, and exporting them trimmed to the same range. It is written on the assumption that the data is used as input for model training.

- Target viewer: MOVIN + EgoCam, formerly MOVIN 6thSense Viewer, 0.1.0 (builds from 2026-12-01 onward; builds that have `sync.csv`)
- The format of the TRACIN files themselves follows the document **"TRACIN-R take data format (format_version 1)"**. This document describes only the parts needed for training and the parts that Export changes.
- The EGO files are in exactly the format written by the camera (firmware 1.8.17, contract 1.3). There is no separate official document, so the EGO descriptions in this document are what was confirmed from actual files.

---

## 1. Summary

| Item | Content |
|---|---|
| One pair | Two folders: `<TRACIN take name>_aligned/`, `<EGO take name>_aligned/` |
| Time reference | **TRACIN is the reference axis.** The time of TRACIN slot `k` = `k / 60` seconds (the first slot of the exported take is 0 seconds) |
| Frame correspondence | A single file, **`sync.csv`**, is all that is needed. It is a **30 Hz grid table**: one row per 2 TRACIN slots, one EGO frame in each row |
| TRACIN | Exactly 60 Hz slots. Pose (55 bones, motion), lidar point cloud (20 Hz = every 3 slots), 2D overlay (20 Hz), video 1920×1200 HEVC 60 fps |
| EGO | Nominal 30 fps, **actually about 30.05 fps** (section 4.1). Video 4000×1200 HEVC (one image with the IMU strip + right eye + left eye joined horizontally), stereo calibration values |
| Range | The range starts at a slot that is the start of a lidar sweep (sub 0) and on which an EGO frame lies, and ends in **units of 6 slots (100 ms)** (section 6.3) |
| Lossless | Pose, point cloud and overlay records are the original bytes as they are; video is cut and copied without re-encoding |

When `sync.csv` is read from the top, the three streams match exactly in count.

```
TRACIN slot   0 1 2 3 4 5 | 6 7 8 9 10 11 | …     camera, pose: every slot
lidar         b x x b x x | b x x b x  x  | …     point cloud, overlay: every 3 slots
sync.csv row  0   1   2   | 3   4    5    | …     EGO frame: one per row (= every 2 slots)
```

The basic flow when using the data for training:

```
for row in sync.csv:                      # one row = 2 TRACIN slots (row.slot, row.slot + 1) = one EGO frame
    ego_image  = frame number row.frame_in_segment in decoding order of video_live_{row.segment:04d}.mp4 in the EGO folder
    pose       = motion of slot row.slot in the TRACIN folder (only when row.has_pose == 1)
    tracin_img = frame number row.tracin_video_frame in decoding order of the TRACIN video.mp4 (none if empty)
    points     = point cloud of the lidar sweep that slot row.slot belongs to (3 rows = 2 sweeps)
    |row.dt_ms| = time difference between the EGO frame and the slot, within half an EGO frame (about 16.6 ms)
```

**The reader must not decode the EGO video from the beginning and count "the n-th frame = the n-th row".** Because EGO is slightly faster than 30 fps, one frame is left out of the table about every 20 seconds (section 3). The reader must always select the frame by the table's `segment` and `frame_in_segment`.

---

## 2. Folder layout

Two folders are created under the Export destination folder.

```
<export location>/
├─ take_20261201-142750_aligned/          TRACIN
│   ├─ take.json
│   ├─ slots.idx
│   ├─ chunks.idx
│   ├─ motion.bin.zst
│   ├─ motion_offline.bin.zst             (when offline motion exists, section 7.5)
│   ├─ points.bin.zst                     (when present in the original)
│   ├─ overlay.bin.zst                    (when present in the original)
│   ├─ video.mp4                          (when present in the original)
│   └─ sync.csv
└─ ego_20260930_181915_1690CC_aligned/     EGO
    ├─ video_live_0000.mp4 …              (renumbered from 0000)
    ├─ frame_map.csv
    ├─ metadata.json
    ├─ calibration.json
    ├─ encode_gaps.json                   (when present in the original)
    ├─ diagnostics.json, take_context.json, card_verify.json   (when present in the original, copied as they are)
    ├─ glove_*.bin, glove_*.timing.csv, glove_*.anchors.csv    (glove streams, when present: copied whole, not cut;
    │                                                           their host times match host_recv_us of frame_map.csv)
    └─ sync.csv                           (identical to the one in the TRACIN folder, down to the byte)
```

- **Name**: the original folder name + `_aligned`. Even when an already exported pair is exported again, only one `_aligned` is appended.
  (Builds before the afternoon of 2026-12-01 appended it repeatedly, as in `_aligned_aligned`.)
- **Finding the partner**: if the `movin_alignment.pair` values of two folders are the same, they are one pair (section 5). The time in a folder name comes from each device's own clock and may differ between the two, so it is not used to decide the pairing.
- Each of the two folders is in the original format of its device, so when it is opened again in the viewer, it opens in the aligned state.
- Unknown files can be ignored.

---

## 3. sync.csv — 30 Hz grid correspondence table

One row per 2 TRACIN slots. Row `k` corresponds to slot `2k` (and `2k+1`) and holds the EGO frame closest to that slot's time. Number of rows = number of slots / 2. The first line is the header, the delimiter is `,`, the line ending is `\n`, and the encoding is ASCII.

| Column | Format | Meaning |
|---|---|---|
| `row` | Integer, from 0 | Row number `k` |
| `slot` | Integer | `2k`. The TRACIN slot of this row (the next slot `2k+1` also belongs to this row) |
| `ego_frame` | Integer, from 0 | EGO take frame number = row order in `frame_map.csv` (from 0, excluding the header) |
| `segment` | Integer | EGO video file number. File name `video_live_{segment:04d}.mp4` |
| `frame_in_segment` | Integer, from 0 | **The frame index when that file is decoded from the beginning** (decoding order = display order, no B-frames) |
| `capture_seq` | Integer | The capture sequence number of the EGO camera. See the caution in section 4.3 |
| `ego_t_s` | Real, 6 decimal places | The time of this EGO frame, on the **TRACIN time axis** (seconds). Slot `s` is at `s/60` seconds |
| `dt_ms` | Real, 3 decimal places | `(ego_t_s − slot/60) × 1000`. Positive when the EGO frame is later than the slot |
| `has_pose` | 0 or 1 | 1 if slot `2k` has a pose (motion record, `motion_floats = 989`) |
| `tracin_video_frame` | Integer or blank | The TRACIN video frame of slot `2k`. The index when `video.mp4` is decoded from the beginning. Blank if there is no video |

Example (T1 set, first rows and last row):

```
row,slot,ego_frame,segment,frame_in_segment,capture_seq,ego_t_s,dt_ms,has_pose,tracin_video_frame
0,0,0,0,5,1687,0.004768,4.768,1,3
1,2,1,0,6,1688,0.038047,4.713,1,5
2,4,2,0,7,1689,0.071325,4.659,1,7
…
782,1564,783,1,667,2470,26.061953,-4.713,1,1567
```

**Where an EGO frame is left out of the table** (the same T1 set, near 13 seconds):

```
row,slot,ego_frame,…,ego_t_s,dt_ms,…
390,780,390,…,12.983443,-16.557,…
391,782,391,…,13.016721,-16.612,…
392,784,393,…,13.083279,16.612,…      ← EGO frame 392 is not used in any row
393,786,394,…,13.116557,16.557,…
```

Points to know:

- **Why a frame is left out.** TRACIN is exactly 60 Hz, but the EGO sensor in "30 fps mode" actually captures at about 30.05 fps (the camera's own `metadata.json` values `capture_fps` and `live_encode.segments[].fps` are that value). The EGO frame arrives about 0.05 ms earlier than the slot with each row, and when that difference reaches half a frame (about 16.6 ms), the next EGO frame becomes closer to that row. At that point one EGO frame is left out of the table. This happens for the first time about 10 seconds after the aligned position, and then once about every 20 seconds. The frames that are left out are still present in the video files.
- **`dt_ms` does not accumulate.** It is always within half an EGO frame (about ±16.6 ms). As in the example above, it crosses from −16.6 to +16.6 where a frame is left out.
- **If the same EGO frame appears in two rows**, that is a place where the camera dropped a frame (a gap in `capture_seq`). The EGO image of that row is the same as that of the previous row.
- **Seen from the EGO side**: the table's `ego_frame` starts at 0 and increases by 1 per row (by 2 where a frame is left out), and the last row is the last frame of the exported EGO take.
- **If slot `2k+1` is needed** (60 Hz pose, etc.), the reader uses the EGO frame of row `k` as it is, or compares directly with `ego_t_s`.
- This table records, as it is, the result of the time model (section 6.2) that the viewer used for alignment. The receiving side does not need to re-implement the time model.

---

## 4. EGO folder

### 4.1 Video `video_live_NNNN.mp4`

| Item | Value |
|---|---|
| Codec | HEVC (H.265) Main, `hvc1`, no B-frames |
| Size | 4000 × 1200, a keyframe every 30 frames |
| Frame rate | **Nominal 30 fps, actually about 30.05 fps.** The camera setting name is `GST MJPEG 4000x1200@30`, but the sensor captures about every 33.28 ms on its own clock. The sensor exposure clock and the host clock of the same take agree within 67 ppm, so this is not a clock error. The camera API has no external trigger and no fixed 30.000 fps setting. The MP4 timestamps are written with the nominal value of 30.000 fps, so they are not to be used as times |
| Color | full range (`live_encode.segments[].range.coded = "full"` in `metadata.json`). If the decoder interprets it as limited range, the image has washed-out colors |
| Container | The exported files are ordinary (non-fragmented) MP4, with no edit list |

**Horizontal layout of one image** (`eye_crop_x` in `calibration.json` is the authoritative answer. The values below are those of the device that was checked):

| x range (px) | Content |
|---|---|
| `[0, 160)` | IMU and sensor time barcode strip. The 300 Hz IMU values and the exposure time are contained in every frame (restored with the camera-side tool `tools/imu_from_video.py`) |
| `cam0`: `[160, 2080)` | **Right eye** (`cam0.position = "right"` in `calibration.json`), 1920 × 1200 |
| `cam1`: `[2080, 4000)` | **Left eye** (`cam1.position = "left"`), 1920 × 1200 |

**The trimmed leading part**: because the video is cut without re-encoding, the first file of each take starts at a keyframe. Therefore up to 29 frames at the front of `video_live_0000.mp4` do not belong to the take (`frame_in_segment` 0–4 in the example of section 3). **The frames that belong to the take are only those listed in `frame_map.csv`.** The last file ends at the last frame of the take.

### 4.2 `frame_map.csv`

`segment,frame_in_segment,capture_seq,host_recv_us`. One row per take frame, in take order.

- `segment`, `frame_in_segment`: the same as in section 3.
- `capture_seq`: the sequence number, counted from 1, of the frames received by the camera. A gap is a frame the camera dropped.
- `host_recv_us`: the wall-clock time at which the camera host received the frame (epoch µs). Because it is a reception time, it jitters by tens of ms. It is not the exposure time.

### 4.3 Caution: when the original `frame_map.csv` is incomplete

The camera's `frame_map.csv` may list only some of the video frames (for example, the rows of the last segment are missing). Even so, the viewer uses the listed rows as they are.

| Frame | Value in the exported `frame_map.csv` |
|---|---|
| Frames listed by the camera | The camera's `capture_seq` and `host_recv_us`, **as they are** |
| Frames not listed | **Estimated values.** `capture_seq` continues counting from the nearest listed frame by the number of frames (assuming that no frames were dropped in between). `host_recv_us` is computed from a straight line (actual frame rate, epoch µs) fitted to the listed frames |

- The estimated rows are recorded in `movin_alignment.egoFrameMapEstimated` of the EGO `metadata.json` as `[[first row, last row], …]` (row numbers of the exported `frame_map.csv` counted from 0, last row inclusive). If this key is absent, all rows are camera values.
- In an estimated range, too, the times follow the actual frame rate (about 30.05 fps). Therefore `sync.csv` works normally in this range as well. However, if the camera dropped frames in this range, those gaps cannot be known.
- In the viewer's Alerts this is shown as `frame_map.csv lists N of M video frames …` (original) or `N rows of frame_map.csv were estimated …` (edited copy).

> Builds before the afternoon of 2026-12-01 discarded even the listed rows in this case and regenerated all values (`capture_seq` from 1, `host_recv_us` as µs from the first frame of the take rather than epoch, and times at the nominal 30.000 fps). If `host_recv_us` is smaller than 10¹⁵, the data is the output of such a build and is to be exported again from the original.

> Confirmed case: the sample `ego_20260930_181915_1690CC` has 2592 video frames (3 files), but `frame_map.csv` has only 1802 rows, for segments 0 and 1. However, `encode_gaps.json` records `frame_map_rows: 2592`. This needs to be checked on the camera side. **The T1 set is this case**: of its 784 rows, the first 116 rows (original frames 1686–1801) are camera values and the following 668 rows are estimated values (`egoFrameMapEstimated: [[116, 783]]`). The times of the estimated range also follow the actual rate of 30.049 fps measured from the rows the camera listed.

### 4.4 `calibration.json` (stereo calibration)

`schema: "opencv-stereo"`, `distortion_model: "kannala_brandt"` (the OpenCV `cv2.fisheye` model). It is copied as it is from the original.

| Key | Meaning |
|---|---|
| `image_size` | `[1920, 1200]`. The image size of one eye. Coordinates are **relative to the cropped eye image** (x in the full 4000 px frame minus the start value of `eye_crop_x`) |
| `eye_crop_x.cam0`, `.cam1` | The x range `[start, end)` of each eye in the full frame |
| `cam0.K`, `cam1.K` | 3×3 intrinsic matrix |
| `cam0.dist`, `cam1.dist` | fisheye distortion `[k1, k2, k3, k4]` |
| `cam0.position`, `cam1.position` | `"right"` / `"left"` |
| `stereo.R`, `stereo.T` | Extrinsic parameters between the two cameras (m). Judging from the values, they appear to follow the OpenCV `stereoCalibrate` convention **`X_cam1 = R · X_cam0 + T`** (T ≈ (+0.059, 0, 0) m, baseline 59 mm). This needs to be confirmed against the device-side documentation |
| `stereo.baseline_m` | Baseline length |
| Others (`coverage`, `binding`, `rms_px` …) | Calibration quality and provenance information |

### 4.5 `metadata.json`, `encode_gaps.json`

The export copies the documents written by the camera as they are and changes only the values below to match the exported take.

- `metadata.json`: `frame_count`, `received_frames`, `written_frames` = the number of exported frames. `duration_s`, `capture_span_s` = the length of the exported range. `live_encode.segments` = the new file list and the number of frames in each file (including the leading frames outside the take). `live_encode.frame_map_rows`. And `movin_alignment` (section 5).
- `encode_gaps.json`: `frames_offered`, `frames_encoded`, `frame_map_rows` = the number of exported frames. `segments` = the new file list.
- The other keys (`start_time`, `clock_anchors`, `sensor_clock`, `card`, `self_test` …) are **values for the whole original take**. They may not match the trimmed range.
- `start_time`: the start time of the original recording. It is not the time of the first exported frame.

---

## 5. Alignment information `movin_alignment`

The same object is placed in the TRACIN `take.json` and the EGO `metadata.json` (only `partner` differs).

```json
"movin_alignment": {
  "schema": "movin.alignment/1",
  "pair": "take_20261201-142750|ego_20260930_181915_1690CC|3543|1686",
  "partner": "take_20261201-142750_aligned",
  "offsetSec": 0.004768,
  "source": {
    "tracin": "take_20261201-142750",
    "ego": "ego_20260930_181915_1690CC",
    "tracinSlots": [3543, 5108],
    "egoFrames": [1686, 2469]
  },
  "exportedAt": "…",
  "egoFrameMapEstimated": [[116, 783]]
}
```

(The values of the T1 set's EGO `metadata.json`. For `egoFrameMapEstimated`, see section 4.3.)

| Key | Meaning |
|---|---|
| `pair` | The identifier of the pair. It is the same in both folders |
| `partner` | The name of the partner folder |
| `offsetSec` | The TRACIN time (seconds) of the first exported EGO frame = `ego_t_s` of the first row of `sync.csv`. Because of the rule in section 6.3, it is within half a slot (8.3 ms) |
| `egoFrameMapEstimated` | (EGO side only, only when present) The ranges of `frame_map.csv` rows filled with estimated values. Section 4.3 |
| `source.tracin`, `source.ego` | The folder names of the original takes that were trimmed. If an already exported pair was exported again, these are the names of that pair |
| `source.tracinSlots` | The slot range `[first, last]` (last inclusive) trimmed from the original TRACIN take |
| `source.egoFrames` | The frame range `[first, last]` (last inclusive, frame_map order numbers) trimmed from the original EGO take |
| `exportedAt` | The time of export (UTC) |

---

## 6. Accuracy of time and alignment

### 6.1 Alignment method

A person watches the two videos in the viewer and shifts EGO frame by frame to match the same moment. Therefore the alignment is based on **the video content, not the clocks of the two devices**.

- However the shift is made (buttons, dragging the timeline), the offset snaps to the slot grid (1/60 s) so that at the matched position the EGO frame lies exactly at a TRACIN slot time. Therefore `dt_ms` at the matched position is 0.
- The alignment error depends on the judgment of the person who did the matching. It is usually within 1 EGO frame (≈33 ms).
- The actual rate of EGO (about 30.05 fps) is contained in the EGO frame times (section 6.2). Therefore the times do not drift even far from the aligned position (the case of section 4.3 is an exception).

### 6.2 EGO frame time (the viewer's time model)

`ego_t_s` in `sync.csv` is computed as follows. This is for reference and does not need to be re-implemented.

1. If the original `frame_map.csv` is complete: a straight line is fitted to `(capture_seq, host_recv_us)` for every 60-second span. This removes the jitter of the reception times and captures the actual frame rate (about 30.05 fps). For dropped frames, the time widens by the size of the gap in `capture_seq`.
2. If it is incomplete: the MP4 sample times (the files concatenated, nominal 30.000 fps). See section 4.3.
3. TRACIN time = `EGO time + offset`. Then the first exported slot is moved to 0 seconds.

### 6.3 Trimmed range

The goal is for the three streams to start together and end together. The camera is every slot, the lidar is every 3 slots, and EGO is every 2 slots, so the period at which the three meet again is **6 slots (100 ms)**.

1. The export selects the EGO frames that fall inside the TRACIN take (inside In/Out if they were set), and the slots of the time covered by those EGO frames. One frame is considered to represent the time up to the next frame (slot `s` is `[s/60, (s+1)/60)`, EGO frame `f` is `[t_f, t_f + EGO interval)`). At the boundaries, up to half a slot (8.3 ms) is tolerated.
2. The start is moved to **the first slot that is a slot where a lidar sweep starts (sub 0) and on which an EGO frame lies (within half a slot)**.
3. The length is reduced to **a multiple of 6 slots**. The last slot becomes sub 2 (the end of a sweep).
4. EGO is exported from the frame of the first row to the frame of the last row (the frames left out of the table are also contained in the files).

Therefore the number of TRACIN slots = a multiple of 6, the number of lidar sweeps = number of slots / 3 (all complete sweeps), and the number of `sync.csv` rows = number of slots / 2. Up to 5 slots (83 ms) may be cut off at each end.

### 6.4 TRACIN time

The time of slot `k` is exactly `k/60` seconds (TRACIN specification 3.3). If the actual capture time is needed, the reader uses `frameTimeNs` in `slots.idx`.

---

## 7. TRACIN folder

The format is the same as the TRACIN specification (format_version 1). Only the parts mainly used for training are summarized here. For byte-level definitions, the original document applies.

### 7.1 What Export changes

| File | Exported result |
|---|---|
| `slots.idx` | Only the entries of the trimmed range. `videoFrame` is changed to numbers relative to the new `video.mp4` |
| `motion.bin.zst` | Only the records of the slots inside the range, **the original bytes as they are** |
| `points.bin.zst`, `overlay.bin.zst` | Only the records of the sweeps the range spans (20 Hz), the original bytes as they are |
| `*.bin.zst` compression | Rewritten as **uncompressed zstd frames** (raw blocks). A standard zstd decoder decompresses them as they are. The content size is present and there is no checksum. Therefore the files are larger than the originals |
| `chunks.idx` | Points to the newly written frames |
| `video.mp4` | Copied without re-encoding, from the keyframe preceding the video frame of the first slot to the video frame of the last slot. It is an ordinary (non-fragmented) MP4. Up to 29 frames at the front are earlier than the first slot. The link between slots and video is made **only by `videoFrame` in `slots.idx`** (= `tracin_video_frame` in `sync.csv`) |
| `take.json` | `duration_ms`, `slots` (count, first/last slot_seq, first/last sweep_id, motion_frames, image_frames) and `video.frames` become new values. `gaps = []` is set and the `missing` and `files` keys are removed. `movin_alignment` is added |
| `take.start.json` | Not copied (a file that is not used in a completed take) |

The other keys of `take.json` (`started_at`, `ended_at`, `counters`, `start_wall_ms` …) are **values for the whole original take**.

### 7.2 slot and sweep

- slot = a 60 Hz time cell. `slot_seq = sweep_id × 3 + sub` (sub 0..2). Slot `k` of the exported take = the `k`-th entry of `slots.idx`.
- The pose (motion) is per slot (60 Hz). The point cloud and overlay are per sweep (20 Hz), and the sub 0, 1 and 2 slots of that sweep use the same record.
- The exported take starts at sub 0 and ends at sub 2 (section 6.3), so every sweep is complete. The sweep number of slot `s` (within the exported take) = `s // 3`.

### 7.3 Pose (motion record)

`FrameInfo` 48 B + f32 × 989. If `motion_floats = 0`, that slot has no pose (`has_pose = 0` in `sync.csv`).

| float position | Content |
|---|---|
| `3b + {0,1,2}` (b = 0..54) | Position (m). Bone 0 (Entity) is in world, bone 1 (Hips) is relative to Entity, bones 2..54 are relative to the parent |
| `165 + 6b + {0..5}` | 6D rotation `[x.x, y.x, x.y, y.y, x.z, y.z]`. Bone 0 is in world, the rest are relative to the parent |
| `495…824` | Linear and angular velocity: **do not use** (unit unconfirmed) |
| `825, 826` | Foot contact [left foot, right foot], about 0..1 |
| `827 + 3(b−1) + {0,1,2}` (b = 1..54) | skeleton offset (rest offset relative to the parent, m). The value of bone 1 is not a rest offset |

- 6D → rotation matrix: `x = normalize(r[0], r[2], r[4])`, `z = normalize(x × (r[1], r[3], r[5]))`, `y = z × x`. The columns are x, y, z.
- World pose (FK): in bone number order, `R_w[b] = R_w[p]·R[b]`, `t_w[b] = R_w[p]·t[b] + t_w[p]` (p = parent).
- The rest pose is a T-pose in which the axes of every bone are the same as the world axes (rotation = identity).
- The finger rotations in ranges without hand estimation are identity (straight extended fingers).
- The 55 bone names and parents follow the table in TRACIN specification 5.3 (`Entity, Hips, Spine, Spine1, Spine2, Spine3, Neck, Neck1, Head, RightShoulder, …, LeftToeBase`).

### 7.4 Point cloud, overlay, video

- Point cloud (`points`): world coordinates, i16 mm. `format` is 2 (6 B per point, new takes) or 1 (7 B per point, including intensity, old takes) and is checked for each record. If `flags` bit0 `PersonFirst` is set, the first `person_count` points are the points of the tracked subject.
- overlay: the person outline, bbox, COCO 17 keypoints and hand information, in the distorted original pixel coordinates of the TRACIN video.
- Video: HEVC 1920 × 1200, 60 fps, a keyframe every 30 frames, no B-frames, **full range BT.601** (old desktop takes are wrongly tagged as limited, BT.709, so the reader ignores the tags and interprets the video as full range BT.601).
- Camera calibration: `calibration.camera` (OpenCV rational model), `calibration.extrinsic.T_cam_lidar` and `capture.floor_T` (world ← lidar) in `take.json`.

### 7.5 Offline motion `motion_offline.bin.zst`

This is the motion computed during capture (`motion.bin.zst`, online) recomputed after capture. It is included only when it exists, and when this file is present the viewer can split the 3D view in two and show the two motions side by side.

**Rules for creating the file**

1. Location and name: `motion_offline.bin.zst` inside the TRACIN take folder. Other files are not touched.
2. Structure: it places **the same record frames at the same byte positions** as `motion.bin.zst`. That is, the motion entries of `chunks.idx` (`fileOffset`, `compressedBytes`, `rawBytes`) must fit both files identically. The number of records, their order and the 20 B header (`sweep_id`, `epoch`, `sub`, length) are left as they are, and only the values inside the payload (the floats of section 7.3) are changed. A take written by Export consists of uncompressed zstd frames, so it is enough to copy the file and overwrite only the values in place.
3. Marker: one zstd skippable frame is appended **after** the last record frame.

| Bytes | Content |
|---|---|
| u32 LE | `0x184D2A50` (zstd skippable frame magic) |
| u32 LE | `N` = the length of the JSON that follows |
| `N` B | UTF-8 JSON |

```json
{ "schema": "movin.motion_offline/1", "source": "motion.bin.zst", "model": "<model or pipeline name>", "version": "<version>", "marked_at": "2026-12-07T07:39:55Z" }
```

- `schema` is required and its value is `movin.motion_offline/1`. `source`, `model`, `version`, `marked_at` and `note` are recommended, and other keys may be added.
- A standard zstd decoder skips the skippable frame, and `chunks.idx` does not point to this frame. Therefore a file with the mark attached is also read as an ordinary motion file.
- `python tools/mark_offline_motion.py <TRACIN folder> --model <name> --version <version>` checks the structure and attaches the mark (`--show` only reads the mark).

**The reading side**

- If the file is shorter than the motion frames that `chunks.idx` describes, or the frames do not match, it is not the offline motion of that take. The viewer issues a warning and does not use it.
- If there is no mark, the viewer shows it as offline motion together with a warning.
- Export trims it to the same range as `motion.bin.zst` and writes it alongside, and carries the mark over as it is. `has_pose` in `sync.csv` and `slots.idx` are based on the online motion.

---

## 8. Coordinate systems

| Target | Coordinate system |
|---|---|
| TRACIN pose and point cloud | world: right-handed coordinate system, x right, y up, z back (toward the sensor), unit m, floor y = 0 |
| world origin | For new takes, on the floor 3.5 m in front of the sensor (`T[11]` of `capture.floor_T` ≈ 3.5); for old takes, directly below the sensor (`T[11]` ≈ 0). **Export does not change the coordinates.** When mixing them, add `3.5 − T[11]` to the z of the old takes to match (TRACIN specification section 7) |
| EGO image | The camera coordinates of each eye (OpenCV: x right, y down, z forward) |

**There are no extrinsic parameters between the EGO camera and the TRACIN world.** The EGO camera is worn on the head, but its mounting position and orientation relative to the head (Head bone) have not been calibrated. The EGO camera position shown in the viewer's 3D view is only a drawing estimated from the Head bone and the foot direction, and it is not contained in the data. If the EGO camera pose is needed for training, the world pose of the Head bone (bone 8) is to be used as the starting point, and the mounting offset must be estimated separately.

---

## 9. Checklist for the receiving side

- [ ] The `movin_alignment.pair` of the two folders is the same.
- [ ] The `sync.csv` of the two folders is the same.
- [ ] The number of `slots.idx` entries = `slots.count` in `take.json`, and it is a multiple of 6. The first slot is sub 0 and the last slot is sub 2.
- [ ] The number of `sync.csv` rows = number of slots / 2, and the `slot` of row `k` = `2k`.
- [ ] `ego_frame` in `sync.csv` starts at 0 and increases by 1 (by 2 where a frame is left out), and the last value = number of `frame_map.csv` rows − 1 = `frame_count` in `metadata.json` − 1.
- [ ] `|dt_ms|` ≤ half an EGO frame (about 16.6 ms), and `dt_ms` of the first row ≈ 0.
- [ ] `has_pose` agrees with whether the motion record of that slot has 989 floats.
- [ ] If the EGO `metadata.json` has `movin_alignment.egoFrameMapEstimated`, those rows are estimated values (section 4.3). If `host_recv_us` is less than 10¹⁵, the data is the output of an earlier build and is to be exported again.
- [ ] The EGO video is decoded as full range.

This list can be checked in one run with `check_export.py` (in `tools/` of the viewer repository, also included in the delivered set). Python 3.9 or later and `pip install zstandard` are required.

```
python check_export.py <folder containing the two *_aligned folders>
```

---

## 10. Change log

| Date | Content |
|---|---|
| 2026-12-07 | Added offline motion `motion_offline.bin.zst` and its mark (section 7.5) |
| 2026-12-01 | First edition. Added `sync.csv` (30 Hz grid correspondence table), fixed the duplicated `_aligned` suffix, the rule of trimming on a 6-slot period (section 6.3), manual alignment offset snapped to the slot grid, preservation of the values of an incomplete camera `frame_map.csv` and marking of the estimated rows (`egoFrameMapEstimated`) |
