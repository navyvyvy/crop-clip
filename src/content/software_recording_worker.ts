import { AudioSample, AudioSampleSource, EncodedPacket, EncodedVideoPacketSource, MkvOutputFormat, Mp4OutputFormat, NullTarget, Output, Quality } from "mediabunny";

import { isRecordingGap } from "../shared/recording_time.js";
import { isFullHdRecordingSize, STANDARD_RECORDING_FRAME_RATE } from "../shared/types.js";
import { createRecordingTimeline, US_PER_SECOND } from "./recording_timeline.js";

let frameDurationUs = Math.round(US_PER_SECOND / STANDARD_RECORDING_FRAME_RATE);

type Picture = { frame: VideoFrame; timestamp: number; direct: boolean };
type CapturedPicture = Picture & { snapshot?: Promise<VideoFrame> };
type SourceTracks = { video: ReadableStream<VideoFrame> | "frames" };
type WorkerCommand = { type: "prepare"; width: number; height: number; format: "webm" | "mp4"; bitrate: number; frameRate: number; mimeType: string; hasAudio: boolean }
  | { type: "start"; captureStartedAt: number; audioDelayUs?: number; tracks: SourceTracks }
  | ({ type: "frame"; detach: boolean } & Picture)
  | { type: "pause" }
  | { type: "resume"; at: number; elapsedMs: number; videoClockUs?: number }
  | { type: "audio"; data: AudioData; aligned?: boolean }
  | { type: "stop" }
  | { type: "discard" };

let videoEncoder: VideoEncoder;
let recording: Output;
let audioSource: AudioSampleSource | undefined;
let videoReader: ReadableStreamDefaultReader<VideoFrame> | ReadableStreamDefaultReader<CapturedPicture> | undefined;
let pictures: ReadableStreamDefaultController<CapturedPicture> | undefined;
let audioDelayUs = 0;
let audioWrites = Promise.resolve();
const ownedAudio = new Set<AudioSample>();
const audioTail: Array<{ sample: AudioSample; at: number }> = [];
let lastPictureUs: number | undefined;
let capture = Promise.resolve();
let packets = Promise.resolve();
let descriptor: VideoDecoderConfig | undefined;
let ready = false;
let started = false;
let stopping = false;
let discarded = false;
// Includes unread transfers, detached snapshots and the frame waiting for
// encoder capacity. Cancelling a ReadableStream does not close its values.
const ownedFrames = new Set<VideoFrame>();

function releaseFrame(frame: VideoFrame): void {
  ownedFrames.delete(frame);
  frame.close();
}

function discard(): void {
  discarded = stopping = true;
  ready = false;
  for (const frame of ownedFrames) frame.close();
  ownedFrames.clear();
  void videoReader?.cancel().catch(() => {});
  for (const sample of ownedAudio) sample.close();
  ownedAudio.clear();
  audioTail.length = 0;
  if (videoEncoder.state !== "closed") videoEncoder.close();
  postMessage({ type: "discarded" });
}

let lastKeyFrame = -US_PER_SECOND;
let timeline: ReturnType<typeof createRecordingTimeline>;
let mimeType = "";
let fragments: BlobPart[] = [];
const copyBuffers: Uint8Array<ArrayBuffer>[] = [];

function reportError(error: unknown): void {
  postMessage({ type: "error", error: error instanceof Error ? error.message : String(error) });
}

function blobPart(bytes: Uint8Array): BlobPart {
  return bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes.slice();
}

function checkpoint(bytes: Uint8Array): void {
  postMessage({ type: "chunk", blob: new Blob([...fragments, blobPart(bytes)], { type: mimeType }) });
  fragments = [];
}

// Probe with the real dimensions and bitrate. Driver discovery can succeed
// even when no encoder session is available. Only switch before the first
// real frame, while the capture queue still owns both tracks.
async function warmVideoEncoder(config: VideoEncoderConfig, output: EncodedVideoChunkOutputCallback): Promise<VideoEncoder> {
  const { width, height } = config;
  const blank = new Uint8Array(width * height * 3 / 2);
  blank.fill(128, width * height);
  const frame = new VideoFrame(blank, { format: "NV12", codedWidth: width, codedHeight: height, timestamp: 0, duration: frameDurationUs });
  const preferences: HardwareAcceleration[] = isFullHdRecordingSize(width, height) || config.codec?.startsWith("hvc1") || config.codec?.startsWith("hev1")
    ? ["prefer-hardware", "prefer-software"] : ["prefer-software"];
  try {
    for (const hardwareAcceleration of preferences) {
      const candidate = { ...config, hardwareAcceleration };
      let encoder: VideoEncoder | undefined;
      // Share one deadline across discovery and the first encode. Leave most
      // of the opening buffer available for a software start on slow drivers.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = hardwareAcceleration === "prefer-hardware" && new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Hardware encoder startup timed out")), 350);
      });
      const waitFor = <T>(work: Promise<T>) => deadline ? Promise.race([work, deadline]) : work;
      try {
        if (!(await waitFor(VideoEncoder.isConfigSupported(candidate))).supported) continue;
        encoder = new VideoEncoder({ output(chunk, metadata) {
          if (encoder?.state !== "closed") output(chunk, metadata);
        }, error(error) {
          // flush() rejects initialization failures. Do not also report them
          // to the session while another encoder can still be tried.
          if (encoder === videoEncoder) reportError(error);
        } });
        encoder.configure(candidate);
        encoder.encode(frame, { keyFrame: true });
        await waitFor(encoder.flush());
        return encoder;
      } catch (error) {
        if (encoder && encoder.state !== "closed") encoder.close();
        descriptor = undefined;
        if (hardwareAcceleration === "prefer-software") throw error;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error("이 환경에서는 H.264 녹화를 지원하지 않습니다.");
  } finally {
    frame.close();
  }
}

async function prepare(command: Extract<WorkerCommand, { type: "prepare" }>): Promise<void> {
  const { format, width, height, bitrate, hasAudio, frameRate } = command;
  frameDurationUs = Math.round(US_PER_SECOND / frameRate);
  const hevc = command.mimeType.match(/(?:hvc1|hev1)\.[\w.]+/)?.[0];
  // A bare HEVC name is valid for MediaRecorder but has no WebCodecs
  // profile. Retry that same native MIME type instead of encoding AVC.
  if (!hevc && /(?:hvc1|hev1)/.test(command.mimeType)) throw new Error("H.265 프로필을 확인할 수 없습니다.");
  const codec = hevc ? "hevc" : command.mimeType.includes("vp9") ? "vp9" : command.mimeType.includes("vp8") ? "vp8" : "avc";
  const videoSource = new EncodedVideoPacketSource(codec);
  let audioCodec: "aac" | "opus" = "opus";
  if (format === "mp4" && hasAudio) {
    const support = await AudioEncoder.isConfigSupported({ codec: "mp4a.40.2", sampleRate: 48_000, numberOfChannels: 2, bitrate: 128_000 });
    if (support.supported) audioCodec = "aac";
  }
  mimeType = hevc ? `video/mp4;codecs="${hevc},${audioCodec === "aac" ? "mp4a.40.2" : "opus"}"`
    : format === "mp4" ? "video/mp4" : "video/x-matroska";
  const appendHeader = (data: Uint8Array) => { fragments.push(blobPart(data)); };
  recording = new Output({
    target: new NullTarget(),
    format: format === "mp4" ? new Mp4OutputFormat({
      fastStart: "fragmented", minimumFragmentDuration: 1, onFtyp: appendHeader, onMoov: appendHeader, onMoof: appendHeader, onMdat: checkpoint,
    }) : new MkvOutputFormat({
      appendOnly: true, minimumClusterDuration: 1, onEbmlHeader: appendHeader, onSegmentHeader: appendHeader, onCluster: checkpoint,
    }),
  });
  recording.addVideoTrack(videoSource);
  if (hasAudio) {
    audioSource = new AudioSampleSource({ codec: audioCodec, quality: new Quality({ bitrate: 128_000 }) });
    recording.addAudioTrack(audioSource);
  }
  const avc = frameRate > STANDARD_RECORDING_FRAME_RATE ? "avc1.42002a" : "avc1.420028";
  const config: VideoEncoderConfig = { codec: hevc ?? (codec === "avc" ? avc : codec === "vp9" ? "vp09.00.41.08" : "vp8"),
    width, height, bitrate, framerate: frameRate, bitrateMode: "constant", latencyMode: "quality",
    ...(codec === "avc" ? { avc: { format: "avc" as const } } : {}) };
  let previousVideoUs = 0;
  let gapReported = false;
  const warming = warmVideoEncoder(config, (chunk, metadata) => {
    descriptor = metadata?.decoderConfig ?? descriptor;
    if (!ready) return;
    if (!started) {
      started = true;
      postMessage({ type: "started", mimeType });
    }
    // An encoder can drop frames after the player has already drawn them.
    if (!gapReported && isRecordingGap(previousVideoUs / US_PER_SECOND, (chunk.timestamp - previousVideoUs) / US_PER_SECOND)) {
      gapReported = true;
      postMessage({ type: "gap" });
    }
    previousVideoUs = chunk.timestamp;
    const packet = EncodedPacket.fromEncodedChunk(chunk);
    const decoderConfig = descriptor;
    packets = packets.then(() => videoSource.add(packet, { decoderConfig }));
    void packets.catch(reportError);
  });
  // The warm-up frame is discarded. Container setup can run during its encode.
  [videoEncoder] = await Promise.all([warming, recording.start()]);
  ready = true;
  postMessage({ type: "ready" });
}

async function encodeFrame(frame: VideoFrame): Promise<void> {
  ownedFrames.add(frame);
  try {
    if (discarded) return;
    while (videoEncoder.encodeQueueSize >= (pictures ? 2 : 4)) {
      await new Promise<void>(resolve => videoEncoder.addEventListener("dequeue", () => resolve(), { once: true }));
    }
    if (discarded) return;
    const keyFrame = frame.timestamp - lastKeyFrame >= US_PER_SECOND;
    if (keyFrame) lastKeyFrame = frame.timestamp;
    videoEncoder.encode(frame, { keyFrame });
  } finally {
    releaseFrame(frame);
  }
}

async function copyPixels(frame: VideoFrame, timestamp: number, duration: number, spare?: Uint8Array<ArrayBuffer>) {
  const format = frame.format ?? "RGBA";
  const options = frame.format ? {} : { format };
  const size = frame.allocationSize(options);
  const bytes = spare?.byteLength === size ? spare : new Uint8Array(size);
  const rect = frame.visibleRect;
  if (!rect) throw new Error("녹화 프레임의 크기를 읽지 못했습니다.");
  const colorSpace = frame.colorSpace.toJSON();
  const layout = await frame.copyTo(bytes, options);
  return { bytes, init: { format, layout, timestamp,
    codedWidth: rect.width, codedHeight: rect.height, duration, colorSpace } };
}

// Start the readback on arrival, not when the encoder reaches this picture.
// Only compact decoder frames use this path. A failed readback still leaves
// the original available to the encoder, with its surface charged until then.
async function detachSurface(frame: VideoFrame, timestamp: number): Promise<VideoFrame> {
  let snapshot: VideoFrame;
  try {
    const { bytes, init } = await copyPixels(frame, timestamp, frameDurationUs);
    if (discarded) return frame;
    const options = { ...init, transfer: [bytes.buffer] };
    snapshot = new VideoFrame(bytes, options);
  } catch {
    return frame;
  }
  ownedFrames.add(snapshot);
  releaseFrame(frame);
  postMessage({ type: "surface-released" });
  return snapshot;
}

async function encodeVideo(): Promise<void> {
  if (!videoReader) return;
  let writing = Promise.resolve();
  const pending: Promise<void>[] = [];
  while (true) {
    const { value, done } = await videoReader.read();
    if (done) break;
    if (!(value instanceof VideoFrame)) {
      const frame = value.snapshot ? await value.snapshot : value.frame;
      if (discarded) return;
      const detached = frame !== value.frame;
      try {
        await encodeFrame(detached ? frame : new VideoFrame(frame, { timestamp: value.timestamp, duration: frameDurationUs }));
      } finally {
        if (!detached) releaseFrame(frame);
        postMessage({ type: "frame-read", direct: value.direct, detached });
      }
      continue;
    }
    const frame = value;
    if (stopping && !pictures) { frame.close(); break; }
    const timestamp = timeline.video(value.timestamp);
    if (timestamp === undefined) { frame.close(); continue; }
    ownedFrames.add(frame);
    if (frame.format === "NV12" || frame.format === "I420") {
      try {
        await writing;
        if (discarded) return;
        await encodeFrame(new VideoFrame(frame, { timestamp, duration: frameDurationUs }));
      } finally {
        releaseFrame(frame);
      }
      continue;
    }
    const copied = copyPixels(frame, timestamp, frame.duration ?? frameDurationUs, copyBuffers.pop()).finally(() => releaseFrame(frame));
    void copied.catch(() => {});
    writing = writing.then(async () => {
      const { bytes, init } = await copied;
      if (discarded) return;
      const frame = new VideoFrame(bytes, init);
      copyBuffers.push(bytes);
      await encodeFrame(frame);
    });
    void writing.catch(reportError);
    pending.push(writing);
    if (pending.length >= 3) await pending.shift();
  }
  await writing;
}

function enqueueAudio(data: AudioData, aligned = false): void {
  // Stamp on receipt, before a slow write can cross a pause or a loop.
  const source = audioSource;
  const at = !stopping && source ? timeline.audio(data.timestamp, data.duration, aligned ? 0 : audioDelayUs) : undefined;
  if (!source || at === undefined) {
    data.close();
    postMessage({ type: "audio-read" });
    return;
  }
  let sample: AudioSample;
  try {
    sample = new AudioSample(data);
  } catch (error) {
    data.close();
    reportError(error);
    return;
  }
  ownedAudio.add(sample);
  // captureStream can already contain sound the user will only hear after
  // pressing stop. Keep just the device lookahead (at most 80ms) reversible.
  audioTail.push({ sample, at });
  writeAudioThrough(pictures ? at - audioDelayUs : Infinity);
}

function writeAudioThrough(throughUs: number, final = false): void {
  const source = audioSource;
  if (!source) return;
  // Cap the packet count as well, below the input's smallest credit limit.
  while (audioTail.length && (final || audioTail[0].at <= throughUs || audioTail.length > 16)) {
    const { sample, at } = audioTail.shift()!;
    audioWrites = audioWrites.then(async () => {
      if (discarded) return;
      try {
        if (final && at >= throughUs) return;
        sample.setTimestamp(at / US_PER_SECOND);
        await source.add(sample);
      } finally {
        if (ownedAudio.delete(sample)) sample.close();
        postMessage({ type: "audio-read" });
      }
    }).catch(reportError);
  }
}

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  // Frame messages and stop share the same FIFO. Closing drains submitted
  // pictures, while cancelling a reader would discard the encoder backlog.
  pictures?.close();
  // Use the last accepted picture, including queued frames awaiting encode.
  // Preserve the first packet even for a clip shorter than the output latency.
  const endUs = lastPictureUs === undefined ? Infinity : Math.max(audioDelayUs + 1, lastPictureUs + frameDurationUs);
  writeAudioThrough(endUs, true);
  if (!pictures) await videoReader?.cancel();
  await Promise.all([capture, audioWrites]);
  if (discarded) return;
  await videoEncoder.flush();
  videoEncoder.close();
  await packets;
  if (started) await recording.finalize();
  else await recording.cancel();
  postMessage({ type: "stopped" });
}

addEventListener("message", (event: MessageEvent<WorkerCommand>) => {
  const command = event.data;
  if (command.type === "prepare") void prepare(command).catch(reportError);
  else if (command.type === "frame") {
    // Stamp on receipt, in order with pause/resume, before encoding can block.
    const timestamp = timeline.video(command.timestamp);
    if (stopping || !pictures || timestamp === undefined) {
      command.frame.close();
      postMessage({ type: "frame-read", direct: command.direct, detached: false });
    } else {
      lastPictureUs = timestamp;
      ownedFrames.add(command.frame);
      const snapshot = command.detach ? detachSurface(command.frame, timestamp) : undefined;
      pictures.enqueue({ frame: command.frame, timestamp, direct: command.direct, snapshot });
    }
  } else if (command.type === "discard") discard();
  else if (command.type === "audio") enqueueAudio(command.data, command.aligned);
  else if (command.type === "stop") void stop().catch(reportError);
  else if (command.type === "pause") timeline.pause();
  else if (command.type === "resume") timeline.resume(command.at, command.elapsedMs, command.videoClockUs);
  else {
    timeline = createRecordingTimeline(command.captureStartedAt);
    videoReader = command.tracks.video === "frames"
      ? new ReadableStream<CapturedPicture>({ start(controller) { pictures = controller; } }).getReader()
      : command.tracks.video.getReader();
    audioDelayUs = command.audioDelayUs ?? 0;
    capture = encodeVideo();
    void capture.catch(reportError);
  }
});
