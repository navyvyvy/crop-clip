import { AudioSample, AudioSampleSource, EncodedPacket, EncodedVideoPacketSource, MkvOutputFormat, Mp4OutputFormat, NullTarget, Output, Quality } from "mediabunny";

import { isRecordingGap } from "../shared/recording_time.js";
import { STANDARD_RECORDING_FRAME_RATE } from "../shared/types.js";
import { createRecordingTimeline, US_PER_SECOND } from "./recording_timeline.js";

const FRAME_DURATION_US = Math.round(US_PER_SECOND / STANDARD_RECORDING_FRAME_RATE);

type CapturedPicture = { frame: VideoFrame; timestamp: number };
type SourceTracks = { video: ReadableStream<VideoFrame> | "frames"; audio?: ReadableStream<AudioData> };
type WorkerCommand = { type: "prepare"; width: number; height: number; format: "webm" | "mp4"; bitrate: number; hasAudio: boolean }
  | { type: "start"; captureStartedAt: number; audioDelayUs?: number; tracks: SourceTracks }
  | ({ type: "frame" } & CapturedPicture)
  | { type: "pause" }
  | { type: "resume"; at: number; elapsedMs: number; videoClockUs?: number }
  | { type: "stop-audio" }
  | { type: "stop" };

let videoEncoder: VideoEncoder;
let recording: Output;
let audioSource: AudioSampleSource | undefined;
let videoReader: ReadableStreamDefaultReader<VideoFrame> | ReadableStreamDefaultReader<CapturedPicture> | undefined;
let pictures: ReadableStreamDefaultController<CapturedPicture> | undefined;
let audioReader: ReadableStreamDefaultReader<AudioData> | undefined;
let capture = Promise.resolve();
let packets = Promise.resolve();
let descriptor: VideoDecoderConfig | undefined;
let ready = false;
let started = false;
let stopping = false;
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

async function prepare(command: Extract<WorkerCommand, { type: "prepare" }>): Promise<void> {
  const { format, width, height, bitrate, hasAudio } = command;
  const videoSource = new EncodedVideoPacketSource("avc");
  let audioCodec: "aac" | "opus" = "opus";
  if (format === "mp4" && hasAudio) {
    const support = await AudioEncoder.isConfigSupported({ codec: "mp4a.40.2", sampleRate: 48_000, numberOfChannels: 2, bitrate: 128_000 });
    if (support.supported) audioCodec = "aac";
  }
  mimeType = format === "mp4" ? "video/mp4" : "video/x-matroska";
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
  const config: VideoEncoderConfig = { codec: "avc1.420028", width, height, bitrate, framerate: STANDARD_RECORDING_FRAME_RATE,
    hardwareAcceleration: "prefer-software", bitrateMode: "constant", latencyMode: "quality", avc: { format: "avc" } };
  if (!(await VideoEncoder.isConfigSupported(config)).supported) throw new Error("이 환경에서는 소프트웨어 H.264 녹화를 지원하지 않습니다.");
  let previousVideoUs = 0;
  let gapReported = false;
  videoEncoder = new VideoEncoder({ output(chunk, metadata) {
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
  }, error: reportError });
  videoEncoder.configure(config);
  const blank = new Uint8Array(width * height * 3 / 2);
  blank.fill(128, width * height);
  const frame = new VideoFrame(blank, { format: "NV12", codedWidth: width, codedHeight: height, timestamp: 0, duration: FRAME_DURATION_US });
  try {
    videoEncoder.encode(frame, { keyFrame: true });
  } finally {
    frame.close();
  }
  // The warm-up frame is discarded. Container setup can run during its encode.
  await Promise.all([videoEncoder.flush(), recording.start()]);
  ready = true;
  postMessage({ type: "ready" });
}

async function encodeFrame(frame: VideoFrame): Promise<void> {
  try {
    while (videoEncoder.encodeQueueSize >= 4) {
      await new Promise<void>(resolve => videoEncoder.addEventListener("dequeue", () => resolve(), { once: true }));
    }
    const keyFrame = frame.timestamp - lastKeyFrame >= US_PER_SECOND;
    if (keyFrame) lastKeyFrame = frame.timestamp;
    videoEncoder.encode(frame, { keyFrame });
  } finally {
    frame.close();
  }
}

async function encodeVideo(): Promise<void> {
  if (!videoReader) return;
  let writing = Promise.resolve();
  const pending: Promise<void>[] = [];
  while (true) {
    const { value, done } = await videoReader.read();
    if (done) break;
    const frame = value instanceof VideoFrame ? value : value.frame;
    if (stopping && !pictures) { frame.close(); break; }
    const timestamp = value instanceof VideoFrame ? timeline.video(value.timestamp) : value.timestamp;
    if (pictures) postMessage({ type: "frame-read" });
    if (timestamp === undefined) { frame.close(); continue; }
    // Transferred pictures are already owned by the worker. Reading the
    // canvas back into JS here can block the audio reader for the whole opening.
    if (pictures || frame.format === "NV12" || frame.format === "I420") {
      try {
        await writing;
        await encodeFrame(new VideoFrame(frame, { timestamp, duration: FRAME_DURATION_US }));
      } finally {
        frame.close();
      }
      continue;
    }
    const format = frame.format ?? "RGBA";
    const options = frame.format ? {} : { format };
    const size = frame.allocationSize(options);
    const spare = copyBuffers.pop();
    const bytes = spare?.byteLength === size ? spare : new Uint8Array(size);
    const rect = frame.visibleRect;
    if (!rect) { frame.close(); throw new Error("녹화 프레임의 크기를 읽지 못했습니다."); }
    const duration = frame.duration ?? FRAME_DURATION_US;
    const colorSpace = frame.colorSpace.toJSON();
    const copied = frame.copyTo(bytes, options).then(layout => ({ format, layout, timestamp,
      codedWidth: rect.width, codedHeight: rect.height, duration, colorSpace,
    })).finally(() => frame.close());
    void copied.catch(() => {});
    writing = writing.then(async () => {
      const init = await copied;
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

async function encodeAudio(audioDelayUs = 0): Promise<void> {
  if (!audioReader || !audioSource) return;
  while (!stopping) {
    const { value: data, done } = await audioReader.read();
    if (done) break;
    const sample = new AudioSample(data);
    try {
      if (stopping) break;
      const timestamp = timeline.audio(data.timestamp, data.duration);
      if (timestamp === undefined) continue;
      // Device latency changes the output only, never the next segment's clock.
      sample.setTimestamp((timestamp + audioDelayUs) / US_PER_SECOND);
      await audioSource.add(sample);
    } finally {
      sample.close();
    }
  }
}

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  // Frame messages and stop share the same FIFO. Closing drains submitted
  // pictures, while cancelling a reader would discard the encoder backlog.
  pictures?.close();
  await Promise.all([pictures ? undefined : videoReader?.cancel(), audioReader?.cancel()]);
  await capture;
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
      postMessage({ type: "frame-read" });
    } else {
      pictures.enqueue({ frame: command.frame, timestamp });
    }
  } else if (command.type === "stop-audio") void audioReader?.cancel().catch(reportError);
  else if (command.type === "stop") void stop().catch(reportError);
  else if (command.type === "pause") timeline.pause();
  else if (command.type === "resume") timeline.resume(command.at, command.elapsedMs, command.videoClockUs);
  else {
    timeline = createRecordingTimeline(command.captureStartedAt);
    videoReader = command.tracks.video === "frames"
      ? new ReadableStream<CapturedPicture>({ start(controller) { pictures = controller; } }).getReader()
      : command.tracks.video.getReader();
    audioReader = command.tracks.audio?.getReader();
    capture = Promise.all([encodeVideo(), encodeAudio(command.audioDelayUs)]).then(() => {});
    void capture.catch(reportError);
  }
});
