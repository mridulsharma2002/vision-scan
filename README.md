# Vision Scan

How a Tesla sees the world with only cameras, rebuilt on a phone.

Point your phone at a room. A small AI model guesses depth from one camera, every pixel gets lifted into 3D, and the room fills up with 10 cm cubes: a live **occupancy map**, the same idea as Tesla's occupancy network output. Open the big screen view on a laptop and every phone that joins your room code becomes one more camera on one shared map.

Live: https://scan.mridulmerges.ca

## Modes

| Mode | What it does |
|---|---|
| **Me in 3D** | Selfie camera. Every pixel becomes a dot pushed back by its AI depth. |
| **Scan a room** | Back camera + gyro + footstep counting. Walk around and watch the cube map build. |
| **Big screen** | Laptop/TV view. Phones in the same room code show up as cameras on one map, with preview tiles. |
| **Demo room** | A pretend living room fed through the exact same pipeline (no camera needed). Add `?room=CODE` to stream it to a big screen. |

## How it works (and how Tesla does it)

1. **Cameras only.** Tesla: 8 cameras. Here: one per phone.
2. **Depth from AI.** [Depth Anything V2 Small](https://github.com/DepthAnything/Depth-Anything-V2) (Apache-2.0), ONNX build, run in the browser with [Transformers.js](https://github.com/huggingface/transformers.js) on WebGPU (CPU/WASM fallback). Input 196×252.
3. **Real sizes from the floor.** The model's depth has no units and its scale changes every frame. Tesla knows its camera heights; we assume you hold the phone at ~1.35 m. Any pixel looking down at the floor then has a known distance, so each frame fits `1/depth = s·d + t` with RANSAC over floor pixels (`src/mapper.js`). A fit that disagrees with the last one by >20% is rejected (a table top looks like floor at the wrong height). Frames without a good fit are shown but not mapped.
4. **Pixels → 3D → cubes.** Each pixel + depth + phone rotation = a point. Points vote into 10 cm cubes; rays carve out cubes the camera saw through, which erases ghosts.
5. **Where am I?** Rotation from DeviceOrientation; position from step counting (DeviceMotion peaks × step length), or the "Hold to walk" button. Tesla uses wheel odometry + IMU; this is the phone version, so it drifts.
6. **Multi-phone.** A Cloudflare Durable Object per room code forwards cube deltas, poses and optional small preview JPEGs between your screens. It stores nothing.

## Limits (honest list)

- Position comes from footsteps, not visual tracking, so long walks drift. Start all phones at the same spot facing the same way.
- Needs the floor in view to know real sizes.
- iPhone needs a tap to allow motion sensors and camera. WebGPU makes it much faster (Safari 26+, Chrome).

## Run locally

```
npm install
npm run build
npx wrangler dev      # site + room relay on http://localhost:8787
```

Phones need HTTPS for the camera, so test on the deployed site or a tunnel.

## Privacy

Camera frames never leave the device. In a shared room, only cube positions, the phone's pose, and (if switched on) small preview pictures go to your other screens through the relay, and nothing is saved.

Inspired by how Tesla Vision works. Not made by or affiliated with Tesla.
