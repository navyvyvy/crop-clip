import { US_PER_MS, US_PER_SECOND } from "./recording_timeline.js";
import { PLAYBACK_AUDIO_PREFIX_SECONDS } from "../shared/types.js";

// The player delivers sound to captureStream before it reaches the speakers.
// Keep a small native FIFO on one player. It needs no polling or encoder.
// Native delivery continues while the first picture blocks the main thread.
// Allow 165ms of startup work plus the prefix on the measured 20ms packets.
// Only the matched prefix below can be written to the recording.
const HISTORY_PACKETS = 24;
const MAX_PREFIX_US = PLAYBACK_AUDIO_PREFIX_SECONDS * US_PER_SECOND;
const MAX_DEVICE_DELAY_US = MAX_PREFIX_US / 2;

// A newly created AudioContext can underestimate an already playing device.
// Only compare packets past the FIFO, on the same clock as the first picture.
// The smaller observation excludes time queued behind a busy main thread.
export function playbackDelayUs(deviceSeconds: number, observedUs?: number) {
  const device = Number.isFinite(deviceSeconds) && deviceSeconds > 0 ? deviceSeconds * US_PER_SECOND : 0;
  const measured = observedUs && observedUs > 0 && observedUs <= MAX_DEVICE_DELAY_US + 20 * US_PER_MS ? observedUs : 0;
  return Math.round(Math.min(MAX_DEVICE_DELAY_US, Math.max(device, measured)));
}

export function readPlayerAudio(track: MediaStreamTrack, maxBufferSize: number) {
  const Processor = (globalThis as typeof globalThis & {
    MediaStreamTrackProcessor: new (options: { track: MediaStreamTrack; maxBufferSize: number }) =>
      { readable: ReadableStream<AudioData> };
  }).MediaStreamTrackProcessor;
  return new Processor({ track, maxBufferSize }).readable;
}

export function keepPlaybackAudio(track: MediaStreamTrack) {
  const readable = readPlayerAudio(track, HISTORY_PACKETS);
  return {
    close() { void readable.cancel().catch(() => {}); },
    // The recording processor has already attached to this exact track. Read
    // through the overlap so we can join by packet identity, not a timer.
    snapshot() {
      const reader = readable.getReader();
      const packets: AudioData[] = [];
      let observedUs = Infinity;
      let closed = false;
      function close() {
        if (closed) return;
        closed = true;
        for (const packet of packets) packet.close();
        packets.length = 0;
        void reader.cancel().catch(() => {});
      }
      void (async () => {
        try {
          while (!closed) {
            const { value, done } = await reader.read();
            if (done) return;
            if (closed) {
              value.close();
              return;
            }
            // The first composite can block delivery of several fresh
            // packets. Measure through encoder setup, retaining only the join.
            if (packets.length >= HISTORY_PACKETS) {
              observedUs = Math.min(observedUs, performance.now() * US_PER_MS - value.timestamp);
            }
            if (packets.length < HISTORY_PACKETS + 2) packets.push(value);
            else value.close();
          }
        } finally {
          await reader.cancel();
        }
      })().catch(close);
      return {
        close,
        get observedUs() { return observedUs; },
        prepend(first: AudioData, pictureUs: number, latencyUs: number) {
          try {
            return prependPlaybackAudio(packets, first, pictureUs, latencyUs);
          } catch {
            // Keep the live packet if its format changed during activation.
            return;
          } finally {
            close();
          }
        },
      };
    },
  };
}

export type PlaybackAudio = ReturnType<typeof keepPlaybackAudio>;
export type AudioHistory = ReturnType<PlaybackAudio["snapshot"]>;

export function prependPlaybackAudio(packets: AudioData[], first: AudioData, pictureUs: number, latencyUs: number) {
  const { sampleRate, numberOfChannels, numberOfFrames, timestamp } = first;
  if (!latencyUs || !Number.isFinite(pictureUs)) return;
  // On Chromium's default output, the timestamp trails delivery by the
  // device delay and delivery leads presentation by the same interval.
  // Reject unrelated clocks instead of including audio from a previous seek.
  const deliveryUs = timestamp + latencyUs;
  const missingUs = deliveryUs + latencyUs - pictureUs;
  if (missingUs <= 0 || missingUs > MAX_PREFIX_US) return;
  const join = packets.findIndex(p => p.timestamp === timestamp && p.numberOfFrames === numberOfFrames);
  if (join <= 0) return;
  // A device latency estimate cannot locate the exact output sample inside
  // a capture block. Keep at most one extra block for the first consonant.
  // Never reject an otherwise complete prefix just because that block is absent.
  const marginUs = Math.min(first.duration, 20 * US_PER_MS, latencyUs);
  const required = Math.round(missingUs * sampleRate / US_PER_SECOND);
  const target = Math.round(Math.min(missingUs + marginUs, MAX_PREFIX_US) * sampleRate / US_PER_SECOND);
  if (!required) return;
  let start = join;
  let count = 0;
  while (count < target && start > 0) {
    const p = packets[start - 1];
    if (p.sampleRate !== sampleRate || p.numberOfChannels !== numberOfChannels
      || Math.abs(packets[start].timestamp - p.timestamp - p.duration) > 2 * p.duration) break;
    start--;
    count += p.numberOfFrames;
  }
  if (count < required) return;
  const needed = Math.min(count, target);
  const frames = needed + numberOfFrames;
  const data = new Float32Array(numberOfChannels * frames);
  for (let planeIndex = 0; planeIndex < numberOfChannels; planeIndex++) {
    let offset = planeIndex * frames;
    for (let i = start; i <= join; i++) {
      const packet = i === join ? first : packets[i];
      const frameOffset = i === start ? count - needed : 0;
      const end = offset + packet.numberOfFrames - frameOffset;
      packet.copyTo(data.subarray(offset, end), { planeIndex, frameOffset, format: "f32-planar" });
      offset = end;
    }
  }
  return new AudioData({ format: "f32-planar", sampleRate, numberOfChannels, numberOfFrames: frames,
    timestamp: timestamp - Math.round(needed * US_PER_SECOND / sampleRate), data });
}
